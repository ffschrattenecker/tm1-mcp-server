import { describe, it, expect } from "vitest";
import { registerTraceFeeders } from "../../src/tools/celldata/trace-feeders.js";
import { captureParsedTool } from "../helpers/client-harness.js";

interface ToolTextResult {
  content: Array<{ text: string }>;
}

function parseJson<T>(res: ToolTextResult): T {
  const first = res.content[0];
  if (!first) throw new Error("Expected non-empty content");
  return JSON.parse(first.text) as T;
}

describe("feeder tool self-correcting hints", () => {
  it("tm1_trace_feeders mode=check adds a hint when no unfed cells are found and omits it otherwise", async () => {
    const emptyClient = {
      cells: { checkFeeders: async () => [] },
    };
    const callEmpty = captureParsedTool<ToolTextResult>(
      registerTraceFeeders,
      emptyClient as never,
    );
    const emptyRes = parseJson<{
      count: number;
      unfedCount: number;
      hint?: string;
    }>(
      await callEmpty({
        cubeName: "Sales",
        elements: ["2026", "Actual"],
        mode: "check",
      }),
    );
    expect(emptyRes.count).toBe(0);
    expect(emptyRes.unfedCount).toBe(0);
    expect(emptyRes.hint).toContain("mode='trace'");
    expect(emptyRes.hint).toContain("tm1_trace_cell_calculation");

    const unfedClient = {
      cells: {
        checkFeeders: async () => [
          { elements: ["2026", "Actual"], fed: false },
        ],
      },
    };
    const callUnfed = captureParsedTool<ToolTextResult>(
      registerTraceFeeders,
      unfedClient as never,
    );
    const unfedRes = parseJson<{
      count: number;
      unfedCount: number;
      hint?: string;
    }>(
      await callUnfed({
        cubeName: "Sales",
        elements: ["2026", "Actual"],
        mode: "check",
      }),
    );
    expect(unfedRes.count).toBe(1);
    expect(unfedRes.unfedCount).toBe(1);
    expect(unfedRes.hint).toBeUndefined();
  });

  it("tm1_trace_feeders adds a hint when no outgoing feeders fire and omits it otherwise", async () => {
    const emptyClient = {
      cells: {
        traceFeeders: async () => ({ statements: [], fedCells: [] }),
      },
    };
    const callEmpty = captureParsedTool<ToolTextResult>(
      registerTraceFeeders,
      emptyClient as never,
    );
    const emptyRes = parseJson<{ count: number; hint?: string }>(
      await callEmpty({ cubeName: "Sales", elements: ["2026", "Actual"] }),
    );
    expect(emptyRes.count).toBe(0);
    expect(emptyRes.hint).toContain("mode='check'");

    const fedClient = {
      cells: {
        traceFeeders: async () => ({
          statements: ["['A'] => ['B'];"],
          fedCells: [{ elements: ["2026", "B"], fed: true }],
        }),
      },
    };
    const callFed = captureParsedTool<ToolTextResult>(
      registerTraceFeeders,
      fedClient as never,
    );
    const fedRes = parseJson<{ count: number; hint?: string }>(
      await callFed({ cubeName: "Sales", elements: ["2026", "A"] }),
    );
    expect(fedRes.count).toBe(1);
    expect(fedRes.hint).toBeUndefined();
  });
});
