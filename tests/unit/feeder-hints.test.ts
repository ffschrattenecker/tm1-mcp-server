import { describe, it, expect } from "vitest";
import { registerTraceFeeders } from "../../src/tools/celldata/trace-feeders.js";
import { captureParsedTool } from "../helpers/client-harness.js";

interface Result {
  count: number;
  unfedCount?: number;
  hint?: string;
}

/** Runs tm1_trace_feeders against a stubbed `cells` service. */
async function run(
  cells: Record<string, unknown>,
  args: Record<string, unknown>,
): Promise<Result> {
  const call = captureParsedTool<{ content: Array<{ text: string }> }>(
    registerTraceFeeders,
    { cells } as never,
  );
  const res = await call({
    cubeName: "Sales",
    elements: ["2026", "Actual"],
    ...args,
  });
  return JSON.parse(res.content[0].text) as Result;
}

describe("feeder tool self-correcting hints", () => {
  it("mode=check hints at mode='trace' when no cell is unfed, and omits it otherwise", async () => {
    const empty = await run(
      { checkFeeders: async () => [] },
      { mode: "check" },
    );
    expect(empty).toMatchObject({ count: 0, unfedCount: 0 });
    expect(empty.hint).toContain("mode='trace'");
    expect(empty.hint).toContain("tm1_trace_cell_calculation");

    const unfed = await run(
      {
        checkFeeders: async () => [
          { elements: ["2026", "Actual"], fed: false },
        ],
      },
      { mode: "check" },
    );
    expect(unfed).toMatchObject({ count: 1, unfedCount: 1 });
    expect(unfed.hint).toBeUndefined();
  });

  it("mode=trace hints at mode='check' when no outgoing feeder fires, and omits it otherwise", async () => {
    const empty = await run(
      { traceFeeders: async () => ({ statements: [], fedCells: [] }) },
      {},
    );
    expect(empty.count).toBe(0);
    expect(empty.hint).toContain("mode='check'");

    const fed = await run(
      {
        traceFeeders: async () => ({
          statements: ["['A'] => ['B'];"],
          fedCells: [{ elements: ["2026", "B"], fed: true }],
        }),
      },
      { elements: ["2026", "A"] },
    );
    expect(fed.count).toBe(1);
    expect(fed.hint).toBeUndefined();
  });
});
