// Re-check the rules TM1 already stores. TM1 lets an element or cube a stored
// rule names be deleted and keeps the text (11.8.03500); only re-checking the
// stored text shows it.
import { z } from "zod";
import { mapSettledWithConcurrency } from "../../lib/concurrency.js";
import { READ_ONLY } from "../annotations.js";
import { defineTool } from "../define-tool.js";
import { checkRulesText } from "./rules-source.js";
import { jsonResult } from "../format.js";

// Cubes checked at once: each check is one CheckRules POST.
const CONCURRENCY = 4;

export const registerCheckAllCubeRules = defineTool({
  name: "tm1_check_all_cube_rules",
  description: [
    "Run tm1_check_cube_rule's checks on the stored rules of every cube; returns only the cubes with errors.",
    "Run it after deleting or renaming elements, dimensions or cubes: TM1 keeps rule text that names them, and those rules then compute nothing without an error.",
  ],
  annotations: READ_ONLY,
  input: {
    includeControl: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "Include TM1 control cubes whose names start with '}' (default: false)",
      ),
  },
  handler: async ({ includeControl }, tm1Client) => {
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
      // A check that could not run (auth, transport, denial) must surface,
      // not read as a clean cube.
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
    const payload = {
      cubesChecked: withRules.length,
      cubesWithErrors: cubes.length,
      cubes,
    };
    return jsonResult(payload);
  },
});
