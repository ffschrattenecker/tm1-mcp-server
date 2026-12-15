import { z } from "zod";
import { maskSecretValues } from "../../lib/mask-secrets.js";
import type { TM1Client } from "../../tm1-client.js";
import { TM1Error, TM1ErrorCode } from "../../types.js";
import { READ_ONLY } from "../annotations.js";
import { defineTool } from "../define-tool.js";
import {
  FORMAT_SCHEMA,
  columnsOf,
  jsonResult,
  pageResponse,
  wrappedPageResponse,
} from "../format.js";
import { PAGINATION_SCHEMA, paginate } from "../pagination.js";
import {
  fetchRelatedLogs,
  formatTs,
  parseLogName,
  spanDays,
  tailLines,
  truncateTail,
  tsFromFilename,
} from "./error-log-files.js";

const RELATED_DEFAULTS = {
  windowSec: 10,
  maxFiles: 5,
  maxBytes: 16 * 1024,
} as const;
const RELATED_MAX_WINDOW_SEC = 300;
const RELATED_MAX_FILES = 20;
const DEFAULT_MAX_BYTES = 64 * 1024;
const HARD_MAX_BYTES = 4 * 1024 * 1024;
const DEFAULT_TAIL_LINES = 60;
const DEFAULT_MAX_LOGS = 3;

interface ErrorGroup {
  process: string;
  count: number;
  firstSeen: string | null;
  lastSeen: string | null;
  spanDays: number;
  perDay: number;
}

const INPUT = {
  mode: z
    .enum(["diagnose", "list", "get"])
    .optional()
    .default("diagnose")
    .describe(
      "'diagnose' (default): list + fetch matching logs for processName; 'list': browse log filenames or groupBy='process'; 'get': fetch one log by filename.",
    ),
  processName: z
    .string()
    .optional()
    .describe(
      "Process name (required for mode='diagnose', optional filter for mode='list').",
    ),
  filename: z
    .string()
    .optional()
    .describe("Exact log filename (required for mode='get')."),
  since: z
    .string()
    .optional()
    .describe(
      "Only consider logs whose filename timestamp is >= this ISO timestamp.",
    ),
  groupBy: z
    .literal("process")
    .optional()
    .describe(
      "mode='list': aggregate per-process failure counts and date spans.",
    ),
  maxLogs: z
    .number()
    .int()
    .min(1)
    .max(20)
    .optional()
    .default(DEFAULT_MAX_LOGS)
    .describe(
      `mode='diagnose': max log files to fetch (default ${DEFAULT_MAX_LOGS}).`,
    ),
  tail: z
    .number()
    .int()
    .positive()
    .max(10000)
    .optional()
    .describe(
      `Lines from the end of each log (mode='diagnose' default ${DEFAULT_TAIL_LINES}; mode='get' overrides maxBytes).`,
    ),
  maxBytes: z
    .number()
    .int()
    .positive()
    .max(HARD_MAX_BYTES)
    .optional()
    .default(DEFAULT_MAX_BYTES)
    .describe(
      `mode='get': byte tail cap if tail is omitted (default ${DEFAULT_MAX_BYTES}).`,
    ),
  includeRelated: z
    .boolean()
    .optional()
    .describe(
      "Include sibling logs within ±relatedWindowSec (default true in diagnose, false in get).",
    ),
  relatedWindowSec: z
    .number()
    .int()
    .positive()
    .max(RELATED_MAX_WINDOW_SEC)
    .optional()
    .default(RELATED_DEFAULTS.windowSec)
    .describe(
      `Time window in seconds for related logs (default ${RELATED_DEFAULTS.windowSec}).`,
    ),
  relatedMaxFiles: z
    .number()
    .int()
    .positive()
    .max(RELATED_MAX_FILES)
    .optional()
    .default(RELATED_DEFAULTS.maxFiles)
    .describe(
      `Max related logs returned (default ${RELATED_DEFAULTS.maxFiles}).`,
    ),
  relatedMaxBytes: z
    .number()
    .int()
    .positive()
    .max(HARD_MAX_BYTES)
    .optional()
    .default(RELATED_DEFAULTS.maxBytes)
    .describe(
      `mode='get': per-related-log byte cap (default ${RELATED_DEFAULTS.maxBytes}).`,
    ),
  ...PAGINATION_SCHEMA,
  ...FORMAT_SCHEMA,
};

type Args = z.infer<z.ZodObject<typeof INPUT>>;

async function listLogs(tm1Client: TM1Client, args: Args) {
  const { processName, since, groupBy, limit, offset, format } = args;
  const files = await tm1Client.server.listErrorLogFiles({
    processName,
    since,
    top: 500,
  });

  if (groupBy === "process") {
    const acc = new Map<
      string,
      { count: number; first: string | null; last: string | null }
    >();
    for (const f of files) {
      const { process, ts } = parseLogName(f.filename);
      const key = process ?? "(unparsed)";
      let g = acc.get(key);
      if (!g) {
        g = { count: 0, first: null, last: null };
        acc.set(key, g);
      }
      g.count++;
      if (ts) {
        if (g.first === null || ts < g.first) g.first = ts;
        if (g.last === null || ts > g.last) g.last = ts;
      }
    }
    const allGroups: ErrorGroup[] = [...acc.entries()]
      .map(([process, g]) => {
        const span = g.first && g.last ? spanDays(g.first, g.last) : 1;
        return {
          process,
          count: g.count,
          firstSeen: formatTs(g.first),
          lastSeen: formatTs(g.last),
          spanDays: span,
          perDay: Math.round((g.count / span) * 100) / 100,
        };
      })
      .sort((a, b) => b.count - a.count || a.process.localeCompare(b.process));
    const groupPage = paginate(allGroups, limit, offset);
    const wrapper = {
      groupBy: "process",
      processName,
      since,
      totalFiles: files.length,
      groupCount: allGroups.length,
      ...groupPage,
    };
    const groupColumns = columnsOf<ErrorGroup>([
      "process",
      "count",
      "firstSeen",
      "lastSeen",
      "spanDays",
      "perDay",
    ]);
    return wrappedPageResponse(wrapper, groupPage, format, {
      title: "Error log summary (by process)",
      columns: groupColumns,
    });
  }

  const page = paginate(files, limit, offset);
  type Row = (typeof files)[number];
  const columns = columnsOf<Row>([
    "filename",
    {
      header: "lastUpdated",
      get: (f) => formatTs(parseLogName(f.filename).ts) ?? "",
    },
  ]);
  return pageResponse(page, format, { title: "Error logs", columns });
}

async function getLog(tm1Client: TM1Client, args: Args) {
  const {
    filename,
    tail,
    maxBytes,
    includeRelated,
    relatedWindowSec,
    relatedMaxFiles,
    relatedMaxBytes,
  } = args;
  if (!filename) {
    throw new TM1Error({
      code: TM1ErrorCode.VALIDATION_ERROR,
      message: "filename is required when mode='get'.",
    });
  }
  const content = maskSecretValues(
    await tm1Client.server.getErrorLogContent(filename),
  );
  const totalBytes = Buffer.byteLength(content, "utf8");
  let body: string;
  let truncated: boolean;
  let truncationReason: string | undefined;

  if (tail !== undefined) {
    const lines = tailLines(content, tail);
    body = lines.body;
    truncated = lines.truncated;
    if (truncated) {
      truncationReason = `tail=${tail} (of ${lines.totalLines} lines)`;
    }
  } else {
    const bytes = truncateTail(content, maxBytes);
    body = bytes.body;
    truncated = bytes.truncated;
    if (truncated) {
      truncationReason = `maxBytes=${maxBytes} (tail-truncated)`;
    }
  }

  const payload: Record<string, unknown> = {
    filename,
    totalBytes,
    returnedBytes: Buffer.byteLength(body, "utf8"),
    truncated,
    ...(truncationReason ? { truncationReason } : {}),
    content: body,
  };

  if (includeRelated === true) {
    const sourceTs = tsFromFilename(filename);
    if (sourceTs === null) {
      payload.related = {
        note: "Source filename has no embedded YYYYMMDDHHMMSS timestamp — relation lookup skipped.",
        files: [],
      };
    } else {
      const allFiles = await tm1Client.server.listErrorLogFiles({ top: 500 });
      const related = await fetchRelatedLogs(
        tm1Client.server,
        allFiles,
        { filename, ts: sourceTs },
        {
          windowSec: relatedWindowSec,
          maxFiles: relatedMaxFiles,
          maxBytes: relatedMaxBytes,
        },
      );
      payload.related = {
        windowSec: relatedWindowSec,
        found: related.found,
        maxFiles: relatedMaxFiles,
        files: related.files,
      };
    }
  }
  return jsonResult(payload);
}

async function diagnose(tm1Client: TM1Client, args: Args) {
  const {
    processName,
    since,
    maxLogs,
    tail,
    includeRelated,
    relatedWindowSec,
    relatedMaxFiles,
  } = args;
  if (!processName) {
    throw new TM1Error({
      code: TM1ErrorCode.VALIDATION_ERROR,
      message: "processName is required when mode='diagnose'.",
    });
  }
  const tailCount = tail ?? DEFAULT_TAIL_LINES;
  const withRelated = includeRelated ?? true;
  const allMatching = await tm1Client.server.listErrorLogFiles({
    processName,
    since,
    top: 500,
  });
  const matching = allMatching.slice(0, maxLogs);

  if (matching.length === 0) {
    return jsonResult({
      processName,
      since: since ?? null,
      logsFound: 0,
      logsReturned: 0,
      logs: [],
    });
  }

  // Cascade siblings come from every process, not just this one.
  const allFiles = withRelated
    ? await tm1Client.server.listErrorLogFiles({ since, top: 500 })
    : [];

  const logs = await Promise.all(
    matching.map(async (f) => {
      let content = "";
      let fetchError: string | undefined;
      let truncated = false;
      let totalLines = 0;

      try {
        const raw = maskSecretValues(
          await tm1Client.server.getErrorLogContent(f.filename),
        );
        const result = tailLines(raw, tailCount);
        content = result.body;
        truncated = result.truncated;
        totalLines = result.totalLines;
      } catch (e) {
        fetchError = maskSecretValues((e as Error).message);
      }

      const entry: Record<string, unknown> = {
        filename: f.filename,
        totalLines,
        truncated,
        ...(fetchError ? { fetchError } : { content }),
      };

      if (withRelated) {
        const sourceTs = tsFromFilename(f.filename);
        if (sourceTs === null) {
          entry.related = {
            note: "No embedded timestamp — cascade lookup skipped.",
            files: [],
          };
        } else {
          const related = await fetchRelatedLogs(
            tm1Client.server,
            allFiles,
            { filename: f.filename, ts: sourceTs },
            {
              windowSec: relatedWindowSec,
              maxFiles: relatedMaxFiles,
              maxBytes: RELATED_DEFAULTS.maxBytes,
            },
          );
          entry.related = {
            windowSec: relatedWindowSec,
            found: related.found,
            files: related.files.map((r) =>
              "error" in r
                ? {
                    filename: r.filename,
                    deltaSec: r.deltaSec,
                    fetchError: r.error,
                  }
                : {
                    filename: r.filename,
                    deltaSec: r.deltaSec,
                    truncated: r.truncated,
                    content: r.content,
                  },
            ),
          };
        }
      }
      return entry;
    }),
  );

  return jsonResult({
    processName,
    since: since ?? null,
    logsFound: allMatching.length,
    logsReturned: logs.length,
    logs,
  });
}

export const registerErrorLogs = defineTool({
  name: "tm1_error_logs",
  description: [
    "Inspect TI process error logs on the TM1 server: 'diagnose' (default: find and tail matching logs + cascade siblings for processName),",
    "'list' (browse or groupBy='process' summary), or 'get' (fetch one log file by filename).",
  ],
  keywords: [
    "error log",
    "diagnose process",
    "failed process",
    "process error",
    "cascade logs",
  ],
  annotations: READ_ONLY,
  input: INPUT,
  handler: async (args, tm1Client) =>
    args.mode === "list"
      ? listLogs(tm1Client, args)
      : args.mode === "get"
        ? getLog(tm1Client, args)
        : diagnose(tm1Client, args),
});
