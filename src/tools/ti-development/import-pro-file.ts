import { z } from "zod";
import { TM1Error, TM1ErrorCode } from "../../types.js";
import { IDEMPOTENT_DESTRUCTIVE } from "../annotations.js";
import { defineTool } from "../define-tool.js";
import { deployModeError, runPreflight, writeInstall } from "./preflight.js";
import { loadProSource, PRO_SOURCE_SCHEMA } from "./pro-source.js";
import { jsonError, jsonResult } from "../format.js";

export const registerImportProFile = defineTool({
  name: "tm1_import_pro_file",
  description: [
    "Deploy one TI process from a legacy .pro file (filePath or inline content); supports create, update, or upsert (default).",
    "For ODBC processes pass dataSourcePassword (only v12 tm1_export_process_to_pro exports carry it). For a directory of .pro files use tm1_install_pro_bundle.",
  ],
  keywords: ["deploy pro", "import pro", "pro file"],
  annotations: IDEMPOTENT_DESTRUCTIVE,
  input: {
    ...PRO_SOURCE_SCHEMA,
    processName: z
      .string()
      .optional()
      .describe(
        "Override process name. Default: name parsed from .pro (602,'Name').",
      ),
    mode: z
      .enum(["create", "update", "upsert"])
      .optional()
      .default("upsert")
      .describe("Deployment mode (default: upsert)"),
    preflight: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "Run TM1's native syntax check (tm1.CompileProcess) on the payload before applying; abort on syntax error. Default false.",
      ),
    dataSourcePassword: z
      .string()
      .optional()
      .describe(
        "ODBC password to inject, in clear text; the target server encrypts it. Overrides whatever the file carries. This is the normal way to deploy an ODBC process: a .pro from TM1's own Datadir has its slot 565 ignored (that encoding cannot be replayed over REST), and a v11 export never carries a password. Ignored for non-ODBC datasources.",
      ),
  },
  handler: async (
    {
      filePath,
      content,
      processName: nameOverride,
      mode,
      preflight,
      dataSourcePassword,
    },
    tm1Client,
  ) => {
    const parsed = await loadProSource({ filePath, content });
    if (parsed.dataSource.type === "ODBC" && dataSourcePassword !== undefined)
      parsed.dataSource.password = dataSourcePassword;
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
      action: exists ? "updated" : "created",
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
    });
  },
});
