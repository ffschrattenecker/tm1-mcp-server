import { promises as fs } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { TM1Error, TM1ErrorCode } from "../../types.js";
import { compileUserRegex } from "../../lib/safe-regex.js";
import { parseProFile } from "../../lib/pro-format.js";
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

const MAX_BUNDLE_FILES = 200;
const MAX_BUNDLE_DEPTH = 5;

interface BundleFileResult {
  file: string;
  processName: string | null;
  status: "created" | "updated" | "skipped" | "preflight_failed" | "error";
  error?: string;
  preflightErrors?: PreflightFailure["errors"];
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
  input: {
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
  },
  handler: async (
    {
      format,
      filePath,
      content,
      directory,
      recursive,
      pattern,
      continueOnError,
      dryRun,
      jsonContent,
      tiContent,
      jsonPath,
      tiPath,
      processName: nameOverride,
      mode,
      preflight,
      dataSourcePassword,
    },
    tm1Client,
    extra,
  ) => {
    if (format === "git") {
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

      let parsed;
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

      const dataSource = { ...parsed.dataSource };
      if (dataSource.type === "ODBC" && dataSourcePassword !== undefined) {
        dataSource.password = dataSourcePassword;
      }
      const definition = { ...parsed, dataSource };

      if (preflight) {
        const failure = await runPreflight(tm1Client, {
          ...definition,
          name: processName,
        });
        if (failure) return jsonError(failure);
      }

      const exists = await tm1Client.processes.exists(processName);
      const modeError = deployModeError(mode, exists, processName);
      if (modeError) throw modeError;

      const summary = {
        processName,
        ...(parsed.hasSecurityAccess !== undefined
          ? { hasSecurityAccess: parsed.hasSecurityAccess }
          : {}),
        parsed: {
          prologLines: parsed.prolog.split("\n").length,
          metadataLines: parsed.metadata.split("\n").length,
          dataLines: parsed.data.split("\n").length,
          epilogLines: parsed.epilog.split("\n").length,
          parameterCount: parsed.parameters.length,
          variableCount: parsed.variables.length,
          dataSourceType: dataSource.type,
        },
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
        {
          codeBlob: toCodeBlob(ti, parsed),
          parameters: definition.parameters,
          variables: definition.variables,
          ...(definition.variablesUIData !== undefined
            ? { variablesUIData: definition.variablesUIData }
            : {}),
          dataSource: definition.dataSource,
          ...(definition.uiData !== undefined
            ? { uiData: definition.uiData }
            : {}),
          ...(definition.hasSecurityAccess !== undefined
            ? { hasSecurityAccess: definition.hasSecurityAccess }
            : {}),
        },
        { exists, withHints: true },
      );

      return jsonResult({
        format,
        action: exists ? "updated" : "created",
        ...summary,
      });
    }

    // format === "pro" bundle mode
    if (directory) {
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

      const files: string[] = [];
      async function collect(dir: string, depth: number): Promise<void> {
        if (depth > MAX_BUNDLE_DEPTH || files.length >= MAX_BUNDLE_FILES) {
          return;
        }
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
      await collect(safeDir, 0);
      files.sort();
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
      sendProgress(
        0,
        files.length,
        `starting install of ${files.length} files`,
      );

      for (let i = 0; i < loadedFiles.length; i++) {
        const { file, parsed, err: readErr } = loadedFiles[i]!;
        sendProgress(
          i,
          loadedFiles.length,
          `processing ${path.basename(file)}`,
        );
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
            throw readErr instanceof Error
              ? readErr
              : new Error(String(readErr));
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
      return jsonResult({
        format,
        directory,
        filesFound: files.length,
        dryRun,
        mode,
        overwrites,
        counts: {
          created: results.filter((r) => r.status === "created").length,
          updated: results.filter((r) => r.status === "updated").length,
          preflight_failed: results.filter(
            (r) => r.status === "preflight_failed",
          ).length,
          error: results.filter((r) => r.status === "error").length,
          skipped: results.filter((r) => r.status === "skipped").length,
        },
        results,
      });
    }

    // format === "pro" single file
    const parsed = await loadProSource({ filePath, content });
    if (parsed.dataSource.type === "ODBC" && dataSourcePassword !== undefined) {
      parsed.dataSource.password = dataSourcePassword;
    }
    const processName = nameOverride ?? parsed.name;
    if (!processName) {
      throw new TM1Error({
        code: TM1ErrorCode.VALIDATION_ERROR,
        message:
          "Process name not found in .pro (602,'Name') and no name override provided",
      });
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
      parsed: {
        prologLines: parsed.prolog.split("\n").length,
        metadataLines: parsed.metadata.split("\n").length,
        dataLines: parsed.data.split("\n").length,
        epilogLines: parsed.epilog.split("\n").length,
        parameterCount: parsed.parameters.length,
        variableCount: parsed.variables.length,
        dataSourceType: parsed.dataSource.type,
      },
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
      { exists, withHints: true },
    );

    return jsonResult({
      format,
      action: exists ? "updated" : "created",
      ...summary,
    });
  },
});
