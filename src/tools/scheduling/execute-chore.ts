import { z } from "zod";
import { DESTRUCTIVE } from "../annotations.js";
import { defineTool } from "../define-tool.js";
import { extraSignal } from "../context.js";
import { jsonResult } from "../format.js";
import { startHeartbeat } from "../heartbeat.js";
import { isOutcomeUnknown, unknownOutcomeHint } from "../error-format.js";
import { rememberRun, runningResult, type RunInfo } from "../runs.js";
import { TM1Error, TM1ErrorCode, type ChoreResult } from "../../types.js";

export function formatChoreExecutionResult(result: ChoreResult) {
  return {
    ...jsonResult(result),
    ...(result.success === false && result.statusUnavailable !== true
      ? { isError: true as const }
      : {}),
  };
}

export const registerExecuteChore = defineTool({
  name: "tm1_execute_chore",
  description: [
    "Execute a TM1 chore immediately, bypassing its schedule. The call returns when the chore is done; the run is polled, so long chains need no timeoutMs raise.",
    "Non-idempotent: runs every chained process. Before: tm1_analyze_callgraph(choreName=...) to preview the call chain.",
    "Chores do NOT stop at a failing step: later steps still run and still commit. Read `outcome`, not `success` alone — `completed_with_errors` means a step failed AND the chore's writes were committed, so re-running duplicates them. A step that aborts still commits inside a chore, unlike the same process run on its own.",
    "`rolled_back` (ChoreExecuteStatusCode ProcessRollbackCalled) discards the whole chore so far under ExecutionMode SingleCommit, only the rolling-back step under MultipleCommit.",
    "`statusUnavailable: true` means the server cannot report chore status (v11, and v12 before 12.5.0): the chore ran, the outcome is unknown.",
    "When timeoutMs ends the wait first, the result is status='running' with a runId for tm1_run_status.",
    "On failure: tm1_error_logs(mode='diagnose', ...) for the failing step.",
  ],
  annotations: DESTRUCTIVE,
  taskSupport: "optional",
  input: {
    choreName: z.string().describe("Chore name (case-sensitive)"),
    timeoutMs: z
      .number()
      .int()
      .min(1000)
      .max(3600000)
      .optional()
      .describe(
        "Cap on the wait for this run (ms, 1000–3600000; default 3600000). Reaching it stops the waiting, not the chore: you get a runId. Cancelling the call cancels the chore; steps already committed under MultipleCommit stay.",
      ),
  },
  handler: async ({ choreName, timeoutMs }, tm1Client, extra) => {
    const signal = extraSignal(extra);
    const run: RunInfo = {
      kind: "chore",
      name: choreName,
      startedAt: Date.now(),
      includeLog: false,
    };
    const stopHeartbeat = startHeartbeat(extra, choreName);
    let result;
    try {
      result = await tm1Client.chores.execute(choreName, {
        signal,
        ...(timeoutMs ? { timeoutMs } : {}),
      });
    } catch (err) {
      if (err instanceof TM1Error && err.runId !== undefined) {
        rememberRun(tm1Client, err.runId, run);
        if (err.code === TM1ErrorCode.LOCK_TIMEOUT) {
          return await runningResult(tm1Client, err.runId, run, signal);
        }
        throw err;
      }
      // The generic hint for a timeout says "retry after the lock clears", and
      // the lost-connection hint says nothing of the chore. Both leave open
      // that the run already started, so say so and point at the monitor.
      if (isOutcomeUnknown(err)) {
        err.hintOverride = unknownOutcomeHint(tm1Client.version, "chore");
      }
      throw err;
    } finally {
      stopHeartbeat();
    }
    return formatChoreExecutionResult(result);
  },
});
