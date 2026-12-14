import { describe, it, expect } from "vitest";
import {
  applyCodeDatasources,
  extractCodeDatasource,
} from "../../src/lib/callgraph/codeDatasource.js";
import type { DataSourceEntry } from "../../src/lib/callgraph/dataFlow.js";

describe("extractCodeDatasource", () => {
  it("fast-skips prolog with no datasource mention", () => {
    expect(
      extractCodeDatasource("CellPutN(1, 'Sales', 'Jan');", []),
    ).toBeUndefined();
  });

  it("extracts literal, local-var, and concatenated datasource assignments", () => {
    const prolog = [
      "sCube = 'Sal' | 'es';",
      "DataSourceType = 'VIEW';",
      "DataSourceNameForServer = sCube;",
      "DataSourceCubeView = 'BaseView';",
    ].join("\n");
    expect(extractCodeDatasource(prolog, [])).toEqual({
      type: "VIEW",
      sourceName: "Sales",
      view: "BaseView",
    });
  });

  it("handles multi-statement lines and continuation lines", () => {
    const prolog = [
      "DataSourceType = 'SUBSET'; DataSourceNameForServer = 'Region:Alt';",
      "ExecuteProcess(",
      "  'Helper'",
      "); DataSourceDimensionSubset = 'Active';",
    ].join("\n");
    expect(extractCodeDatasource(prolog, [])).toEqual({
      type: "SUBSET",
      sourceName: "Region:Alt",
      subset: "Active",
    });
  });

  it("leaves conditional, param, and dynamic values unset and joins distinct expressions", () => {
    const prolog = [
      "DataSourceType = 'VIEW';",
      "IF(pMode = 1);",
      "  DataSourceNameForServer = 'Sales';",
      "ELSE;",
      "  DataSourceNameForServer = 'Account';",
      "ENDIF;",
      "DataSourceCubeView = pView;",
    ].join("\n");
    expect(extractCodeDatasource(prolog, ["pMode", "pView"])).toEqual({
      type: "VIEW",
      unresolved: {
        sourceName: "'Sales' / 'Account'",
        view: "pView",
      },
    });
  });
});

describe("applyCodeDatasources", () => {
  it("overlays Prolog datasource onto stored entry with setInCode: true", () => {
    const stored: DataSourceEntry[] = [
      { name: "LoadSales", type: "None" },
      { name: "Other", type: "ODBC", sourceName: "DW" },
    ];
    const byProc = new Map([
      ["loadsales", { type: "VIEW", sourceName: "Sales", view: "Actuals" }],
    ]);
    const { entries, unresolved } = applyCodeDatasources(stored, byProc);
    expect(entries).toEqual([
      {
        name: "LoadSales",
        type: "TM1CubeView",
        sourceName: "Sales",
        view: "Actuals",
        setInCode: true,
      },
      { name: "Other", type: "ODBC", sourceName: "DW" },
    ]);
    expect(unresolved).toEqual([]);
  });

  it("maps unknown datasource types to Unknown", () => {
    const stored: DataSourceEntry[] = [{ name: "P", type: "None" }];
    const byProc = new Map([["p", { type: "CUSTOM_SRC" }]]);
    const { entries } = applyCodeDatasources(stored, byProc);
    expect(entries[0]).toEqual({
      name: "P",
      type: "Unknown",
      setInCode: true,
    });
  });

  it("scopes unresolved entries to cube and dimension (respecting Dim:Hier)", () => {
    const stored: DataSourceEntry[] = [
      { name: "ViewSales", type: "None" },
      { name: "ViewAccount", type: "None" },
      { name: "SubRegion", type: "None" },
      { name: "SubProduct", type: "None" },
      { name: "AsciiProc", type: "None" },
    ];
    const byProc = new Map([
      [
        "viewsales",
        { type: "VIEW", sourceName: "Sales", unresolved: { view: "pView" } },
      ],
      [
        "viewaccount",
        { type: "VIEW", sourceName: "Account", unresolved: { view: "pView" } },
      ],
      [
        "subregion",
        {
          type: "SUBSET",
          sourceName: "Region:AltHier",
          unresolved: { subset: "pSub" },
        },
      ],
      [
        "subproduct",
        {
          type: "SUBSET",
          sourceName: "Product",
          unresolved: { subset: "pSub" },
        },
      ],
      [
        "asciiproc",
        { type: "CHARACTERDELIMITED", unresolved: { sourceName: "pFile" } },
      ],
    ]);

    const cubeOnly = applyCodeDatasources(stored, byProc, { cube: "Sales" });
    expect(cubeOnly.unresolved).toEqual([
      { process: "ViewSales", field: "view", expr: "pView" },
    ]);

    const withDim = applyCodeDatasources(stored, byProc, {
      cube: "Sales",
      dimension: "Region",
    });
    expect(withDim.unresolved).toEqual([
      { process: "ViewSales", field: "view", expr: "pView" },
      { process: "ViewAccount", field: "view", expr: "pView" },
      { process: "SubRegion", field: "subset", expr: "pSub" },
    ]);
  });
});
