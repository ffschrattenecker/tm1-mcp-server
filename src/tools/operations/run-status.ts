import { z } from "zod";
import { TM1Error, TM1ErrorCode } from "../../types.js";
import { abortableSleep } from "../../tm1-client/http-utils.js";
import { READ_ONLY } from "../annotations.js";
import { extraSignal } from "../context.js";
import { defineTool } from "../define-tool.js";
import { startHeartbeat } from "../heartbeat.js";
import { recallRun, runningResult } from "../runs.js";
import { formatChoreExecutionResult } from "../scheduling/execute-chore.js";
import { formatProcessExecutionResult } from "../ti-development/execute-process.js";

const POLL_MIN_MS = 200;
const POLL_MAX_MS = 2000;

export const registerRunStatus = defineTool({
  name: "tm1_run_status",
  description: [
    "Wait for or check a process or chore run that was still going when tm1_execute_process / tm1_execute_chore stopped waiting (status='running' with a runId).",
    "Returns the same result those tools return once the run ends, or status='running' with what it is doing and who holds the lock it waits for.",
    "To cancel a run: tm1_rest_write DELETE _async('<runId>'); its writes roll back.",
  ],
  keywords: ["run id", "running process", "poll", "async", "background run"],
  annotations: READ_ONLY,
  input: {
    runId: z
      .string()
      .regex(/^[\w.-]{1,200}$/, "runId has characters no run ID contains.")
      .describe("runId from the execute call."),
    waitMs: z
      .number()
      .int()
      .min(0)
      .max(3_600_000)
      .optional()
      .default(30_000)
      .describe("How long to wait for the run to end; 0 = check once."),
  },
  handler: async ({ runId, waitMs = 30_000 }, tm1Client, extra) => {
    const run = recallRun(tm1Client, runId);
    if (run?.finished) return run.finished;
    const signal = extraSignal(extra);
    const deadline = Date.now() + waitMs;
    const stopHeartbeat = startHeartbeat(extra, run?.name ?? runId);
    try {
      let delay = POLL_MIN_MS;
      for (;;) {
        const polled = await tm1Client.processes.pollRun(runId, {
          ...(signal ? { signal } : {}),
        });
        switch (polled.state) {
          case "process": {
            const result = await formatProcessExecutionResult(
              polled.result,
              tm1Client,
              run?.includeLog
                ? { processName: run.name, startedAt: run.startedAt, signal }
                : undefined,
            );
            if (run) run.finished = result;
            return result;
          }
          case "chore": {
            const result = formatChoreExecutionResult(polled.result);
            if (run) run.finished = result;
            return result;
          }
          case "cancelled":
            throw new TM1Error({
              code: TM1ErrorCode.NOT_FOUND,
              message: `Run '${runId}' was cancelled.`,
              hint: "A cancelled process rolls back its writes; a chore under MultipleCommit keeps the steps already committed.",
            });
          case "unknown":
            throw new TM1Error({
              code: TM1ErrorCode.NOT_FOUND,
              message: `TM1 has no run '${runId}' on this connection: the ID is wrong, or the run ended and its result was already read.`,
              hint: "This does not mean the run failed. Look for its last lines with tm1_query_logs(logType='message', search='<process>') or tm1_error_logs before running it again.",
            });
        }
        const left = deadline - Date.now();
        if (left <= 0) {
          return await runningResult(tm1Client, runId, run, signal);
        }
        await abortableSleep(Math.min(delay, left), signal);
        delay = Math.min(delay * 2, POLL_MAX_MS);
      }
    } finally {
      stopHeartbeat();
    }
  },
});
