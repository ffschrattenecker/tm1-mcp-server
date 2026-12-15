import { describe, it, expect } from "vitest";
import { splitDimensionHierarchy } from "../../src/lib/tm1-name.js";
import { buildReferenceIndex } from "../../src/lib/callgraph/referenceIndex.js";
import { serializeNode } from "../../src/lib/callgraph/serialize.js";
import {
  buildCallGraph,
  nodeLimitHit,
  type CallGraphNode,
} from "../../src/lib/callgraph/callGraph.js";
import type { ReferenceIndex } from "../../src/lib/callgraph/referenceIndex.js";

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
