import { promises as fs } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { resolveLocalPath } from "../local-file.js";
import { serializeToPro } from "../../lib/pro-format.js";
import {
  EMPTY_CODE_BLOB,
  parseProcessFromGit,
  serializeProcessToGit,
} from "../../lib/git-process.js";
import {
  MASK_SECRETS_DESCRIPTION,
  maskCode,
  maskSecretValues,
  resolveMaskSecrets,
  maskSecretsInput,
} from "../../lib/mask-secrets.js";
import { TM1Error, TM1ErrorCode } from "../../types.js";
import { READ_ONLY } from "../annotations.js";
import { defineTool } from "../define-tool.js";
import { jsonResult } from "../format.js";

export const registerExportProcess = defineTool({
  name: "tm1_export_process",
  description: [
    "Export one TI process in '.pro' (single file, default) or 'git' ('{name}.json' + '{name}.ti' pair) format.",
    "Returns content inline by default, or writes to disk via writeToFile (.pro) / writeToDir (git). Round-trips with tm1_import_process.",
  ],
  keywords: [
    "export process",
    "pro file",
    "export pro",
    "git export",
    "tm1-git",
    "json ti",
  ],
  annotations: READ_ONLY,
  input: {
    processName: z.string().describe("Name of the TI process to export"),
    format: z
      .enum(["pro", "git"])
      .optional()
      .default("pro")
      .describe("Export format: 'pro' (default) or 'git' (JSON + .ti pair)."),
    writeToFile: z
      .string()
      .optional()
      .describe(
        "format='pro': absolute host path to write the .pro file to. If omitted, content is returned inline.",
      ),
    writeToDir: z
      .string()
      .optional()
      .describe(
        "format='git': absolute host directory to write '{name}.json' and '{name}.ti' into. If omitted, content is returned inline.",
      ),
    maskSecrets: maskSecretsInput(
      `${MASK_SECRETS_DESCRIPTION} Inline copy only; files written to disk stay unmasked.`,
    ),
    includeDataSourcePassword: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "Write the ODBC datasource password into the exported file. v12 ONLY (v11 refuses it). Requires writeToFile/writeToDir.",
      ),
  },
  handler: async (
    {
      processName,
      format,
      writeToFile,
      writeToDir,
      maskSecrets,
      includeDataSourcePassword,
    },
    tm1Client,
  ) => {
    const maskInline = resolveMaskSecrets(maskSecrets);

    if (format === "git") {
      if (includeDataSourcePassword && !writeToDir) {
        throw new TM1Error({
          code: TM1ErrorCode.VALIDATION_ERROR,
          message:
            "includeDataSourcePassword requires writeToDir — the credential must go to a file, not into the inline response.",
        });
      }
      if (includeDataSourcePassword && tm1Client.version !== 12) {
        throw new TM1Error({
          code: TM1ErrorCode.VALIDATION_ERROR,
          message:
            "includeDataSourcePassword is v12-only. On v11 the exported credential stops working when the TM1 service restarts. To clone a process with its password inside this instance use tm1_upsert_process(copyFrom=...); to deploy elsewhere, export without the password and pass dataSourcePassword to tm1_import_process.",
        });
      }

      const includePassword = includeDataSourcePassword === true;
      const [codeBlob, header] = await Promise.all([
        tm1Client.processes.getCodeBlob(processName),
        tm1Client.processes.getGitHeader(processName),
      ]);
      const { json, credentialsOmitted } = serializeProcessToGit(header, {
        includePassword,
      });
      const ti = codeBlob === "" ? EMPTY_CODE_BLOB : codeBlob;
      const inlineTi = maskInline ? maskCode(maskSecretValues(ti)) : ti;
      const inlineJson = maskInline ? maskSecretValues(json) : json;

      let warning: string | undefined;
      try {
        parseProcessFromGit(json, ti);
      } catch (e) {
        warning = `tm1_import_process would refuse this export: ${(e as Error).message}`;
      }

      const jsonFileName = `${processName}.json`;
      const tiFileName = `${processName}.ti`;
      const writtenTo: { json: string | null; ti: string | null } = {
        json: null,
        ti: null,
      };
      if (writeToDir) {
        if (/[\\/]|\.\./.test(processName)) {
          throw new TM1Error({
            code: TM1ErrorCode.VALIDATION_ERROR,
            message: `Process name '${processName}' contains path separators; cannot derive safe file names`,
          });
        }
        const dir = resolveLocalPath(writeToDir, "writeToDir");
        const jsonPath = resolveLocalPath(
          path.join(dir, jsonFileName),
          "writeToDir",
        );
        const tiPath = resolveLocalPath(
          path.join(dir, tiFileName),
          "writeToDir",
        );
        await fs.mkdir(dir, { recursive: true });
        await fs.writeFile(jsonPath, json, "utf8");
        await fs.writeFile(tiPath, ti, "utf8");
        writtenTo.json = jsonPath;
        writtenTo.ti = tiPath;
      }

      return jsonResult({
        format,
        processName,
        jsonFileName,
        tiFileName,
        parameterCount: header.Parameters.length,
        variableCount: header.Variables.length,
        dataSourceType: header.DataSource.Type,
        credentialsOmitted,
        hasSecurityAccess: header.HasSecurityAccess === true,
        writtenTo,
        ...(warning ? { warning } : {}),
        ...(writeToDir ? {} : { json: inlineJson, ti: inlineTi }),
      });
    }

    // format === "pro"
    if (includeDataSourcePassword && !writeToFile) {
      throw new TM1Error({
        code: TM1ErrorCode.VALIDATION_ERROR,
        message:
          "includeDataSourcePassword requires writeToFile — the credential must go to a file, not into the inline response.",
      });
    }
    if (includeDataSourcePassword && tm1Client.version !== 12) {
      throw new TM1Error({
        code: TM1ErrorCode.VALIDATION_ERROR,
        message:
          "includeDataSourcePassword is v12-only. On v11 the exported credential stops working when the TM1 service restarts. To clone a process with its password inside this instance use tm1_upsert_process(copyFrom=...); to deploy elsewhere, export without the password and pass dataSourcePassword to tm1_import_process.",
      });
    }
    const [code, parameters, layout, dataSource, ui, meta] = await Promise.all([
      tm1Client.processes.getCode(processName),
      tm1Client.processes.getParameters(processName),
      tm1Client.processes.getVariableLayout(processName),
      tm1Client.processes.getDataSource(processName, {
        includeSecrets: includeDataSourcePassword === true,
      }),
      tm1Client.processes.getUIData(processName),
      tm1Client.processes.getDeployMeta(processName),
    ]);

    if (!includeDataSourcePassword) delete dataSource.password;
    const credentialsIncluded = Boolean(
      includeDataSourcePassword && dataSource.password,
    );

    const build = (mask: (s: string) => string) =>
      serializeToPro({
        name: processName,
        prolog: mask(code.prolog),
        metadata: mask(code.metadata),
        data: mask(code.data),
        epilog: mask(code.epilog),
        parameters,
        variables: layout.variables,
        ...(layout.variablesUIData !== undefined
          ? { variablesUIData: layout.variablesUIData }
          : {}),
        ...(ui.uiData !== undefined ? { uiData: ui.uiData } : {}),
        hasSecurityAccess: meta.hasSecurityAccess,
        dataSource: maskInline
          ? {
              ...dataSource,
              ...(dataSource.dataSourceNameForServer !== undefined
                ? {
                    dataSourceNameForServer: mask(
                      dataSource.dataSourceNameForServer,
                    ),
                  }
                : {}),
              ...(dataSource.query !== undefined
                ? { query: mask(dataSource.query) }
                : {}),
            }
          : dataSource,
      });
    const proContent = build((s) => s);
    const inlineContent = maskInline
      ? build((s) => maskCode(maskSecretValues(s)))
      : proContent;

    let writtenTo: string | null = null;
    if (writeToFile) {
      const target = resolveLocalPath(writeToFile, "writeToFile");
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, proContent, "utf8");
      writtenTo = target;
    }

    return jsonResult({
      format,
      processName,
      byteLength: Buffer.byteLength(proContent, "utf8"),
      writtenTo,
      parameterCount: parameters.length,
      variableCount: layout.variables.length,
      dataSourceType: dataSource.type,
      credentialsIncluded,
      ...(includeDataSourcePassword ? {} : { content: inlineContent }),
    });
  },
});
