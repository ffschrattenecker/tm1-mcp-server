import { describe, it, expect, vi } from "vitest";
import type { TM1Client } from "../../src/tm1-client.js";
import type { CellValue, MdxResult } from "../../src/types.js";
import { registerCellSnapshot } from "../../src/tools/celldata/cell-snapshot.js";
import { captureParsedTool } from "../helpers/client-harness.js";

const MDX = "SELECT NON EMPTY {[Region].Members} ON 0 FROM [Sales]";

function cellset(values: Record<string, CellValue>, total?: number): MdxResult {
  const names = Object.keys(values);
  return {
    axes: [
      {
        tuples: names.map((name) => ({
          members: [{ name, hierarchyName: "Region" }],
        })),
      },
    ],
    cells: Object.values(values).map((value) => ({
      value,
      formattedValue: "",
    })),
    totalCellCount: total ?? names.length,
  };
}

function wire(...results: MdxResult[]) {
  const executeMdx = vi.fn(async () => results.shift()!);
  const client = { cells: { executeMdx } } as unknown as TM1Client;
  const call = captureParsedTool<{ content: Array<{ text: string }> }>(
    registerCellSnapshot,
    client,
  );
  return {
    call,
    executeMdx,
    run: async (args: Record<string, unknown>) =>
      JSON.parse((await call(args)).content[0].text),
  };
}

describe("tm1_cell_snapshot", () => {
  it("lists what changed since the save, largest change first", async () => {
    const w = wire(
      cellset({ A: 10, B: 5, C: 1, D: 3 }),
      cellset({ E: 2, A: 11, B: -20, D: 3 }),
    );
    const saved = await w.run({ op: "save", mdx: MDX, sandbox: " s1 " });
    expect(saved).toMatchObject({ cells: 4, nonEmpty: 4 });
    const res = await w.run({ op: "compare", snapshotId: saved.snapshotId });
    expect(res).toMatchObject({
      differences: 4,
      filled: 1,
      emptied: 1,
      changed: 2,
      truncated: false,
    });
    expect(res.cells[0]).toEqual({
      coordinates: ["Region:B"],
      before: 5,
      after: -20,
      change: -25,
    });
    // Same query, same sandbox, both times.
    expect(w.executeMdx.mock.calls[1]).toEqual(w.executeMdx.mock.calls[0]);
    expect((w.executeMdx.mock.calls[0] as unknown[])[4]).toBe("s1");
  });

  it("applies the tolerance to numbers, never to text", async () => {
    const w = wire(
      cellset({ A: 1, B: 1, T: "x" }),
      cellset({ A: 1.0000001, B: 1.5, T: "y" }),
    );
    const { snapshotId } = await w.run({ op: "save", mdx: MDX });
    const res = await w.run({ op: "compare", snapshotId, tolerance: 0.001 });
    expect(
      res.cells.map((c: { coordinates: string[] }) => c.coordinates[0]),
    ).toEqual(["Region:B", "Region:T"]);
  });

  it("can be compared again, and cuts the list at maxDifferences", async () => {
    const w = wire(
      cellset({ A: 1, B: 1 }),
      cellset({ A: 1, B: 1 }),
      cellset({ A: 2, B: 3 }),
    );
    const { snapshotId } = await w.run({ op: "save", mdx: MDX });
    expect((await w.run({ op: "compare", snapshotId })).differences).toBe(0);
    const res = await w.run({ op: "compare", snapshotId, maxDifferences: 1 });
    expect(res).toMatchObject({ differences: 2, truncated: true });
    expect(res.cells).toHaveLength(1);
  });

  it("refuses a partial slice on either side", async () => {
    const w = wire(
      cellset({ A: 1 }, 9),
      cellset({ A: 1 }),
      cellset({ A: 1 }, 9),
    );
    const save = { op: "save", mdx: MDX, maxCells: 5 };
    await expect(w.call(save)).rejects.toThrow(/9 cells.*Nothing was saved/);
    const { snapshotId } = await w.run(save);
    await expect(w.call({ op: "compare", snapshotId })).rejects.toThrow(
      /Nothing was compared/,
    );
  });

  it("drops the oldest snapshot when too many cells are kept", async () => {
    const big = () =>
      cellset(
        Object.fromEntries(
          Array.from({ length: 100_000 }, (_, i) => [`e${i}`, 1]),
        ),
      );
    const w = wire(big(), big(), big(), big(), big());
    const save = { op: "save", mdx: MDX, maxCells: 100_000 };
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) ids.push((await w.run(save)).snapshotId);
    await expect(
      w.call({ op: "compare", snapshotId: ids[0] }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(
      (await w.run({ op: "compare", snapshotId: ids[1] })).differences,
    ).toBe(0);
  });

  it("keeps snapshots apart by connection and checks its arguments", async () => {
    const a = wire(cellset({ A: 1 }));
    const { snapshotId } = await a.run({ op: "save", mdx: MDX });
    await expect(
      wire().call({ op: "compare", snapshotId }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(a.call({ op: "save" })).rejects.toThrow(/needs mdx/);
    await expect(a.call({ op: "compare" })).rejects.toThrow(/snapshotId/);
    await expect(
      a.call({ op: "compare", snapshotId, mdx: MDX }),
    ).rejects.toThrow(/reruns the saved query/);
  });
});
