import { z } from "zod";
import { isControlName, tm1NameKey } from "../../lib/tm1-name.js";
import {
  buildIndexFromTM1,
  invalidateCallgraphCache,
} from "../../lib/callgraph/tm1-adapter.js";
import {
  buildCallGraph,
  buildChoreGraph,
  DEFAULT_MAX_NODES,
  nodeLimitHit,
  type CallGraphNode,
} from "../../lib/callgraph/callGraph.js";
import type { ReferenceIndex } from "../../lib/callgraph/referenceIndex.js";
import { serializeNode } from "../../lib/callgraph/serialize.js";
import {
  isSecretName,
  MASK,
  resolveMaskSecrets,
  maskSecretsInput,
} from "../../lib/mask-secrets.js";
import { READ_ONLY } from "../annotations.js";
import { defineTool } from "../define-tool.js";
import { jsonResult } from "../format.js";

interface CompactNode {
  process: string;
  cycle?: boolean;
  depthLimitReached?: boolean;
  nodeLimitReached?: boolean;
  unresolvedCalls?: Array<{
    section: string;
    line: number;
    funcName: string;
    expr: string;
    reason: string;
  }>;
  children: CompactNode[];
}

function serializeCompact(node: CallGraphNode): CompactNode {
  const out: CompactNode = {
    process: node.process,
    children: node.children.map(serializeCompact),
  };
  if (node.cycle) out.cycle = true;
  if (node.depthLimitReached) out.depthLimitReached = true;
  if (node.nodeLimitReached) out.nodeLimitReached = true;
  if (node.unresolvedCalls && node.unresolvedCalls.length > 0) {
    out.unresolvedCalls = node.unresolvedCalls.map((u) => ({
      section: u.section,
      line: u.line,
      funcName: u.funcName,
      expr: u.expr,
      reason: u.reason,
    }));
  }
  return out;
}

interface SummaryEntry {
  process: string;
  depthMin: number;
  depthMax: number;
  occurrences: number;
  cycle: boolean;
  depthLimitReached: boolean;
  unresolvedCount: number;
}

function summarize(root: CallGraphNode): {
  root: string;
  totalNodes: number;
  uniqueProcesses: number;
  maxDepth: number;
  cyclesDetected: number;
  depthLimitsHit: number;
  processes: SummaryEntry[];
} {
  const map = new Map<string, SummaryEntry>();
  let totalNodes = 0;
  let maxDepth = 0;
  let cyclesDetected = 0;
  let depthLimitsHit = 0;

  function walk(node: CallGraphNode, depth: number): void {
    totalNodes++;
    if (depth > maxDepth) maxDepth = depth;
    const isCycle = !!node.cycle;
    const isDepthLimit = !!node.depthLimitReached;
    if (isCycle) cyclesDetected++;
    if (isDepthLimit) depthLimitsHit++;

    const existing = map.get(node.process);
    if (existing) {
      existing.occurrences++;
      if (depth < existing.depthMin) existing.depthMin = depth;
      if (depth > existing.depthMax) existing.depthMax = depth;
      existing.cycle = existing.cycle || isCycle;
      existing.depthLimitReached = existing.depthLimitReached || isDepthLimit;
    } else {
      map.set(node.process, {
        process: node.process,
        depthMin: depth,
        depthMax: depth,
        occurrences: 1,
        cycle: isCycle,
        depthLimitReached: isDepthLimit,
        unresolvedCount: node.unresolvedCalls?.length ?? 0,
      });
    }

    for (const child of node.children) walk(child, depth + 1);
  }

  walk(root, 0);

  const processes = Array.from(map.values()).sort((a, b) => {
    if (a.depthMin !== b.depthMin) return a.depthMin - b.depthMin;
    return b.occurrences - a.occurrences;
  });

  return {
    root: root.process,
    totalNodes,
    uniqueProcesses: map.size,
    maxDepth,
    cyclesDetected,
    depthLimitsHit,
    processes,
  };
}

interface RankEntry {
  process: string;
  outgoingCalls: number;
  outgoingDistinct: number;
  incomingCalls: number;
  incomingDistinct: number;
}

export interface GlobalRankingResult {
  rankBy: "outgoing" | "incoming";
  totalProcessesIndexed: number;
  processesWithEdges: number;
  totalCallEdges: number;
  truncated: boolean;
  ranking: RankEntry[];
}

interface RankAcc {
  process: string;
  outgoingCalls: number;
  incomingCalls: number;
  callees: Set<string>;
  callers: Set<string>;
}

/**
 * Global fan-out/fan-in ranking across ALL processes — answers "which process
 * triggers (or is triggered by) the most others" without a per-process traversal.
 * Counts ExecuteProcess/RunProcess edges (targetKind='process') from the flat ref index.
 */
export function globalRanking(
  index: ReferenceIndex,
  opts: {
    rankBy: "outgoing" | "incoming";
    topN: number;
    includeSystem: boolean;
  },
): GlobalRankingResult {
  const { rankBy, topN, includeSystem } = opts;
  const acc = new Map<string, RankAcc>();

  const ensure = (name: string): RankAcc => {
    const key = tm1NameKey(name);
    let e = acc.get(key);
    if (!e) {
      e = {
        process: name,
        outgoingCalls: 0,
        incomingCalls: 0,
        callees: new Set(),
        callers: new Set(),
      };
      acc.set(key, e);
    }
    return e;
  };

  let totalCallEdges = 0;
  for (const ref of index.all) {
    if (ref.targetKind !== "process") continue;
    const src = ref.sourceName;
    const tgt = ref.targetName;
    if (!includeSystem && (isControlName(src) || isControlName(tgt))) continue;
    totalCallEdges++;
    const s = ensure(src);
    const t = ensure(tgt);
    s.outgoingCalls++;
    s.callees.add(tm1NameKey(tgt));
    t.incomingCalls++;
    t.callers.add(tm1NameKey(src));
  }

  let totalProcessesIndexed = 0;
  for (const key of index.processParams.keys()) {
    if (!includeSystem && isControlName(key)) continue;
    totalProcessesIndexed++;
  }

  const all: RankEntry[] = Array.from(acc.values()).map((e) => ({
    process: e.process,
    outgoingCalls: e.outgoingCalls,
    outgoingDistinct: e.callees.size,
    incomingCalls: e.incomingCalls,
    incomingDistinct: e.callers.size,
  }));

  all.sort((a, b) => {
    const primary =
      rankBy === "incoming"
        ? b.incomingCalls - a.incomingCalls
        : b.outgoingCalls - a.outgoingCalls;
    if (primary !== 0) return primary;
    const secondary =
      rankBy === "incoming"
        ? b.outgoingCalls - a.outgoingCalls
        : b.incomingCalls - a.incomingCalls;
    if (secondary !== 0) return secondary;
    return a.process.localeCompare(b.process);
  });

  const ranking = all.slice(0, topN);
  return {
    rankBy,
    totalProcessesIndexed,
    processesWithEdges: all.length,
    totalCallEdges,
    truncated: all.length > ranking.length,
    ranking,
  };
}

/** Top-level marker for a tree the node budget truncated. */
function nodeLimitInfo(
  trees: CallGraphNode[],
): { nodeLimitReached: true; maxNodes: number } | undefined {
  return trees.some(nodeLimitHit)
    ? { nodeLimitReached: true, maxNodes: DEFAULT_MAX_NODES }
    : undefined;
}

function maskChoreParams<T extends Record<string, unknown>>(
  params: readonly T[] | undefined,
): T[] | undefined {
  if (!params) return params;
  return params.map((p) => {
    const name = (p.Name ?? p.name) as string | undefined;
    return name && isSecretName(name) ? { ...p, Value: MASK, value: MASK } : p;
  });
}

export const registerAnalyzeCallgraph = defineTool({
  name: "tm1_analyze_callgraph",
  description: [
    "Build TI ExecuteProcess/RunProcess call graph starting from a process (`start`), global fan-out/fan-in ranking (when `start` and `choreName` are omitted),",
    "or downstream call trees for every task of a TM1 chore (`choreName`).",
  ],
  annotations: READ_ONLY,
  input: {
    start: z
      .string()
      .optional()
      .describe(
        "Process name to start traversal from. Omit for global ranking (or pass choreName).",
      ),
    choreName: z
      .string()
      .optional()
      .describe(
        "Chore name (case-insensitive) to build downstream call graphs for every chore task.",
      ),
    direction: z.enum(["downstream", "upstream"]).default("downstream"),
    maxDepth: z.number().int().min(1).max(50).optional().default(20),
    includeSystem: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "Include TM1 control objects (names starting with '}') in graph. Default: false.",
      ),
    includeControl: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "Index control processes/cubes/chores (broader graph). Default: false.",
      ),
    mode: z
      .enum(["full", "summary", "compact"])
      .optional()
      .default("full")
      .describe(
        "Output mode. 'full': nested tree with incomingEdge/env/effectiveParams (large for deep graphs). 'summary': flat per-process aggregates for triage. 'compact': nested tree without params, env, snippets or effectiveParams.",
      ),
    maskSecrets: maskSecretsInput(
      "Redact param values whose name matches /pass|pwd|secret|token|key|credential|auth/i to '***', and the inline snippet. Set false only when debugging credential propagation locally.",
    ),
    rankBy: z
      .enum(["outgoing", "incoming"])
      .optional()
      .default("outgoing")
      .describe(
        "Global-ranking mode only (when `start` is omitted). 'outgoing' ranks by fan-out (most ExecuteProcess call sites), 'incoming' by fan-in (most called). Default: outgoing.",
      ),
    topN: z
      .number()
      .int()
      .positive()
      .max(1000)
      .optional()
      .default(50)
      .describe(
        "Global-ranking mode only: cap on ranked processes returned (default 50).",
      ),
    refresh: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "Drop this connection's cached reference index (60 s TTL, shared with the other analysis tools) and rebuild it first. Only needed after changes made outside this server; its own writes already drop the cache.",
      ),
  },
  handler: async (
    {
      start,
      choreName,
      direction,
      maxDepth,
      includeSystem,
      includeControl,
      mode,
      maskSecrets: maskSecretsRequested,
      rankBy,
      topN,
      refresh,
    },
    tm1Client,
  ) => {
    const maskSecrets = resolveMaskSecrets(maskSecretsRequested);
    if (refresh) invalidateCallgraphCache(tm1Client.connectionId);
    const index = await buildIndexFromTM1(tm1Client, {
      includeControl,
      bypassCache: refresh,
    });

    if (choreName !== undefined && choreName !== "") {
      const graph = buildChoreGraph(index, choreName, { includeSystem });
      if (!graph) {
        return jsonResult({
          choreName,
          tasks: [],
          warning: `Chore "${choreName}" not found.`,
          indexedChoreCount: index.choreTasks.size,
        });
      }
      return jsonResult({
        choreName: graph.choreName,
        maskSecrets,
        ...nodeLimitInfo(graph.tasks.map((t) => t.tree)),
        tasks: graph.tasks.map((t) => ({
          step: t.step,
          processName: t.processName,
          choreParams: maskSecrets
            ? maskChoreParams(
                t.choreParams as unknown as Record<string, unknown>[],
              )
            : t.choreParams,
          tree: serializeNode(t.tree, maskSecrets, { unresolvedCalls: true }),
        })),
      });
    }

    if (start === undefined || start === "") {
      const result = globalRanking(index, { rankBy, topN, includeSystem });
      return jsonResult({ mode: "globalRanking", ...result });
    }

    const key = tm1NameKey(start);
    if (
      !index.processParams.has(key) &&
      !index.bySourceProcess.has(key) &&
      !index.byProcess.has(key)
    ) {
      return jsonResult({
        warning: `Process "${start}" not found in index.`,
        indexedProcessCount: index.processParams.size,
      });
    }
    const tree = buildCallGraph(index, start, {
      direction,
      maxDepth,
      includeSystem,
    });
    const limit = nodeLimitInfo([tree]);
    let payload: Record<string, unknown>;
    if (mode === "summary") {
      payload = {
        start,
        direction,
        mode,
        maskSecrets,
        ...limit,
        summary: summarize(tree),
      };
    } else if (mode === "compact") {
      payload = {
        start,
        direction,
        mode,
        ...limit,
        tree: serializeCompact(tree),
      };
    } else {
      payload = {
        start,
        direction,
        mode,
        maskSecrets,
        ...limit,
        tree: serializeNode(tree, maskSecrets, { unresolvedCalls: true }),
      };
    }
    return jsonResult(payload);
  },
});
