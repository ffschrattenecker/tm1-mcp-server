import { promises as fs } from "node:fs";
import { z } from "zod";
import { TM1Error, TM1ErrorCode } from "../../types.js";
import { resolveLocalPath } from "../local-file.js";
import { parseProcessFromGit, toCodeBlob } from "../../lib/git-process.js";
import { IDEMPOTENT_DESTRUCTIVE } from "../annotations.js";
import { defineTool } from "../define-tool.js";
import { deployModeError, runPreflight, writeInstall } from "./preflight.js";
import { jsonError, jsonResult } from "../format.js";

export const registerImportProcessFromGit = defineTool({
  name: "tm1_import_process_from_git",
  description: [
    "Deploy one TI process from the tm1-git two-file layout ('{name}.json' + '{name}.ti', via paths or inline content); supports create, update, or upsert (default).",
    "For ODBC processes pass dataSourcePassword to re-inject the credential stripped on export.",
  ],
  keywords: ["deploy git", "tm1-git", "import ti", "json ti"],
  annotations: IDEMPOTENT_DESTRUCTIVE,
  input: {
    jsonContent: z
      .string()
      .optional()
      .describe("Raw '{name}.json' body as string (structure)."),
    tiContent: z
      .string()
      .optional()
      .describe("Raw '{name}.ti' body as string (procedure tabs)."),
    jsonPath: z
      .string()
      .optional()
      .describe("Absolute host path to the .json file."),
    tiPath: z
      .string()
      .optional()
      .describe("Absolute host path to the .ti file."),
    processName: z
      .string()
      .optional()
      .describe("Override process name. Default: name from the JSON."),
    mode: z
      .enum(["create", "update", "upsert"])
      .optional()
      .default("upsert")
      .describe("Deployment mode (default: upsert)"),
    dataSourcePassword: z
      .string()
      .optional()
      .describe(
        "ODBC password to re-inject, in clear text; the target server encrypts it. Overrides whatever the .json carries. Export omits the password unless includeDataSourcePassword was set, which is possible on v12 only — so on v11 this is the only way to deploy a working ODBC process. Ignored for non-ODBC datasources.",
      ),
    preflight: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "Run TM1's native syntax check (tm1.CompileProcess) on the payload before applying; abort on syntax error. Default false.",
      ),
  },
  handler: async (
    {
      jsonContent,
      tiContent,
      jsonPath,
      tiPath,
      processName: nameOverride,
      mode,
      dataSourcePassword,
      preflight,
    },
    tm1Client,
  ) => {
    let json = jsonContent ?? "";
    let ti = tiContent ?? "";
    if (!json && jsonPath)
      json = await fs.readFile(resolveLocalPath(jsonPath, "jsonPath"), "utf8");
    if (!ti && tiPath)
      ti = await fs.readFile(resolveLocalPath(tiPath, "tiPath"), "utf8");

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
      // The parser refuses code outside a tab region and a repeated tab, so
      // the parsed tabs are exactly what the blob deploys (a file in the
      // extension's former layout is rebuilt from them by toCodeBlob).
      const failure = await runPreflight(tm1Client, {
        ...definition,
        name: processName,
      });
      if (failure) return jsonError(failure);
    }

    const exists = await tm1Client.processes.exists(processName);
    const modeError = deployModeError(mode, exists, processName);
    if (modeError) throw modeError;

    // Write code via TM1's native Code property and let the server split it
    // into the four tabs. This is a full replace — tabs whose region is absent
    // are cleared. toCodeBlob sends the .ti as is (CRLF, as TM1 expects) and
    // rebuilds only a file in the extension's former layout.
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
      action: exists ? "updated" : "created",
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
    });
  },
});
