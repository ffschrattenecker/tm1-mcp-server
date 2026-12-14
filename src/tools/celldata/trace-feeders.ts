import { z } from "zod";
import { withToolHint } from "../error-format.js";
import { READ_ONLY } from "../annotations.js";
import { defineTool } from "../define-tool.js";
import { extraSignal } from "../context.js";
import { COORD_ELEMENTS_DESCRIPTION } from "./member-ref.js";
import { jsonResult } from "../format.js";

export const registerTraceFeeders = defineTool({
  name: "tm1_trace_feeders",
  description: [
    "Runtime source-cell feeder trace: list cells fed FROM a leaf cell and the feeder statements that fire.",
    "Trace the source cell to verify whether its feeder reaches an empty target under SKIPCHECK.",
  ],
  keywords: [
    "source cell",
    "feeder statement",
    "feeds",
    "skipcheck",
    "outgoing feeders",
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
        "Override the default request timeout (ms, 1000–3600000). Traces over deep consolidations can be slow.",
      ),
  },
  handler: async ({ cubeName, elements, timeoutMs }, tm1Client, extra) => {
    const result = await withToolHint(
      tm1Client.cells.traceFeeders(cubeName, elements, {
        signal: extraSignal(extra),
        ...(timeoutMs ? { timeoutMs } : {}),
      }),
      `TraceFeeders failed for cube '${cubeName}'. Verify dimension order/elements via tm1_rest_read Cubes('${cubeName}')/Dimensions?$select=Name.`,
    );
    return jsonResult({
      count: result.fedCells.length,
      ...result,
      ...(result.fedCells.length === 0
        ? {
            hint: "No outgoing feeders fired from this cell. If this is a consolidated/rule target cell and you want to check whether it is fed, use tm1_check_feeders.",
          }
        : {}),
    });
  },
});
