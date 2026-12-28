import { describe, it, expect } from "vitest";
import { splitDimensionHierarchy } from "../../src/lib/tm1-name.js";
import { buildReferenceIndex } from "../../src/lib/callgraph/referenceIndex.js";
import { serializeNode } from "../../src/lib/callgraph/serialize.js";
import {
  buildCallGraph,
  buildChoreGraph,
  buildCubeOrDimUsages,
  nodeLimitHit,
  type CallGraphNode,
} from "../../src/lib/callgraph/callGraph.js";
import type { ReferenceIndex } from "../../src/lib/callgraph/referenceIndex.js";
import { globalRanking } from "../../src/tools/analysis/analyze-callgraph.js";

describe("splitDimensionHierarchy", () => {
  it("splits on first colon and defaults hierarchy to dimension when absent", () => {
    expect(splitDimensionHierarchy("Region")).toEqual({
      dimension: "Region",
      hierarchy: "Region",
    });
    expect(splitDimensionHierarchy("Region:Europe")).toEqual({
      dimension: "Region",
      hierarchy: "Europe",
    });
    expect(splitDimensionHierarchy("Time:Fiscal:YTD")).toEqual({
      dimension: "Time",
      hierarchy: "Fiscal:YTD",
    });
  });
});

describe("buildReferenceIndex fixes", () => {
  it("records processParams for parameterless processes and populates codeDatasourceByProcess", async () => {
    const idx = await buildReferenceIndex({
      fetchProcesses: async () => [
        {
          name: "NoParams",
          prolog: "DataSourceType = 'VIEW'; DataSourceNameForServer = 'Sales';",
          metadata: "",
          data: "",
          epilog: "",
          parameters: [],
        },
        {
          name: "WithParams",
          prolog: "",
          metadata: "",
          data: "",
          epilog: "",
          parameters: ["pRegion"],
        },
      ],
      fetchCubesWithRules: async () => [],
      fetchChores: async () => [],
    });

    expect(idx.processParams.get("noparams")).toEqual([]);
    expect(idx.processParams.get("withparams")).toEqual(["pRegion"]);
    expect(idx.codeDatasourceByProcess.get("noparams")).toEqual({
      type: "VIEW",
      sourceName: "Sales",
    });
  });
});

describe("serializeNode unresolvedCalls", () => {
  it("includes unresolvedCalls when option is enabled and masks secrets", () => {
    const node: CallGraphNode = {
      process: "Master",
      cycle: false,
      depthLimitReached: false,
      incomingEdge: null,
      unresolvedCalls: [
        {
          section: "prolog",
          line: 2,
          funcName: "ExecuteProcess",
          expr: "sTarget",
          snippet: "ExecuteProcess(sTarget, pToken = 'secret123');",
          reason: "dynamic",
        },
      ],
      children: [],
    };
    const serialized = serializeNode(node, true, {
      unresolvedCalls: true,
    }) as {
      unresolvedCalls?: Array<{
        snippet: string;
        expr: string;
        reason: string;
      }>;
    };
    expect(serialized.unresolvedCalls).toHaveLength(1);
    expect(serialized.unresolvedCalls?.[0]?.expr).toBe("sTarget");
    expect(serialized.unresolvedCalls?.[0]?.snippet).not.toContain("secret123");
  });
});

describe("call graph node budget", () => {
  // Diamond DAG: each level calls the next one 4 times, 4^6 paths uncapped.
  const bySourceProcess = new Map(
    ["Root", "N1", "N2", "N3", "N4", "N5"].map((src, level) => [
      src.toLowerCase(),
      [1, 2, 3, 4].map((line) => ({
        sourceKind: "process",
        sourceName: src,
        targetKind: "process",
        targetName: `N${level + 1}`,
        section: "prolog",
        line,
        funcName: "ExecuteProcess",
        snippet: `ExecuteProcess('N${level + 1}');`,
      })),
    ]),
  );
  const index = {
    bySourceProcess,
    byProcess: new Map(),
    processParams: new Map(),
    processDefaults: new Map(),
    unresolvedCallsBySourceProcess: new Map(),
    choreTasks: new Map(),
  } as unknown as ReferenceIndex;

  it("flags the cut and serializes the flag", () => {
    const graph = buildCallGraph(index, "Root", {
      direction: "downstream",
      maxNodes: 15,
    });
    expect(nodeLimitHit(graph)).toBe(true);
    expect(JSON.stringify(serializeNode(graph, true))).toContain(
      '"nodeLimitReached":true',
    );
  });

  it("reports no cut when the budget suffices", () => {
    const graph = buildCallGraph(index, "Root", {
      direction: "downstream",
      maxDepth: 2,
    });
    expect(nodeLimitHit(graph)).toBe(false);
  });
});

describe("callgraph name identity (case- and space-insensitive)", () => {
  it("follows ExecuteProcess edges when the start process is named without spaces", async () => {
    const idx = await buildReferenceIndex({
      fetchProcesses: async () => [
        {
          name: "Nightly Load",
          prolog: "",
          metadata: "",
          data: "ExecuteProcess('Stage Load');",
          epilog: "",
          parameters: [],
        },
        {
          name: "StageLoad",
          prolog: "",
          metadata: "",
          data: "",
          epilog: "",
          parameters: [],
        },
      ],
      fetchCubesWithRules: async () => [],
      fetchChores: async () => [],
    });
    const tree = buildCallGraph(idx, "nightlyload", {
      direction: "downstream",
    });
    expect(tree.children.map((c) => c.process)).toEqual(["Stage Load"]);
  });

  it("resolves a chore named without spaces to its tasks", async () => {
    const idx = await buildReferenceIndex({
      fetchProcesses: async () => [],
      fetchCubesWithRules: async () => [],
      fetchChores: async () => [
        {
          name: "Nightly Run",
          tasks: [{ step: 0, processName: "Load", params: [] }],
        },
      ],
    });
    expect(buildChoreGraph(idx, "nightlyrun")?.tasks).toHaveLength(1);
  });

  it("excludes a cube's own self-reference when the cube name differs only by spacing", async () => {
    const idx = await buildReferenceIndex({
      fetchProcesses: async () => [],
      fetchCubesWithRules: async () => [
        {
          cubeName: "SalesCube",
          rulesText: "['Amount'] = DB('Sales Cube', !Region, 'Jan');",
        },
      ],
      fetchChores: async () => [],
    });
    expect(buildCubeOrDimUsages(idx, "cube", "Sales Cube")).toEqual([]);
  });

  it("ranks a process once when its calls are written with different spacing", async () => {
    const idx = await buildReferenceIndex({
      fetchProcesses: async () => [
        {
          name: "Stage Load",
          prolog: "",
          metadata: "",
          data: "ExecuteProcess('StageLoad');",
          epilog: "",
          parameters: [],
        },
        {
          name: "StageLoad",
          prolog: "",
          metadata: "",
          data: "ExecuteProcess('Other');",
          epilog: "",
          parameters: [],
        },
      ],
      fetchCubesWithRules: async () => [],
      fetchChores: async () => [],
    });
    const result = globalRanking(idx, {
      rankBy: "outgoing",
      topN: 10,
      includeSystem: true,
    });
    // One row for "Stage Load" / "StageLoad" (outgoing 2, incoming 1) plus "Other".
    expect(result.ranking).toHaveLength(2);
    expect(result.ranking[0]).toMatchObject({
      process: "Stage Load",
      outgoingCalls: 2,
      incomingCalls: 1,
    });
  });
});
