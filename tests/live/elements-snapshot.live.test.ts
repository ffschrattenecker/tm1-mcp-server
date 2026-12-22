// Live checks for tm1_get_elements and tm1_cell_snapshot on their own
// SANDBOX-prefixed objects, removed in afterAll.
//
// Opt-in: requires TM1_BASE_URL + TM1_USER (see harness.ts). Skips otherwise.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import {
  createCube,
  createDimension,
  dropIfExists,
  getHarness,
  LIVE_ENABLED,
  SANDBOX,
  seg,
  type LiveHarness,
} from "./harness.js";

const DIM = `${SANDBOX}_ELS DIM`;
const DIM2 = `${SANDBOX}_ELS_DIM2`;
const CUBE = `${SANDBOX}_ELS_CUBE`;

describe.skipIf(!LIVE_ENABLED)("live: elements and cell snapshots", () => {
  let h: LiveHarness;

  const cleanup = async () => {
    await dropIfExists(h, seg("Cubes", CUBE));
    for (const d of [DIM, DIM2]) await dropIfExists(h, seg("Dimensions", d));
  };
  const elements = async (args: Record<string, unknown>) =>
    (await h.ok("tm1_get_elements", { dimensionName: DIM, ...args })).json;
  const nameList = (r: { items: Array<{ name: string }> }) =>
    r.items.map((e) => e.name);

  beforeAll(async () => {
    h = await getHarness();
    await cleanup();
    await createDimension(h, DIM, [
      { name: "Total", children: ["Z Leaf", { name: "B's", weight: -1 }] },
      "Z Leaf",
      "B's",
    ]);
    await createDimension(h, DIM2, ["M"]);
    await createCube(h, CUBE, [DIM, DIM2]);
  });

  afterAll(async () => {
    await cleanup();
  });

  it("reads named elements whatever their case and spaces", async () => {
    const r = await elements({ names: ["zleaf", "b's", "Nope", "TOTAL"] });
    expect(nameList(r)).toEqual(["Z Leaf", "B's", "Total"]);
    expect(r.notFound).toEqual(["Nope"]);
    expect(r.items[2]).toMatchObject({
      type: "Consolidated",
      level: 1,
      parents: [],
      children: ["Z Leaf", "B's"],
      weights: { "B's": -1 },
    });
    expect(r.items[0].parents).toEqual(["Total"]);
  });

  it("filters by type, level and parent, and marks cut child lists", async () => {
    expect(nameList(await elements({ type: "Consolidated" }))).toEqual([
      "Total",
    ]);
    expect((await elements({ level: 0 })).total).toBe(2);
    const kids = await elements({ parent: "total", limit: 1, offset: 1 });
    expect(nameList(kids)).toEqual(["B's"]);
    expect(kids.total).toBe(2);
    expect(
      (await elements({ names: ["Total"], maxChildren: 1 })).items[0],
    ).toMatchObject({ children: ["Z Leaf"], moreChildren: true });
  });

  it("errors on a parent that does not exist", async () => {
    const r = await h.call("tm1_get_elements", {
      dimensionName: DIM,
      parent: "Nope",
    });
    expect(r.isError).toBe(true);
    expect(r.json.code).toBe("NOT_FOUND");
  });

  it("shows what a write changed", async () => {
    const write = (element: string, value: number) =>
      h.ok("tm1_write_cells", {
        cubeName: CUBE,
        dimensions: [DIM, DIM2],
        cells: [{ elements: [element, "M"], value }],
      });
    await write("Z Leaf", 10);
    const { json: saved } = await h.ok("tm1_cell_snapshot", {
      op: "save",
      mdx: `SELECT NON EMPTY {TM1SUBSETALL([${DIM}])} ON 0 FROM [${CUBE}] WHERE ([${DIM2}].[M])`,
    });
    expect(saved.nonEmpty).toBe(2);
    await write("B's", 4);
    const { json } = await h.ok("tm1_cell_snapshot", {
      op: "compare",
      snapshotId: saved.snapshotId,
    });
    expect(json).toMatchObject({ differences: 2, filled: 1, changed: 1 });
    const total = json.cells.find((c: { coordinates: string[] }) =>
      c.coordinates.includes(`${DIM}:Total`),
    );
    expect(total).toMatchObject({ before: 10, after: 6, change: -4 });
  });
});
