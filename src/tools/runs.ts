// Handles for TI and chore runs that outlast the caller's wait.
//
// TM1 runs them as `/_async('id')` operations. When the wait ends first, the
// tool hands out that id as `runId` instead of an error, and tm1_run_status
// polls it. The id alone is enough to poll (it survives a server restart);
// what is remembered here only enriches the answer, and keeps the outcome:
// TM1 hands out the result of an async operation exactly once.
import type { TM1Client } from "../tm1-client.js";
import type { ActivityItem } from "../types.js";
import type { McpToolResult } from "./error-format.js";
import { jsonResult } from "./format.js";
import { isLockHolder, isWaiting } from "./operations/get-activity.js";

export interface RunInfo {
  kind: "process" | "chore";
  name: string;
  startedAt: number;
  includeLog: boolean;
  /** Outcome, once read from TM1. */
  finished?: McpToolResult;
}

const MAX_RUNS = 100;
const ACTIVITY_TIMEOUT_MS = 5000;

const RUNS = new WeakMap<TM1Client, Map<string, RunInfo>>();

export function rememberRun(
  client: TM1Client,
  runId: string,
  info: RunInfo,
): void {
  let runs = RUNS.get(client);
  if (!runs) RUNS.set(client, (runs = new Map<string, RunInfo>()));
  runs.set(runId, info);
  if (runs.size > MAX_RUNS) runs.delete(runs.keys().next().value!);
}

export function recallRun(
  client: TM1Client,
  runId: string,
): RunInfo | undefined {
  return RUNS.get(client)?.get(runId);
}

function describeActivity(a: ActivityItem) {
  return {
    id: a.id,
    user: a.user,
    state: a.state,
    operation: a.operation,
    ...(a.objectName ? { objectName: a.objectName } : {}),
    ...(a.elapsedSeconds !== undefined
      ? { elapsedSeconds: a.elapsedSeconds }
      : {}),
  };
}

function runsObject(a: ActivityItem, info: RunInfo): boolean {
  let operation = a.operation;
  try {
    operation = decodeURIComponent(operation);
  } catch {
    // A literal '%' in the name: compare the text as TM1 reports it.
  }
  const set = info.kind === "process" ? "Processes" : "Chores";
  return operation
    .toLowerCase()
    .includes(
      `/${set}('${info.name.replace(/'/g, "''")}')/tm1.execute`.toLowerCase(),
    );
}

/**
 * What the run is doing now and, when it waits for a lock, who holds one.
 * Best effort: undefined when TM1 does not answer in time or the run is not
 * found among the threads.
 */
async function runActivity(
  client: TM1Client,
  info: RunInfo,
  signal: AbortSignal | undefined,
): Promise<Record<string, unknown> | undefined> {
  try {
    const { activities } = await client.server.getActivitySnapshot({
      includeSessions: false,
      request: { signal, timeoutMs: ACTIVITY_TIMEOUT_MS },
    });
    const own = activities.filter((a) => runsObject(a, info));
    if (own.length === 0) return undefined;
    const waiting = own.filter(isWaiting);
    const awaited = new Set(waiting.flatMap((a) => a.waitingOn ?? []));
    // v12 names what a job waits on. v11 only counts locks per thread, so
    // there every other thread with a write lock is a candidate.
    const holders =
      waiting.length === 0
        ? []
        : activities.filter((a) =>
            awaited.size > 0
              ? awaited.has(a.id)
              : isLockHolder(a) && !waiting.includes(a),
          );
    return {
      threads: own.map((a) => ({
        ...describeActivity(a),
        ...(a.waitSeconds ? { waitSeconds: a.waitSeconds } : {}),
      })),
      ...(waiting.length > 0
        ? { waitingForLock: true, lockHolders: holders.map(describeActivity) }
        : {}),
    };
  } catch (err) {
    if (signal?.aborted) throw err;
    return undefined;
  }
}

/** The answer for a run that is still going when the wait is over. */
export async function runningResult(
  client: TM1Client,
  runId: string,
  info: RunInfo | undefined,
  signal?: AbortSignal,
): Promise<McpToolResult> {
  const activity = info && (await runActivity(client, info, signal));
  return jsonResult({
    status: "running",
    runId,
    ...(info
      ? {
          [`${info.kind}Name`]: info.name,
          elapsedSeconds: Math.round((Date.now() - info.startedAt) / 1000),
        }
      : {}),
    ...(activity ?? {}),
    hint: `Still running on TM1; do not start it again. Wait for the outcome with tm1_run_status(runId='${runId}'); cancel it (writes roll back) with tm1_rest_write DELETE _async('${runId}').`,
  });
}
