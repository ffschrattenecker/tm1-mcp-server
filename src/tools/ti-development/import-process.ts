import { promises as fs } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { TM1Error, TM1ErrorCode } from "../../types.js";
import { compileUserRegex } from "../../lib/safe-regex.js";
import { parseProFile, type ParsedProcess } from "../../lib/pro-format.js";
import { parseProcessFromGit, toCodeBlob } from "../../lib/git-process.js";
import { tm1NameKey } from "../../lib/tm1-name.js";
import { readLocalTextFile, resolveLocalPath } from "../local-file.js";
import { IDEMPOTENT_DESTRUCTIVE } from "../annotations.js";
import { defineTool } from "../define-tool.js";
import {
  deployModeError,
  runPreflight,
  writeInstall,
  type PreflightFailure,
} from "./preflight.js";
import { loadProSource, PRO_SOURCE_SCHEMA } from "./pro-source.js";
import { jsonError, jsonResult } from "../format.js";
import { extraMeta, extraNotify } from "../context.js";
import type { TM1Client } from "../../tm1-client.js";
import type { ProcessUpdate } from "../../tm1-client/services/process-service.js";

const MAX_BUNDLE_FILES = 200;
const MAX_BUNDLE_DEPTH = 5;

interface BundleFileResult {
  file: string;
  processName: string | null;
  status: "created" | "updated" | "skipped" | "preflight_failed" | "error";
  error?: string;
  preflightErrors?: PreflightFailure["errors"];
}

const INPUT = {
  format: z
    .enum(["pro", "git"])
    .optional()
    .default("pro")
    .describe("Import format: 'pro' (default) or 'git' (JSON + .ti pair)."),
  ...PRO_SOURCE_SCHEMA,
  directory: z
    .string()
    .optional()
    .describe(
      "format='pro': absolute host path to a directory of .pro files to bulk-install.",
    ),
  recursive: z
    .boolean()
    .optional()
    .default(false)
    .describe("Bundle mode: recurse into subdirectories (default false)."),
  pattern: z
    .string()
    .max(500)
    .optional()
    .describe("Bundle mode: regex on filename (default: *.pro)."),
  continueOnError: z
    .boolean()
    .optional()
    .default(false)
    .describe("Bundle mode: continue after a file fails (default false)."),
  dryRun: z
    .boolean()
    .optional()
    .default(false)
    .describe("Parse + preflight + mode check only, no writes."),
  jsonContent: z
    .string()
    .optional()
    .describe("format='git': raw '{name}.json' body as string."),
  tiContent: z
    .string()
    .optional()
    .describe("format='git': raw '{name}.ti' body as string."),
  jsonPath: z
    .string()
    .optional()
    .describe("format='git': absolute host path to the .json file."),
  tiPath: z
    .string()
    .optional()
    .describe("format='git': absolute host path to the .ti file."),
  processName: z
    .string()
    .optional()
    .describe("Override process name (single-process mode)."),
  mode: z
    .enum(["create", "update", "upsert"])
    .optional()
    .default("upsert")
    .describe("Deployment mode (default: upsert)."),
  preflight: z
    .boolean()
    .optional()
    .default(false)
    .describe(
      "Run TM1's native syntax check (tm1.CompileProcess) before applying (default false).",
    ),
  dataSourcePassword: z
    .string()
    .optional()
    .describe(
      "ODBC password to inject in clear text (single-process mode; ignored for non-ODBC datasources).",
    ),
};

type Args = z.infer<z.ZodObject<typeof INPUT>>;

/** The writeInstall payload for a parsed process; footer fields only when the source has them. */
function toProcessUpdate(
  p: ParsedProcess,
  codeBlob: string | undefined,
): ProcessUpdate {
  return {
    ...(codeBlob !== undefined
      ? { codeBlob }
      : {
          code: {
            prolog: p.prolog,
            metadata: p.metadata,
            data: p.data,
            epilog: p.epilog,
          },
        }),
    parameters: p.parameters,
    variables: p.variables,
    ...(p.variablesUIData !== undefined
      ? { variablesUIData: p.variablesUIData }
      : {}),
    dataSource: p.dataSource,
    ...(p.uiData !== undefined ? { uiData: p.uiData } : {}),
    ...(p.hasSecurityAccess !== undefined
      ? { hasSecurityAccess: p.hasSecurityAccess }
      : {}),
  };
}

function parsedSummary(p: ParsedProcess) {
  return {
    prologLines: p.prolog.split("\n").length,
    metadataLines: p.metadata.split("\n").length,
    dataLines: p.data.split("\n").length,
    epilogLines: p.epilog.split("\n").length,
    parameterCount: p.parameters.length,
    variableCount: p.variables.length,
    dataSourceType: p.dataSource.type,
  };
}

/** Shared tail of the single-process modes: preflight, mode gate, dryRun, write. */
async function installOne(
  tm1Client: TM1Client,
  args: Args,
  parsed: ParsedProcess,
  processName: string,
  codeBlob: string | undefined,
  extraSummary: Record<string, unknown> = {},
) {
  const { format, mode, preflight, dryRun, dataSourcePassword } = args;
  if (parsed.dataSource.type === "ODBC" && dataSourcePassword !== undefined) {
    parsed.dataSource.password = dataSourcePassword;
  }

  if (preflight) {
    const failure = await runPreflight(tm1Client, {
      ...parsed,
      name: processName,
    });
    if (failure) return jsonError(failure);
  }

  const exists = await tm1Client.processes.exists(processName);
  const modeError = deployModeError(mode, exists, processName);
  if (modeError) throw modeError;

  const summary = {
    processName,
    ...extraSummary,
    parsed: parsedSummary(parsed),
  };
  if (dryRun) {
    return jsonResult({
      format,
      dryRun: true,
      action: exists ? "wouldUpdate" : "wouldCreate",
      ...summary,
    });
  }

  await writeInstall(
    tm1Client.processes,
    processName,
    toProcessUpdate(parsed, codeBlob),
    { exists, withHints: true },
  );

  return jsonResult({
    format,
    action: exists ? "updated" : "created",
    ...summary,
  });
}

async function importGit(tm1Client: TM1Client, args: Args) {
  const {
    jsonContent,
    tiContent,
    jsonPath,
    tiPath,
    processName: nameOverride,
  } = args;
  let json = jsonContent ?? "";
  let ti = tiContent ?? "";
  if (!json && jsonPath) {
    json = await readLocalTextFile(resolveLocalPath(jsonPath, "jsonPath"));
  }
  if (!ti && tiPath) {
    ti = await readLocalTextFile(resolveLocalPath(tiPath, "tiPath"));
  }
  if (!json || !ti) {
    throw new TM1Error({
      code: TM1ErrorCode.VALIDATION_ERROR,
      message:
        "Provide both the JSON and TI parts (jsonContent+tiContent or jsonPath+tiPath)",
    });
  }

  let parsed: ParsedProcess;
  try {
    parsed = parseProcessFromGit(json, ti);
  } catch (err) {
    throw new TM1Error({
      code: TM1ErrorCode.VALIDATION_ERROR,
      message: (err as Error).message,
    });
  }

  const processName = nameOverride ?? parsed.name;
  if (!processName) {
    throw new TM1Error({
      code: TM1ErrorCode.VALIDATION_ERROR,
      message:
        "Process name not found in JSON ('Name', or 'name' in the older layout) and no name override provided",
    });
  }

  return installOne(
    tm1Client,
    args,
    parsed,
    processName,
    toCodeBlob(ti, parsed),
    parsed.hasSecurityAccess !== undefined
      ? { hasSecurityAccess: parsed.hasSecurityAccess }
      : {},
  );
}

async function importProFile(tm1Client: TM1Client, args: Args) {
  const parsed = await loadProSource(args);
  const processName = args.processName ?? parsed.name;
  if (!processName) {
    throw new TM1Error({
      code: TM1ErrorCode.VALIDATION_ERROR,
      message:
        "Process name not found in .pro (602,'Name') and no name override provided",
    });
  }
  return installOne(tm1Client, args, parsed, processName, undefined);
}

async function collectBundleFiles(
  root: string,
  filenameRe: RegExp,
  recursive: boolean,
): Promise<string[]> {
  const files: string[] = [];
  async function collect(dir: string, depth: number): Promise<void> {
    if (depth > MAX_BUNDLE_DEPTH || files.length >= MAX_BUNDLE_FILES) return;
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const e of entries) {
      if (files.length >= MAX_BUNDLE_FILES) break;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (recursive) await collect(full, depth + 1);
      } else if (e.isFile() && filenameRe.test(e.name)) {
        files.push(full);
      }
    }
  }
  await collect(root, 0);
  return files.sort();
}

async function importProBundle(
  tm1Client: TM1Client,
  args: Args & { directory: string },
  extra: unknown,
) {
  const {
    format,
    directory,
    recursive,
    pattern,
    continueOnError,
    dryRun,
    mode,
    preflight,
  } = args;
  const progressToken = extraMeta(extra)?.progressToken as
    string | number | undefined;
  const notify = extraNotify(extra);
  const sendProgress = (
    progress: number,
    total: number,
    message: string,
  ): void => {
    if (progressToken === undefined || notify === undefined) return;
    void notify({
      method: "notifications/progress",
      params: { progressToken, progress, total, message },
    }).catch(() => undefined);
  };

  const files = await collectBundleFiles(
    resolveLocalPath(directory, "directory"),
    pattern ? compileUserRegex(pattern, undefined, "pattern") : /\.pro$/i,
    recursive,
  );
  if (files.length === 0) {
    return jsonResult({ directory, filesFound: 0, results: [] });
  }

  const installed = await tm1Client.processes.list({ namesOnly: true });
  const installedKeys = new Set(
    installed.map((p: { name: string }) => tm1NameKey(p.name)),
  );

  const loadedFiles = await Promise.all(
    files.map(async (file) => {
      try {
        const body = await readLocalTextFile(
          resolveLocalPath(file, "directory"),
        );
        return {
          file,
          parsed: parseProFile(body),
          err: undefined as unknown,
        };
      } catch (err) {
        return { file, parsed: undefined, err };
      }
    }),
  );

  const overwrites: string[] = [];
  if (mode !== "create") {
    for (const item of loadedFiles) {
      const n = item.parsed?.name;
      if (n && installedKeys.has(tm1NameKey(n))) overwrites.push(n);
    }
  }

  const results: BundleFileResult[] = [];
  let stopped = false;
  sendProgress(0, files.length, `starting install of ${files.length} files`);

  for (let i = 0; i < loadedFiles.length; i++) {
    const { file, parsed, err: readErr } = loadedFiles[i]!;
    sendProgress(i, loadedFiles.length, `processing ${path.basename(file)}`);
    if (stopped) {
      results.push({
        file,
        processName: null,
        status: "skipped",
        error: "stopped after earlier failure",
      });
      continue;
    }
    let processName: string | null = null;
    try {
      if (readErr !== undefined) {
        throw readErr instanceof Error ? readErr : new Error(String(readErr));
      }
      if (!parsed) throw new Error("Failed to parse .pro file");
      processName = parsed.name || null;
      if (!processName) {
        results.push({
          file,
          processName: null,
          status: "error",
          error: "Process name not found in .pro",
        });
        if (!continueOnError) stopped = true;
        continue;
      }

      if (preflight) {
        const failure = await runPreflight(tm1Client, {
          ...parsed,
          name: processName,
        });
        if (failure) {
          results.push({
            file,
            processName,
            status: "preflight_failed",
            error: failure.message,
            ...(failure.errors ? { preflightErrors: failure.errors } : {}),
          });
          if (!continueOnError) stopped = true;
          continue;
        }
      }

      const exists = installedKeys.has(tm1NameKey(processName));
      const modeError = deployModeError(mode, exists, processName);
      if (modeError) {
        results.push({
          file,
          processName,
          status: "error",
          error: modeError.message,
        });
        if (!continueOnError) stopped = true;
        continue;
      }

      if (dryRun) {
        results.push({
          file,
          processName,
          status: exists ? "updated" : "created",
        });
        continue;
      }

      await writeInstall(
        tm1Client.processes,
        processName,
        toProcessUpdate(parsed, undefined),
        { exists },
      );
      installedKeys.add(tm1NameKey(processName));
      results.push({
        file,
        processName,
        status: exists ? "updated" : "created",
      });
    } catch (err) {
      const msg =
        err instanceof TM1Error
          ? `${err.code}: ${err.message}`
          : ((err as Error).message ?? String(err));
      results.push({ file, processName, status: "error", error: msg });
      if (!continueOnError) stopped = true;
    }
  }

  sendProgress(files.length, files.length, "install complete");
  const count = (s: BundleFileResult["status"]) =>
    results.filter((r) => r.status === s).length;
  return jsonResult({
    format,
    directory,
    filesFound: files.length,
    dryRun,
    mode,
    overwrites,
    counts: {
      created: count("created"),
      updated: count("updated"),
      preflight_failed: count("preflight_failed"),
      error: count("error"),
      skipped: count("skipped"),
    },
    results,
  });
}

export const registerImportProcess = defineTool({
  name: "tm1_import_process",
  description: [
    "Deploy a TI process from a '.pro' file (filePath/content), a '.pro' directory bundle (directory),",
    "or a 'git' pair ('{name}.json' + '{name}.ti' via paths or inline content). Supports create, update, or upsert (default).",
  ],
  keywords: [
    "import process",
    "deploy pro",
    "import pro",
    "deploy git",
    "tm1-git",
    "bulk import",
    "pro bundle",
  ],
  annotations: IDEMPOTENT_DESTRUCTIVE,
  input: INPUT,
  handler: async (args, tm1Client, extra) => {
    if (args.format === "git") return importGit(tm1Client, args);
    const { directory } = args;
    if (!directory) return importProFile(tm1Client, args);
    if (args.filePath || args.content) {
      throw new TM1Error({
        code: TM1ErrorCode.VALIDATION_ERROR,
        message:
          "Pass either directory (bundle) or filePath/content (single .pro), not both.",
      });
    }
    return importProBundle(tm1Client, { ...args, directory }, extra);
  },
});
