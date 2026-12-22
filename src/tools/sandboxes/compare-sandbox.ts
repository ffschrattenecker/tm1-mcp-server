import { z } from "zod";
import type { SandboxDifference } from "../../types.js";
import { READ_ONLY } from "../annotations.js";
import { defineTool } from "../define-tool.js";
import { extraSignal } from "../context.js";
import { TM1Error, TM1ErrorCode } from "../../types.js";
import { cleanSandboxName, sandboxingOff } from "../../lib/sandbox-policy.js";
import { cellsByCoordinate, diffCells } from "../../lib/cell-diff.js";

export const registerCompareSandbox = defineTool({
  name: "tm1_compare_sandbox",
  description: [
    "Answer 'what has this sandbox changed?': run the same MDX on base data and in the sandbox and list the cells that differ (base, sandbox, change).",
    "Cells are matched by coordinate, so NON EMPTY queries compare correctly. Refuses a slice larger than maxCells instead of comparing part of it.",
    "Use before tm1_publish_sandbox, or to review what a sandbox-mode session wrote.",
  ],
  annotations: READ_ONLY,
  unavailable: sandboxingOff,
  input: {
    sandboxName: z.string().describe("Sandbox to compare with base data"),
    mdx: z
      .string()
      .describe(
        "MDX selecting the region to compare, e.g. the cube slice that was written",
      ),
    maxCells: z
      .number()
      .int()
      .min(1)
      .max(100000)
      .optional()
      .default(10000)
      .describe("Largest slice compared, per side (default 10000)"),
    maxDifferences: z
      .number()
      .int()
      .min(1)
      .max(5000)
      .optional()
      .default(200)
      .describe("Differences returned at most (default 200)"),
  },
  handler: async (
    { sandboxName, mdx, maxCells, maxDifferences },
    tm1Client,
    extra,
  ) => {
    const sandbox = cleanSandboxName(sandboxName);
    if (sandbox === undefined) {
      throw new TM1Error({
        code: TM1ErrorCode.VALIDATION_ERROR,
        message: "Name the sandbox to compare.",
      });
    }
    const opts = { signal: extraSignal(extra) };
    const base = await tm1Client.cells.executeMdx(mdx, maxCells, 0, opts);
    const inSandbox = await tm1Client.cells.executeMdx(
      mdx,
      maxCells,
      0,
      opts,
      sandbox,
    );
    const largest = Math.max(base.totalCellCount, inSandbox.totalCellCount);
    if (largest > maxCells) {
      throw new TM1Error({
        code: TM1ErrorCode.VALIDATION_ERROR,
        message: `The MDX selects ${largest} cells; maxCells is ${maxCells}. Nothing was compared.`,
        hint: "Narrow the MDX to the region that was written (NON EMPTY helps), or raise maxCells.",
      });
    }
    const baseCells = cellsByCoordinate(base);
    const sandboxCells = cellsByCoordinate(inSandbox);
    const diffs = diffCells(baseCells, sandboxCells).map(
      ({ before, after, ...rest }): SandboxDifference => ({
        ...rest,
        base: before,
        sandbox: after,
      }),
    );
    const payload = {
      sandbox,
      cellsCompared: new Set([...baseCells.keys(), ...sandboxCells.keys()])
        .size,
      differences: diffs.length,
      truncated: diffs.length > maxDifferences,
      cells: diffs.slice(0, maxDifferences),
    };
    return {
      content: [{ type: "text" as const, text: JSON.stringify(payload) }],
    };
  },
});
