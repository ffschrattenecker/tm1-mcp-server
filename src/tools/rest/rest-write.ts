// tm1_rest_write: generic POST/PATCH/PUT/DELETE against /api/v1/.
//
// Non-GET requests are never retried by the transport, so a dropped call is
// not replayed — and its outcome is unknown, which the error hint says instead
// of "retry".
import { z } from "zod";
import { TM1Error, TM1ErrorCode } from "../../types.js";
import { DESTRUCTIVE } from "../annotations.js";
import { defineTool, REQUEST_TIMEOUT_DESCRIPTION } from "../define-tool.js";
import { extraSignal } from "../context.js";
import { actionResponse } from "../format.js";
import { planWrite } from "./guard.js";
import { classifyExecution } from "../../tm1-client/services/process-status.js";
import { classifyChoreExecution } from "../../tm1-client/services/chore-status.js";
import { fetchErrorLog } from "../ti-development/execute-process.js";
import { dataBudget, ENVELOPE_CHARS, shapeBody } from "./shape.js";

// A write's echo (e.g. the created entity) is context, not the point.
const RESPONSE_MAX_CHARS = 20_000;
const MAX_TIMEOUT_MS = 60 * 60 * 1000;

const OUTCOME_UNKNOWN = new Set<TM1ErrorCode>([
  TM1ErrorCode.LOCK_TIMEOUT,
  TM1ErrorCode.CONNECTION_FAILED,
]);

// An Execute action answers HTTP 200 however the run ended; the outcome is only
// in the body.
function executionResult(data: unknown) {
  if (data === null || typeof data !== "object") return undefined;
  const d = data as {
    ProcessExecuteStatusCode?: unknown;
    ChoreExecuteStatusCode?: unknown;
    ErrorLogFile?: { Filename?: string } | null;
  };
  const log = d.ErrorLogFile?.Filename;
  if (typeof d.ProcessExecuteStatusCode === "string") {
    return classifyExecution(d.ProcessExecuteStatusCode, log);
  }
  if (typeof d.ChoreExecuteStatusCode === "string") {
    return classifyChoreExecution(d.ChoreExecuteStatusCode, log);
  }
  return undefined;
}

export const registerRestWrite = defineTool({
  name: "tm1_rest_write",
  description: [
    "POST/PATCH/PUT/DELETE any TM1 REST path (relative to /api/v1/), e.g. POST Dimensions, PATCH Chores('X') {Active}, POST Cubes('C')/tm1.Unload, DELETE Cubes('C')/Views('V').",
    "For ExecuteWithReturn actions, success and outcome reflect how the run ended.",
    "Not retried: after a timeout the outcome is unknown; check with tm1_rest_read before re-sending.",
  ],
  annotations: DESTRUCTIVE,
  input: {
    method: z.enum(["POST", "PATCH", "PUT", "DELETE"]),
    path: z
      .string()
      .min(1)
      .describe("Path relative to /api/v1/, e.g. Cubes('Sales')/Views."),
    body: z
      .union([
        z.record(z.string(), z.unknown()),
        z.array(z.unknown()),
        z.string(),
      ])
      .optional()
      .describe("JSON request body (not for DELETE); a JSON string is parsed."),
    timeoutMs: z
      .number()
      .int()
      .positive()
      .max(MAX_TIMEOUT_MS)
      .optional()
      .describe(REQUEST_TIMEOUT_DESCRIPTION),
  },
  handler: async ({ method, path, body, timeoutMs }, tm1Client, extra) => {
    const plan = planWrite(method, path, body);
    let res;
    try {
      res = await tm1Client.rest.send(method, plan.path, plan.body, {
        signal: extraSignal(extra),
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
      });
    } catch (err) {
      if (err instanceof TM1Error && OUTCOME_UNKNOWN.has(err.code)) {
        err.hintOverride = `The ${method} may or may not have been applied: outcome unknown. Check the target with tm1_rest_read before re-sending.`;
      }
      throw err;
    }
    const shaped =
      res.kind === "empty"
        ? {}
        : shapeBody(
            res,
            // success/method/path sit next to the echo in the envelope.
            dataBudget(
              RESPONSE_MAX_CHARS,
              ENVELOPE_CHARS + JSON.stringify(plan.path).length,
            ),
            {
              secret: plan.maskSecret === true,
            },
          );
    const run = res.kind === "json" ? executionResult(res.json) : undefined;
    const response = actionResponse({
      success: run?.success ?? true,
      ...(run ? { outcome: run.outcome } : {}),
      method,
      path: plan.path,
      ...shaped,
      ...(run?.success === false && run.errorLogFile
        ? { errorLog: await fetchErrorLog(tm1Client, run.errorLogFile) }
        : {}),
    });
    return run?.success === false
      ? { ...response, isError: true as const }
      : response;
  },
});
