import { z } from "zod";
import { TM1Error, TM1ErrorCode } from "../../types.js";
import { checkProcessRefs, type ProcessCode } from "../../lib/process-refs.js";
import { READ_ONLY } from "../annotations.js";
import { defineTool } from "../define-tool.js";
import { jsonResult } from "../format.js";
import { loadProSource, PRO_SOURCE_SCHEMA } from "./pro-source.js";

export const registerValidateProcessRefs = defineTool({
  name: "tm1_validate_process_refs",
  description: [
    "Verify cube, dimension, and element literals in a live or .pro TI process against server metadata.",
    "Catches issues TM1 compiles silently: missing elements ('element'), wrong cell argument counts ('elementCount'), and AttrPut on uncommitted inserts ('uncommittedElement'). Dynamic/variable args are reported as partial=true.",
  ],
  keywords: [
    "missing element",
    "validate refs",
    "cube refs",
    "dimension refs",
    "elementCount",
  ],
  annotations: READ_ONLY,
  input: {
    processName: z
      .string()
      .optional()
      .describe("Validate an installed process by name"),
    ...PRO_SOURCE_SCHEMA,
    includeControl: z
      .boolean()
      .optional()
      .default(true)
      .describe(
        "Include control objects ('}'-prefixed) as valid targets. Default true.",
      ),
  },
  handler: async (
    { processName, filePath, content, includeControl },
    tm1Client,
  ) => {
    if (!processName && !filePath && !content) {
      throw new TM1Error({
        code: TM1ErrorCode.VALIDATION_ERROR,
        message: "Provide processName, filePath, or content",
      });
    }

    let code: ProcessCode;
    let resolvedName = processName ?? "";
    if (processName) {
      code = await tm1Client.processes.getCode(processName);
    } else {
      const parsed = await loadProSource({ filePath, content });
      code = {
        prolog: parsed.prolog,
        metadata: parsed.metadata,
        data: parsed.data,
        epilog: parsed.epilog,
      };
      resolvedName = parsed.name ?? "(from-file)";
    }

    const report = await checkProcessRefs(tm1Client, code, { includeControl });

    return jsonResult({ processName: resolvedName, ...report });
  },
});
