import { z } from "zod";
import { mapSettledWithConcurrency } from "../../lib/concurrency.js";
import { TM1Error, TM1ErrorCode } from "../../types.js";
import { READ_ONLY } from "../annotations.js";
import { defineTool } from "../define-tool.js";
import {
  RULES_SOURCE_SCHEMA,
  checkRulesText,
  resolveRulesText,
} from "./rules-source.js";
import { jsonResult } from "../format.js";

const CONCURRENCY = 4;

export const registerCheckCubeRule = defineTool({
  name: "tm1_check_cube_rule",
  description: [
    "Syntax-check unsaved candidate rules, an edits patch, or a local file for one cube via tm1.CheckRules without saving,",
    "or re-check the already-stored rules of every cube when cubeName is omitted (returning only cubes with errors).",
  ],
  keywords: [
    "syntax check",
    "preflight",
    "validate rule",
    "candidate rules",
    "stored rules",
    "broken rules",
  ],
  annotations: READ_ONLY,
  input: {
    cubeName: z
      .string()
      .optional()
      .describe(
        "Cube name (case-sensitive). Omit to check all stored cube rules across the model.",
      ),
    ...RULES_SOURCE_SCHEMA,
    includeControl: z
      .boolean()
      .optional()
      .default(false)
      .describe("Bulk mode: include TM1 control cubes starting with '}'."),
  },
  handler: async (
    { cubeName, rules, edits, filePath, includeControl },
    tm1Client,
  ) => {
    if (cubeName !== undefined) {
      const { text } = await resolveRulesText(tm1Client, cubeName, {
        rules,
        edits,
        filePath,
      });
      const errors = await checkRulesText(tm1Client, cubeName, text);
      return jsonResult({
        ok: errors.length === 0,
        cube: cubeName,
        lineCount: text.split("\n").length,
        errorCount: errors.length,
        errors: errors.map((e) => ({
          lineNumber: e.lineNumber,
          message: e.message,
        })),
      });
    }

    if (rules !== undefined || edits !== undefined || filePath !== undefined) {
      throw new TM1Error({
        code: TM1ErrorCode.VALIDATION_ERROR,
        message:
          "cubeName is required when checking candidate rules, edits, or filePath.",
      });
    }

    const all = await tm1Client.cubes.getAllRules({ includeControl });
    const withRules = all
      .filter((c) => c.rulesText.trim().length > 0)
      .sort((a, b) => a.cubeName.localeCompare(b.cubeName));
    const settled = await mapSettledWithConcurrency(
      withRules,
      CONCURRENCY,
      (c) => checkRulesText(tm1Client, c.cubeName, c.rulesText),
    );
    const cubes = withRules.flatMap((c, i) => {
      const r = settled[i]!;
      if (r.status === "rejected") throw r.reason;
      if (r.value.length === 0) return [];
      return [
        {
          cube: c.cubeName,
          errorCount: r.value.length,
          errors: r.value.map((e) => ({
            lineNumber: e.lineNumber,
            message: e.message,
          })),
        },
      ];
    });
    return jsonResult({
      cubesChecked: withRules.length,
      cubesWithErrors: cubes.length,
      cubes,
    });
  },
});
