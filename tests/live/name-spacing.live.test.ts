// Live integration: TM1 names are case- and space-insensitive, so the callgraph
// tools must match `Total Year` with `totalyear`. The model here is spelled with
// spaces; the TI code and the tool arguments leave them out. The first test
// checks the premise on the server itself: TM1 runs that code and hits the cell.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import {
  cellValue,
  createCube,
  createDimension,
  dropIfExists,
  getHarness,
  LIVE_ENABLED,
  restWrite,
  SANDBOX,
  seg,
  type LiveHarness,
} from "./harness.js";

const ROW = `${SANDBOX} SP Row Dim`;
const TIME = `${SANDBOX} SP Time Dim`;
const CUBE = `${SANDBOX} SP Cube`;
const VIEW = "Year View";
const SUBSET = "Year Subset";
const ELEMENT = "Total Year";
const LIST_VIEW = "List View";
const LIST_ELEMENT = "Other Year";
const LOADER = `${SANDBOX} SP Loader`;
const READER = `${SANDBOX} SP Reader`;
const LIST_READER = `${SANDBOX} SP List Reader`;
const MASTER = `${SANDBOX} SP Master`;
const CHORE = `${SANDBOX} SP Chore`;

/** The same TM1 name, spelled without spaces and in lower case. */
const tight = (name: string) => name.replace(/ /g, "").toLowerCase();

const hier = (d: string) => `${seg("Dimensions", d)}/${seg("Hierarchies", d)}`;
const explicitSubset = (d: string, el: string) => ({
  Subset: {
    "Hierarchy@odata.bind": hier(d),
    "Elements@odata.bind": [`${hier(d)}/${seg("Elements", el)}`],
  },
});

describe.skipIf(!LIVE_ENABLED)("live: names spelled with other spaces", () => {
  let h: LiveHarness;

  const cleanup = async () => {
    await dropIfExists(h, seg("Chores", CHORE));
    for (const p of [MASTER, READER, LIST_READER, LOADER])
      await dropIfExists(h, seg("Processes", p));
    await dropIfExists(h, seg("Cubes", CUBE));
    await dropIfExists(h, seg("Dimensions", TIME));
    await dropIfExists(h, seg("Dimensions", ROW));
  };

  beforeAll(async () => {
    h = await getHarness();
    await cleanup();
    await createDimension(h, ROW, ["R1"]);
    await createDimension(h, TIME, [ELEMENT, LIST_ELEMENT]);
    await createCube(h, CUBE, [ROW, TIME]);
    await restWrite(h, "POST", `${hier(TIME)}/Subsets`, {
      Name: SUBSET,
      "Elements@odata.bind": [`${hier(TIME)}/${seg("Elements", ELEMENT)}`],
    });
    await restWrite(h, "POST", `${seg("Cubes", CUBE)}/Views`, {
      "@odata.type": "#ibm.tm1.api.v1.NativeView",
      Name: VIEW,
      Rows: [explicitSubset(ROW, "R1")],
      Columns: [
        { "Subset@odata.bind": `${hier(TIME)}/${seg("Subsets", SUBSET)}` },
      ],
      Titles: [],
      SuppressEmptyColumns: false,
      SuppressEmptyRows: false,
    });
    // The same shape with an unnamed element list instead of a subset.
    await restWrite(h, "POST", `${seg("Cubes", CUBE)}/Views`, {
      "@odata.type": "#ibm.tm1.api.v1.NativeView",
      Name: LIST_VIEW,
      Rows: [explicitSubset(ROW, "R1")],
      Columns: [explicitSubset(TIME, LIST_ELEMENT)],
      Titles: [],
      SuppressEmptyColumns: false,
      SuppressEmptyRows: false,
    });
    await h.ok("tm1_upsert_process", {
      processName: LOADER,
      prolog: [
        `CellPutN(7, '${tight(CUBE)}', 'r1', '${tight(ELEMENT)}');`,
        `SubsetCreate('${tight(TIME)}', 'zTmp', 1);`,
        `SubsetElementInsert('${tight(TIME)}', 'zTmp', '${tight(ELEMENT)}', 1);`,
      ].join("\n"),
    });
    for (const [processName, view] of [
      [READER, VIEW],
      [LIST_READER, LIST_VIEW],
    ] as const) {
      await h.ok("tm1_upsert_process", {
        processName,
        prolog: [
          "DataSourceType = 'VIEW';",
          `DataSourceNameForServer = '${tight(CUBE)}';`,
          `DataSourceCubeView = '${tight(view)}';`,
        ].join("\n"),
      });
    }
    await h.ok("tm1_upsert_process", {
      processName: MASTER,
      prolog: `ExecuteProcess('${tight(LOADER)}');`,
    });
    await restWrite(h, "POST", "Chores", {
      Name: CHORE,
      StartTime: "2030-01-01T00:00:00Z",
      DSTSensitive: false,
      Active: false, // never auto-runs
      ExecutionMode: "SingleCommit",
      Frequency: "P1DT00H00M00S",
      Tasks: [
        {
          Step: 0,
          "Process@odata.bind": seg("Processes", MASTER),
          Parameters: [],
        },
      ],
    });
  });

  afterAll(cleanup);

  it("TM1 itself resolves the names without spaces", async () => {
    await h.ok("tm1_execute_process", { processName: MASTER });
    expect(await cellValue(h, CUBE, [ROW, TIME], ["R1", ELEMENT])).toBe(7);
  });

  it.each([
    ["as TM1 spells them", (s: string) => s],
    ["without spaces", tight],
  ])(
    "trace_data_flow finds writer, reader and element: arguments %s",
    async (_label, spell) => {
      const r = await h.ok("tm1_trace_data_flow", {
        cubeName: spell(CUBE),
        direction: "both",
        dimension: spell(TIME),
        element: spell(ELEMENT),
        elementAccess: ["source", "write", "zero-out", "indeterminate"],
      });
      const of = (rows: Array<{ process: string }>) =>
        rows.map((p) => p.process);
      expect(of(r.json.upstream)).toEqual([LOADER]);
      expect(of(r.json.downstream)).toEqual([LIST_READER, READER]);
      // LOADER names the element in code, READER reaches it through the view.
      expect(of(r.json.element.processes).sort()).toEqual([LOADER, READER]);
    },
  );

  it("trace_data_flow resolves a view axis that is an unnamed element list", async () => {
    const r = await h.ok("tm1_trace_data_flow", {
      cubeName: CUBE,
      dimension: TIME,
      element: LIST_ELEMENT,
    });
    expect(r.json.element.processes).toEqual([
      {
        process: LIST_READER,
        funcNames: [],
        access: ["source"],
        via: ["view-native-list"],
      },
    ]);
  });

  it("analyze_callgraph follows calls in both directions", async () => {
    const down = await h.ok("tm1_analyze_callgraph", {
      start: tight(MASTER),
      mode: "summary",
    });
    expect(JSON.stringify(down.json)).toContain(tight(LOADER));
    expect(
      down.json.uniqueProcesses ?? down.json.summary?.uniqueProcesses,
    ).toBe(2);

    const up = await h.ok("tm1_analyze_callgraph", {
      start: LOADER,
      direction: "upstream",
      mode: "summary",
    });
    expect(JSON.stringify(up.json)).toContain(MASTER);
  });

  it("analyze_callgraph resolves a chore named without spaces", async () => {
    const r = await h.ok("tm1_analyze_callgraph", {
      choreName: tight(CHORE),
      mode: "compact",
    });
    expect(JSON.stringify(r.json)).toContain(MASTER);
  });
});
