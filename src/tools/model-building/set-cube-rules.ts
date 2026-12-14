import { z } from "zod";
import { invalidateCallgraphCache } from "../../lib/callgraph/tm1-adapter.js";
import { TM1Error, TM1ErrorCode } from "../../types.js";
import { withToolHint } from "../error-format.js";
import { actionResponse } from "../format.js";
import { IDEMPOTENT_DESTRUCTIVE } from "../annotations.js";
import { defineTool } from "../define-tool.js";
import {
  RULES_SOURCE_SCHEMA,
  checkRulesText,
  resolveRulesText,
} from "./rules-source.js";

export const registerSetCubeRules = defineTool({
  name: "tm1_set_cube_rules",
  description: [
    "Create or replace the rules for a TM1 cube.",
    "SKIPCHECK belongs at the top, before all feeder definitions: feeders take effect only under SKIPCHECK.",
    "Pass exactly one source: rules (the full text — replaces everything), edits (find/replace patch against the current text; each find must match exactly once, else nothing is written), or filePath (full text from a host file).",
    "By default, TM1's native tm1.CheckRules runs before writing and aborts with VALIDATION_ERROR on syntax errors (TM1 silently stores broken rules without an error); pass preflight:false to skip it. The callgraph cache is dropped automatically.",
  ],
  annotations: IDEMPOTENT_DESTRUCTIVE,
  input: {
    cubeName: z.string().describe("Cube name (case-sensitive)"),
    ...RULES_SOURCE_SCHEMA,
    preflight: z
      .boolean()
      .optional()
      .default(true)
      .describe(
        "Before writing, run TM1's native tm1.CheckRules on the full text as it will be installed and abort on any error. Default true.",
      ),
  },
  handler: async (
    { cubeName, rules, edits, filePath, preflight },
    tm1Client,
  ) => {
    const { text, mode } = await resolveRulesText(tm1Client, cubeName, {
      rules,
      edits,
      filePath,
    });
    if (preflight) {
      const errors = await checkRulesText(tm1Client, cubeName, text);
      if (errors.length > 0) {
        throw new TM1Error({
          code: TM1ErrorCode.VALIDATION_ERROR,
          message: `Rules for '${cubeName}' have ${errors.length} error(s): ${errors
            .slice(0, 5)
            .map(
              (e) =>
                `line ${e.lineNumber ?? "?"}: ${e.message.trim().replace(/\.$/, "")}`,
            )
            .join("; ")}. Nothing was written.`,
          hint: "Fix the reported lines and retry (line numbers are in the full resulting text, after edits are applied), or pass preflight:false to write anyway.",
          details: JSON.stringify({ stage: "preflight", errors }),
        });
      }
    }
    await withToolHint(
      tm1Client.cubes.updateRules(cubeName, text),
      `Inspect details for the offending line.`,
    );
    const lineCount = text.split("\n").length;
    // Rule changes shift call edges (DB(), feeders) — drop callgraph TTL early.
    const { cleared: callgraphEntriesCleared } = invalidateCallgraphCache(
      tm1Client.connectionId,
    );
    return actionResponse({
      success: true,
      cubeName,
      mode,
      lineCount,
      ...(edits !== undefined ? { editsApplied: edits.length } : {}),
      callgraphEntriesCleared,
    });
  },
});
