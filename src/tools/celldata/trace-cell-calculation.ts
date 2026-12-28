import { z } from "zod";
import { withToolHint } from "../error-format.js";
import { READ_ONLY } from "../annotations.js";
import { defineTool, REQUEST_TIMEOUT_DESCRIPTION } from "../define-tool.js";
import { extraSignal } from "../context.js";
import { COORD_ELEMENTS_DESCRIPTION } from "./member-ref.js";
import type { CalculationTraceNode } from "../../types.js";
import { jsonResult } from "../format.js";

export const registerTraceCellCalculation = defineTool({
  name: "tm1_trace_cell_calculation",
  description: [
    "Trace how a cell value is calculated: recursive component tree (Consolidation/Rule/Simple), status, value, and matching rule statements.",
    "Answers 'why does this cell have value X or Null?'. Re-run on any truncated=true branch tuple to drill deeper.",
  ],
  keywords: [
    "why is cell empty",
    "rule trace",
    "calculation tree",
    "consolidation trace",
  ],
  annotations: READ_ONLY,
  input: {
    cubeName: z.string().describe("Name of the TM1 cube"),
    elements: z.array(z.string()).describe(COORD_ELEMENTS_DESCRIPTION),
    maxDepth: z
      .number()
      .int()
      .min(1)
      .max(10)
      .optional()
      .describe(
        "Maximum component-tree depth to return (default 3). Deep consolidations explode quickly.",
      ),
    maxComponents: z
      .number()
      .int()
      .min(1)
      .max(200)
      .optional()
      .describe(
        "Maximum components per node (default 20). Excess children are dropped and the node marked truncated.",
      ),
    dedupeStatements: z
      .boolean()
      .optional()
      .describe(
        "List each rule statement once in statementTable and reference it by index (default true).",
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
    {
      cubeName,
      elements,
      maxDepth,
      maxComponents,
      dedupeStatements,
      timeoutMs,
    },
    tm1Client,
    extra,
  ) => {
    const tree = await withToolHint(
      tm1Client.cells.traceCellCalculation(
        cubeName,
        elements,
        maxDepth,
        maxComponents,
        {
          signal: extraSignal(extra),
          ...(timeoutMs ? { timeoutMs } : {}),
        },
      ),
      `TraceCellCalculation failed for cube '${cubeName}'. Verify dimension order/elements via tm1_rest_read Cubes('${cubeName}')/Dimensions?$select=Name.`,
    );
    const out = dedupeStatements === false ? tree : withStatementTable(tree);
    return jsonResult(out);
  },
});

type DedupedNode = Omit<CalculationTraceNode, "statements" | "components"> & {
  statementRefs?: number[];
  components?: DedupedNode[];
};

// Move every node's statements into one table on the root and leave indexes
// behind. TM1 repeats the full rule text on each node it evaluated, so a trace
// over one quarter of a rule-heavy cube was mostly the same statement.
function withStatementTable(
  root: CalculationTraceNode,
): DedupedNode & { statementTable?: string[] } {
  const table: string[] = [];
  const index = new Map<string, number>();
  const walk = (node: CalculationTraceNode): DedupedNode => {
    const { statements, components, ...rest } = node;
    const out: DedupedNode = { ...rest };
    if (statements && statements.length > 0) {
      out.statementRefs = statements.map((st) => {
        let i = index.get(st);
        if (i === undefined) {
          i = table.length;
          table.push(st);
          index.set(st, i);
        }
        return i;
      });
    }
    if (components) out.components = components.map(walk);
    return out;
  };
  const deduped = walk(root);
  return table.length > 0 ? { ...deduped, statementTable: table } : deduped;
}
