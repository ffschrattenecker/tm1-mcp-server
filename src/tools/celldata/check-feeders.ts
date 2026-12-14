import { z } from "zod";
import { withToolHint } from "../error-format.js";
import { READ_ONLY } from "../annotations.js";
import { defineTool } from "../define-tool.js";
import { extraSignal } from "../context.js";
import { COORD_ELEMENTS_DESCRIPTION } from "./member-ref.js";
import { jsonResult } from "../format.js";

export const registerCheckFeeders = defineTool({
  name: "tm1_check_feeders",
  description: [
    "Runtime target-cell feeder check: list unfed cells (fed=false) underlying a consolidated or rule cell.",
    "Use when a rule/consolidated cell is unexpectedly empty under SKIPCHECK; an empty result means no missing feeders were detected.",
  ],
  keywords: [
    "unfed",
    "missing feeder",
    "empty cell",
    "skipcheck",
    "target cell",
  ],
  annotations: READ_ONLY,
  input: {
    cubeName: z.string().describe("Name of the TM1 cube"),
    elements: z.array(z.string()).describe(COORD_ELEMENTS_DESCRIPTION),
    timeoutMs: z
      .number()
      .int()
      .min(1000)
      .max(3600000)
      .optional()
      .describe(
        "Override the default request timeout (ms, 1000–3600000). Checks over deep consolidations can be slow.",
      ),
  },
  handler: async ({ cubeName, elements, timeoutMs }, tm1Client, extra) => {
    const fedCells = await withToolHint(
      tm1Client.cells.checkFeeders(cubeName, elements, {
        signal: extraSignal(extra),
        ...(timeoutMs ? { timeoutMs } : {}),
      }),
      `CheckFeeders failed for cube '${cubeName}'. Verify dimension order/elements via tm1_rest_read Cubes('${cubeName}')/Dimensions?$select=Name.`,
    );
    return jsonResult({
      count: fedCells.length,
      unfedCount: fedCells.filter((c) => !c.fed).length,
      fedCells,
      ...(fedCells.length === 0
        ? {
            hint: "No unfed cells detected under this target cell. To see which targets a leaf source cell feeds, use tm1_trace_feeders; to inspect how this cell's value is calculated, use tm1_trace_cell_calculation.",
          }
        : {}),
    });
  },
});
