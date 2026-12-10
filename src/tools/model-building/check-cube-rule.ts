import { z } from "zod";
import { READ_ONLY } from "../annotations.js";
import { defineTool } from "../define-tool.js";
import {
  RULES_SOURCE_SCHEMA,
  checkRulesText,
  resolveRulesText,
} from "./rules-source.js";
import { jsonResult } from "../format.js";

export const registerCheckCubeRule = defineTool({
  name: "tm1_check_cube_rule",
  description: [
    "Syntax-check unsaved candidate rules, an edits patch, or a local file for one cube via tm1.CheckRules without saving.",
    "Returns ok:true or ok:false with line-numbered errors (normal result, not a tool error).",
  ],
  keywords: ["syntax check", "preflight", "validate rule", "candidate rules"],
  annotations: READ_ONLY,
  input: {
    cubeName: z.string().describe("Cube name (case-sensitive)"),
    ...RULES_SOURCE_SCHEMA,
  },
  handler: async ({ cubeName, rules, edits, filePath }, tm1Client) => {
    const { text } = await resolveRulesText(tm1Client, cubeName, {
      rules,
      edits,
      filePath,
    });
    const errors = await checkRulesText(tm1Client, cubeName, text);
    const ok = errors.length === 0;
    const payload = {
      ok,
      cube: cubeName,
      lineCount: text.split("\n").length,
      errorCount: errors.length,
      errors: errors.map((e) => ({
        lineNumber: e.lineNumber,
        message: e.message,
      })),
    };
    // A rule with syntax errors is the answer to the question, not a failed
    // call: flagging it isError would drop structuredContent for the payload.
    return jsonResult(payload);
  },
});
