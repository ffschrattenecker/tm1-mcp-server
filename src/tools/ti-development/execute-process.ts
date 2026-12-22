import { z } from "zod";
import { TM1Error, TM1ErrorCode } from "../../types.js";
import { withToolHint } from "../error-format.js";
import { jsonResult } from "../format.js";
import { DESTRUCTIVE } from "../annotations.js";
import { defineTool } from "../define-tool.js";
import { extraSignal } from "../context.js";
import { startHeartbeat } from "../heartbeat.js";
import { tailLines } from "../operations/error-log-files.js";
import { maskSecretValues } from "../../lib/mask-secrets.js";
import type { TM1Client } from "../../tm1-client.js";
import type { ProcessResult } from "../../types.js";
import { rememberRun, runningResult, type RunInfo } from "../runs.js";
import { fetchRunLog } from "./run-log.js";

/**
 * Client-abort recovery hint, branched by TM1 major version: v11 exposes
 * Threads (read with tm1_rest_read, cancel with tm1_rest_write), v12 exposes
 * Jobs instead.
 *
 * The abort DELETEs the async operation, which on 11.8 cancels the run and
 * rolls back its writes (tests/live/async-exec.live.test.ts). v12 is not
 * measured, and the cancel is best-effort — so the hint still says to check.
 */
export function abortHint(version: 11 | 12): string {
  const monitor =
    version === 12 ? "tm1_rest_read Jobs" : "tm1_rest_read Threads";
  const cancel =
    version === 12
      ? "tm1_rest_write POST Jobs('id')/tm1.Cancel"
      : "tm1_rest_write POST Threads(id)/tm1.CancelOperation";
  const effect =
    version === 12
      ? "TM1 was asked to cancel the run."
      : `TM1 was told to cancel the run, which stops it and rolls back its writes like a thread cancel.`;
  return `Request aborted by the client — ${effect} Confirm with ${monitor} that it is gone before running it again; if it still shows, stop it with ${cancel}.`;
}

// Codes that only reach the tool from the transport, never from the run
// itself (ProcessService turns run failures into a result). Their own hints —
// "still running", "outcome unknown" — must not be replaced by the tool's
// "diagnose and re-run".
const TRANSPORT_CODES = [
  TM1ErrorCode.LOCK_TIMEOUT,
  TM1ErrorCode.CONNECTION_FAILED,
] as const;

const ERROR_LOG_TAIL_LINES = 40;

export async function fetchErrorLog(tm1Client: TM1Client, filename: string) {
  try {
    const raw = await tm1Client.server.getErrorLogContent(filename);
    const { body, truncated, totalLines } = tailLines(
      maskSecretValues(raw),
      ERROR_LOG_TAIL_LINES,
    );
    return { filename, totalLines, truncated, content: body };
  } catch (e) {
    return { filename, fetchError: (e as Error).message };
  }
}

export async function formatProcessExecutionResult(
  result: ProcessResult,
  tm1Client: TM1Client,
  run?: {
    processName: string;
    startedAt: number;
    signal?: AbortSignal | undefined;
  },
) {
  const [errorLog, messageLog] = await Promise.all([
    result.errorLogFile
      ? fetchErrorLog(tm1Client, result.errorLogFile)
      : undefined,
    run
      ? fetchRunLog(tm1Client, run.processName, run.startedAt, run.signal)
      : undefined,
  ]);
  return {
    ...jsonResult({
      ...result,
      ...(errorLog ? { errorLog } : {}),
      ...(messageLog ? { messageLog } : {}),
    }),
    ...(result.success === false ? { isError: true as const } : {}),
  };
}

export const registerExecuteProcess = defineTool({
  name: "tm1_execute_process",
  description: [
    "Execute a TurboIntegrator process on the TM1 server with optional parameters.",
    "Non-idempotent: each call re-runs the process — do not retry blindly on transport errors without checking server state.",
    "Before: tm1_check_process_code (syntax) and/or tm1_rest_read Processes('P')/tm1.Compile (full compile). Discover required params with tm1_get_process.",
    "When TM1 wrote an error log for the run (failure or minor errors), its last 40 lines come back as errorLog; on v11 messageLog holds what the run wrote to the server log (LogOutput, called processes, up to 100 lines). For cascade siblings and older logs use tm1_error_logs.",
    "For a run that may take minutes, pass timeoutMs: when the wait ends first, the result is status='running' with a runId for tm1_run_status, plus who holds the lock if it waits for one.",
  ],
  annotations: DESTRUCTIVE,
  taskSupport: "optional",
  input: {
    processName: z.string().describe("Name of the TI process to execute"),
    parameters: z
      .record(z.string(), z.union([z.string(), z.number()]))
      .optional()
      .describe("Optional key-value map of process parameters"),
    timeoutMs: z
      .number()
      .int()
      .min(1000)
      .max(3600000)
      .optional()
      .describe(
        "Cap on the wait for this run (ms, 1000–3600000; default 3600000). The run is polled, so long runs need no raise. Reaching it stops the waiting, not the run: you get a runId.",
      ),
    includeLog: z
      .boolean()
      .optional()
      .default(true)
      .describe("Attach the run's message log lines (v11; up to 5s extra)."),
  },
  handler: async (
    { processName, parameters, timeoutMs, includeLog = true },
    tm1Client,
    extra,
  ) => {
    const signal = extraSignal(extra);
    const run: RunInfo = {
      kind: "process",
      name: processName,
      startedAt: Date.now(),
      includeLog,
    };
    const stopHeartbeat = startHeartbeat(extra, processName);
    try {
      const result = await withToolHint(
        tm1Client.processes.execute(processName, parameters, {
          signal,
          ...(timeoutMs ? { timeoutMs } : {}),
        }),
        `Process '${processName}' failed at runtime. Inspect cascade with tm1_error_logs(mode='diagnose', processName='${processName}', includeRelated=true). Verify parameter shape via tm1_get_process; compile it with tm1_rest_read Processes('${processName}')/tm1.Compile before re-running.`,
        TRANSPORT_CODES,
      );
      // TM1 names the run's own error log when it wrote one (minor errors
      // included). Attach its tail so judging the run takes no extra call.
      return await formatProcessExecutionResult(
        result,
        tm1Client,
        includeLog
          ? { processName, startedAt: run.startedAt, signal }
          : undefined,
      );
    } catch (err) {
      // Client-side cancellation (notifications/cancelled) aborts the
      // polling, and http.ts DELETEs the async operation, which cancels the
      // run on the server. withToolHint's runtime-failure hint ("diagnose then
      // re-run") is wrong here: the run did not fail, it was stopped.
      if (signal?.aborted) {
        throw new TM1Error({
          code: TM1ErrorCode.TM1_ERROR,
          message: `Execution of '${processName}' was cancelled client-side before it returned; TM1 was told to cancel the run.`,
          hint: abortHint(tm1Client.version),
        });
      }
      if (err instanceof TM1Error && err.runId !== undefined) {
        rememberRun(tm1Client, err.runId, run);
        if (err.code === TM1ErrorCode.LOCK_TIMEOUT) {
          return await runningResult(tm1Client, err.runId, run, signal);
        }
      }
      throw err;
    } finally {
      stopHeartbeat();
    }
  },
});
