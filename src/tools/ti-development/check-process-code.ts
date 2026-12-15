import { z } from "zod";
import type { ProcessParameter, ProcessVariable } from "../../types.js";
import { TM1Error, TM1ErrorCode } from "../../types.js";
import { checkProcessRefs, type ProcessCode } from "../../lib/process-refs.js";
import {
  DataSourceInputSchema,
  ProcessParameterSchema,
  ProcessVariablesInputSchema,
} from "../../schemas/processes.js";
import { lintCode } from "./preflight.js";
import { READ_ONLY } from "../annotations.js";
import { defineTool } from "../define-tool.js";
import { jsonResult } from "../format.js";

export const registerCheckProcessCode = defineTool({
  name: "tm1_check_process_code",
  description: [
    "Compile-check and static-lint TI code without saving (pre-flight before tm1_upsert_process).",
    "Set checkRefs=true to also verify cube, dimension, and element literals against live server metadata.",
  ],
  keywords: [
    "compile process",
    "syntax check",
    "lint ti",
    "preflight",
    "validate refs",
    "missing element",
  ],
  annotations: READ_ONLY,
  input: {
    processName: z
      .string()
      .optional()
      .describe(
        "Process name used in synthetic compile check (or installed process to validate when checkRefs=true and tabs are omitted).",
      ),
    prolog: z.string().optional(),
    metadata: z.string().optional(),
    data: z.string().optional(),
    epilog: z.string().optional(),
    parameters: z
      .array(ProcessParameterSchema)
      .optional()
      .describe(
        "TI parameters (Name, Type, defaultValue, optional Prompt). When omitted and baseProcess is set, inherited from baseProcess.",
      ),
    variables: ProcessVariablesInputSchema.optional().describe(
      "TI variables (column mapping for ASCII/ODBC). When omitted and baseProcess is set, inherited from baseProcess.",
    ),
    dataSource: DataSourceInputSchema.optional().describe(
      "DataSource config — defaults to { type: 'None' } when omitted",
    ),
    baseProcess: z
      .string()
      .optional()
      .describe(
        "Existing process name to inherit parameters and variables from. Prevents 'undefined parameter' compile errors when validating code that references params defined on the saved process. Explicit parameters/variables override the inherited values.",
      ),
    checkRefs: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "Also verify cube, dimension, and element literals against live TM1 metadata.",
      ),
    includeControl: z
      .boolean()
      .optional()
      .default(true)
      .describe(
        "checkRefs: include '}'-prefixed control objects as valid targets (default true).",
      ),
  },
  handler: async (
    {
      processName,
      prolog,
      metadata,
      data,
      epilog,
      parameters,
      variables,
      dataSource,
      baseProcess,
      checkRefs = false,
      includeControl = true,
    },
    tm1Client,
  ) => {
    const anyTabProvided =
      prolog !== undefined ||
      metadata !== undefined ||
      data !== undefined ||
      epilog !== undefined;

    if (checkRefs && !anyTabProvided) {
      if (!processName) {
        throw new TM1Error({
          code: TM1ErrorCode.VALIDATION_ERROR,
          message: "Provide processName or at least one code tab.",
        });
      }
      const code = await tm1Client.processes.getCode(processName);
      const refs = await checkProcessRefs(tm1Client, code, { includeControl });
      return jsonResult({ processName, ...refs });
    }
    let resolvedParams: ProcessParameter[] | undefined = parameters;
    let resolvedVars: ProcessVariable[] | undefined = variables;
    if (baseProcess) {
      if (!resolvedParams)
        resolvedParams = await tm1Client.processes.getParameters(baseProcess);
      if (!resolvedVars)
        resolvedVars = await tm1Client.processes.getVariables(baseProcess);
    }
    const result = await tm1Client.processes.check({
      ...(processName !== undefined ? { name: processName } : {}),
      ...(prolog !== undefined ? { prolog } : {}),
      ...(metadata !== undefined ? { metadata } : {}),
      ...(data !== undefined ? { data } : {}),
      ...(epilog !== undefined ? { epilog } : {}),
      ...(resolvedParams !== undefined ? { parameters: resolvedParams } : {}),
      ...(resolvedVars !== undefined ? { variables: resolvedVars } : {}),
      ...(dataSource !== undefined ? { dataSource: dataSource } : {}),
    });
    // Syntax errors are the expected output of a validator, so the failure
    // payload carries its own code/message/hint — otherwise the isError
    // normalizer stamps a generic TM1_ERROR envelope over it.
    // Omitted tabs compile as empty, so a clean result on a fragment says
    // nothing about the tabs that were left out — report what was covered.
    const provided = { prolog, metadata, data, epilog };
    const tabsChecked = (
      Object.keys(provided) as Array<keyof typeof provided>
    ).filter((t) => provided[t] !== undefined);
    const name = processName ?? "_compile_check";
    const partial = tabsChecked.length < 4;
    let refs: Awaited<ReturnType<typeof checkProcessRefs>> | undefined;
    if (checkRefs) {
      const code: ProcessCode = {
        prolog: prolog ?? "",
        metadata: metadata ?? "",
        data: data ?? "",
        epilog: epilog ?? "",
      };
      refs = await checkProcessRefs(tm1Client, code, { includeControl });
    }
    const payload = {
      ok: result.success,
      processName: name,
      errorCount: result.errors.length,
      errors: result.errors,
      tabsChecked,
      partial,
      lint: lintCode(name, provided, partial),
      ...(refs !== undefined ? { refs } : {}),
      ...(result.success
        ? {}
        : {
            code: TM1ErrorCode.VALIDATION_ERROR,
            message: `TI syntax check failed: ${result.errors.length} error(s)`,
            hint: "Nothing was saved. Fix the lines listed in errors[] (procedure + lineNumber) and re-run tm1_check_process_code before tm1_upsert_process.",
          }),
    };
    return {
      ...jsonResult(payload),
      isError: !result.success || undefined,
    };
  },
});
