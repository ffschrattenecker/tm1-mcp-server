import { promises as fs } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { TM1Error } from "../../types.js";
import { compileUserRegex } from "../../lib/safe-regex.js";
import { parseProFile } from "../../lib/pro-parser.js";
import { tm1NameKey } from "../../lib/tm1-name.js";
import { resolveLocalPath } from "../local-file.js";
import { IDEMPOTENT_DESTRUCTIVE } from "../annotations.js";
import { defineTool } from "../define-tool.js";
import {
  deployModeError,
  runPreflight,
  writeInstall,
  type PreflightFailure,
} from "./preflight.js";
import { jsonResult } from "../format.js";
import { extraMeta, extraNotify } from "../context.js";

interface FileResult {
  file: string;
  processName: string | null;
  status: "created" | "updated" | "skipped" | "preflight_failed" | "error";
  error?: string;
  preflightErrors?: PreflightFailure["errors"];
}

export const registerInstallProBundle = defineTool({
  name: "tm1_install_pro_bundle",
  description: [
    "Deploy all .pro files from a host directory in one call using tm1_import_pro_file logic per file.",
    "Non-recursive and stop-on-first-failure by default; pass recursive=true or continueOnError=true to change.",
  ],
  keywords: ["bulk import", "deploy directory", "pro bundle"],
  annotations: IDEMPOTENT_DESTRUCTIVE,
  input: {
    directory: z
      .string()
      .describe("Absolute host path to directory containing .pro files."),
    recursive: z
      .boolean()
      .optional()
      .default(false)
      .describe("Recurse into subdirectories (default false)"),
    pattern: z
      .string()
      .optional()
      .describe(
        "Regex (JS) on filename. Default: matches *.pro (case-insensitive).",
      ),
    mode: z
      .enum(["create", "update", "upsert"])
      .optional()
      .default("upsert")
      .describe("Per-file deployment mode (default upsert)"),
    preflight: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "Per file: run TM1's native syntax check (tm1.CompileProcess) on the payload; a failure marks the file preflight_failed. Default false.",
      ),
    continueOnError: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "Continue installing remaining files after a failure. Default false (stop on first error).",
      ),
    dryRun: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "Parse + preflight only — no create/update calls. Default false.",
      ),
  },
  handler: async (
    { directory, recursive, pattern, mode, preflight, continueOnError, dryRun },
    tm1Client,
    extra,
  ) => {
    // Emit MCP progress notifications per-file so clients can show
    // a moving progress bar during multi-file deploys. Only fires when the
    // client opted in by passing _meta.progressToken in the tool call;
    // sendNotification is fire-and-forget so a non-progress-aware client
    // can't break the install loop.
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

    const safeDir = resolveLocalPath(directory, "directory");
    const filenameRe = pattern
      ? compileUserRegex(pattern, undefined, "pattern")
      : /\.pro$/i;

    async function collect(dir: string): Promise<string[]> {
      const out: string[] = [];
      const entries = await fs.readdir(dir, { withFileTypes: true });
      for (const e of entries) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (recursive) out.push(...(await collect(full)));
        } else if (e.isFile() && filenameRe.test(e.name)) {
          out.push(full);
        }
      }
      return out;
    }

    const files = (await collect(safeDir)).sort();
    if (files.length === 0) {
      return jsonResult({ directory, filesFound: 0, results: [] });
    }

    const installed = await tm1Client.processes.list({ namesOnly: true });
    const installedKeys = new Set(
      installed.map((p: { name: string }) => tm1NameKey(p.name)),
    );

    // Which files would replace an installed process (reported in summary / dryRun).
    const overwrites: string[] = [];
    if (mode !== "create") {
      for (const file of files) {
        try {
          const name = parseProFile(await fs.readFile(file, "utf8")).name;
          if (name && installedKeys.has(tm1NameKey(name)))
            overwrites.push(name);
        } catch {
          /* unreadable or unparseable — reported per file below */
        }
      }
    }

    const results: FileResult[] = [];
    let stopped = false;
    sendProgress(0, files.length, `starting install of ${files.length} files`);

    for (let i = 0; i < files.length; i++) {
      const file = files[i]!;
      sendProgress(i, files.length, `processing ${path.basename(file)}`);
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
        const body = await fs.readFile(file, "utf8");
        const parsed = parseProFile(body);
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
          {
            code: {
              prolog: parsed.prolog,
              metadata: parsed.metadata,
              data: parsed.data,
              epilog: parsed.epilog,
            },
            parameters: parsed.parameters,
            variables: parsed.variables,
            ...(parsed.variablesUIData !== undefined
              ? { variablesUIData: parsed.variablesUIData }
              : {}),
            dataSource: parsed.dataSource,
            ...(parsed.uiData !== undefined ? { uiData: parsed.uiData } : {}),
            ...(parsed.hasSecurityAccess !== undefined
              ? { hasSecurityAccess: parsed.hasSecurityAccess }
              : {}),
          },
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
        results.push({
          file,
          processName,
          status: "error",
          error: msg,
        });
        if (!continueOnError) stopped = true;
      }
    }

    sendProgress(files.length, files.length, "install complete");
    const summary = {
      directory,
      filesFound: files.length,
      dryRun,
      mode,
      overwrites,
      counts: {
        created: results.filter((r) => r.status === "created").length,
        updated: results.filter((r) => r.status === "updated").length,
        preflight_failed: results.filter((r) => r.status === "preflight_failed")
          .length,
        error: results.filter((r) => r.status === "error").length,
        skipped: results.filter((r) => r.status === "skipped").length,
      },
      results,
    };
    return jsonResult(summary);
  },
});
