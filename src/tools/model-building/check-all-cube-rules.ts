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
    "Syntax-check the already-stored rules of every cube on the server; returns only cubes with errors.",
    "Run after deleting or renaming elements, dimensions, or cubes to catch silently broken rules.",
  ],
  keywords: ["stored rules", "broken rules", "bulk syntax check", "regression"],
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
