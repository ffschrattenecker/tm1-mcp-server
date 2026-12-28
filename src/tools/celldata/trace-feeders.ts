import { z } from "zod";
import { withToolHint } from "../error-format.js";
import { READ_ONLY } from "../annotations.js";
import { defineTool, REQUEST_TIMEOUT_DESCRIPTION } from "../define-tool.js";
import { extraSignal } from "../context.js";
import { COORD_ELEMENTS_DESCRIPTION } from "./member-ref.js";
import { jsonResult } from "../format.js";

export const registerTraceFeeders = defineTool({
  name: "tm1_trace_feeders",
  description: [
    "Runtime feeder diagnostics on a cell: trace outgoing feeders from a leaf source cell (mode='trace', default),",
    "or check a consolidated/rule target cell for unfed underlying cells (mode='check').",
  ],
  keywords: [
    "source cell",
    "target cell",
    "unfed",
    "missing feeder",
    "feeder statement",
    "feeds",
    "skipcheck",
    "outgoing feeders",
  ],
  annotations: READ_ONLY,
  input: {
    cubeName: z.string().describe("Name of the TM1 cube"),
    elements: z.array(z.string()).describe(COORD_ELEMENTS_DESCRIPTION),
    mode: z
      .enum(["trace", "check"])
      .optional()
      .default("trace")
      .describe(
        "'trace' (default): list cells fed FROM a leaf source cell; 'check': list unfed cells underlying a consolidated/rule target cell.",
      ),
    timeoutMs: z
      .number()
      .int()
      .min(1000)
      .max(3600000)
      .optional()
      .describe(
        `${REQUEST_TIMEOUT_DESCRIPTION} Traces over deep consolidations can be slow.`,
      ),
  },
  handler: async (
    { cubeName, elements, mode, timeoutMs },
    tm1Client,
    extra,
  ) => {
    const reqOpts = {
      signal: extraSignal(extra),
      ...(timeoutMs ? { timeoutMs } : {}),
    };

    if (mode === "check") {
      const fedCells = await withToolHint(
        tm1Client.cells.checkFeeders(cubeName, elements, reqOpts),
        `CheckFeeders failed for cube '${cubeName}'. Verify dimension order/elements via tm1_rest_read Cubes('${cubeName}')/Dimensions?$select=Name.`,
      );
      return jsonResult({
        mode,
        count: fedCells.length,
        unfedCount: fedCells.filter((c) => !c.fed).length,
        fedCells,
        ...(fedCells.length === 0
          ? {
              hint: "No unfed cells detected under this target cell. To see which targets a leaf source cell feeds, use mode='trace'; to inspect how this cell's value is calculated, use tm1_trace_cell_calculation.",
            }
          : {}),
      });
    }

    const result = await withToolHint(
      tm1Client.cells.traceFeeders(cubeName, elements, reqOpts),
      `TraceFeeders failed for cube '${cubeName}'. Verify dimension order/elements via tm1_rest_read Cubes('${cubeName}')/Dimensions?$select=Name.`,
    );
    return jsonResult({
      mode,
      count: result.fedCells.length,
      ...result,
      ...(result.fedCells.length === 0
        ? {
            hint: "No outgoing feeders fired from this cell. If this is a consolidated/rule target cell and you want to check whether it is fed, use mode='check'.",
          }
        : {}),
    });
  },
});
