import { z } from "zod";
import { maskSecretValues } from "../../lib/mask-secrets.js";
import type { ServerService } from "../../tm1-client/services/server-service.js";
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

const TS_RE = /(\d{14})/;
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

export function tailLines(
  content: string,
  n: number,
): { body: string; truncated: boolean; totalLines: number } {
  const trimmed = content.replace(/[\r\n]+$/, "");
  const lines = trimmed.split(/\r?\n/);
  if (lines.length <= n) {
    return { body: trimmed, truncated: false, totalLines: lines.length };
  }
  return {
    body: lines.slice(-n).join("\n"),
    truncated: true,
    totalLines: lines.length,
  };
}

function truncateTail(
  content: string,
  maxBytes: number,
): { body: string; truncated: boolean } {
  const totalBytes = Buffer.byteLength(content, "utf8");
  if (totalBytes <= maxBytes) return { body: content, truncated: false };
  return {
    body: Buffer.from(content, "utf8").subarray(-maxBytes).toString("utf8"),
    truncated: true,
  };
}

function matchesProcessName(filename: string, processName: string): boolean {
  const f = filename.toLowerCase();
  const p = processName.toLowerCase();
  return (
    f === p ||
    f.startsWith(`${p}_`) ||
    f.endsWith(`_${p}.log`) ||
    f.includes(`_${p}_`)
  );
}

function tsFromFilename(filename: string): number | null {
  const m = filename.match(TS_RE);
  if (!m) return null;
  const s = m[1]!;
  const ms = Date.UTC(
    Number(s.slice(0, 4)),
    Number(s.slice(4, 6)) - 1,
    Number(s.slice(6, 8)),
    Number(s.slice(8, 10)),
    Number(s.slice(10, 12)),
    Number(s.slice(12, 14)),
  );
  return Number.isFinite(ms) ? ms : null;
}

export function parseLogName(filename: string): {
  process: string | null;
  ts: string | null;
} {
  const v12 = filename.match(/^ProcessLog_(\d{14})_\d+_(.+)\.jsonl$/i);
  if (v12) return { ts: v12[1]!, process: v12[2]! };
  const modern = filename.match(/^TM1ProcessError_(\d{14})_\d+_(.+)\.log$/i);
  if (modern) {
    const proc = modern[2]!.replace(/_(?=[a-z0-9]*\d)[a-z0-9]{8,}$/, "");
    return { ts: modern[1]!, process: proc };
  }
  const legacy = filename.match(/^(.+)_(\d{8,14})\.log$/i);
  if (legacy) return { ts: legacy[2]!, process: legacy[1]! };
  return { process: null, ts: null };
}

export function formatTs(ts: string | null): string | null {
  if (!ts || ts.length < 8) return null;
  return `${ts.slice(0, 4)}-${ts.slice(4, 6)}-${ts.slice(6, 8)}T${ts.slice(8, 10) || "00"}:${ts.slice(10, 12) || "00"}:${ts.slice(12, 14) || "00"}`;
}

export function spanDays(firstTs: string, lastTs: string): number {
  const toDate = (ts: string) => {
    const iso = formatTs(ts);
    return iso ? new Date(iso) : null;
  };
  const a = toDate(firstTs);
  const b = toDate(lastTs);
  if (!a || !b || Number.isNaN(a.getTime()) || Number.isNaN(b.getTime()))
    return 1;
  return Math.max(1, Math.floor((b.getTime() - a.getTime()) / 86_400_000) + 1);
}

type RelatedLogEntry =
  | {
      filename: string;
      deltaSec: number;
      totalBytes: number;
      returnedBytes: number;
      truncated: boolean;
      content: string;
    }
  | { filename: string; deltaSec: number; error: string };

async function fetchRelatedLogs(
  server: Pick<ServerService, "getErrorLogContent">,
  allFiles: ReadonlyArray<{ filename: string }>,
  source: { filename: string; ts: number },
  opts: { windowSec: number; maxFiles: number; maxBytes: number },
): Promise<{ found: number; files: RelatedLogEntry[] }> {
  const windowMs = opts.windowSec * 1000;
  const candidates = allFiles
    .filter((f) => f.filename !== source.filename)
    .map((f) => ({ filename: f.filename, ts: tsFromFilename(f.filename) }))
    .filter((f): f is { filename: string; ts: number } => f.ts !== null)
    .filter((f) => Math.abs(f.ts - source.ts) <= windowMs)
    .sort((a, b) => Math.abs(a.ts - source.ts) - Math.abs(b.ts - source.ts));

  const files = await Promise.all(
    candidates.slice(0, opts.maxFiles).map(async ({ filename, ts }) => {
      const deltaSec = Math.round((ts - source.ts) / 1000);
      try {
        const raw = maskSecretValues(await server.getErrorLogContent(filename));
        const { body, truncated } = truncateTail(raw, opts.maxBytes);
        return {
          filename,
          deltaSec,
          totalBytes: Buffer.byteLength(raw, "utf8"),
          returnedBytes: Buffer.byteLength(body, "utf8"),
          truncated,
          content: body,
        };
      } catch (e) {
        return {
          filename,
          deltaSec,
          error: maskSecretValues((e as Error).message),
        };
      }
    }),
  );
  return { found: candidates.length, files };
}

interface ErrorGroup {
  process: string;
  count: number;
  firstSeen: string | null;
  lastSeen: string | null;
  spanDays: number;
  perDay: number;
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
  input: {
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
  },
  handler: async (
    {
      mode,
      processName,
      filename,
      since,
      groupBy,
      maxLogs,
      tail,
      maxBytes,
      includeRelated,
      relatedWindowSec,
      relatedMaxFiles,
      relatedMaxBytes,
      limit,
      offset,
      format,
    },
    tm1Client,
  ) => {
    if (mode === "list") {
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
          .sort(
            (a, b) => b.count - a.count || a.process.localeCompare(b.process),
          );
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

    if (mode === "get") {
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
          const allFiles = await tm1Client.server.listErrorLogFiles({
            top: 500,
          });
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

    // mode === "diagnose"
    if (!processName) {
      throw new TM1Error({
        code: TM1ErrorCode.VALIDATION_ERROR,
        message: "processName is required when mode='diagnose'.",
      });
    }
    const tailCount = tail ?? DEFAULT_TAIL_LINES;
    const withRelated = includeRelated ?? true;
    const allFiles = await tm1Client.server.listErrorLogFiles({
      since,
      top: 500,
    });
    const matching = allFiles
      .filter((f) => matchesProcessName(f.filename, processName))
      .slice(0, maxLogs);

    if (matching.length === 0) {
      return jsonResult({
        processName,
        since: since ?? null,
        logsFound: 0,
        logsReturned: 0,
        logs: [],
      });
    }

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
      logsFound: matching.length,
      logsReturned: logs.length,
      logs,
    });
  },
});
