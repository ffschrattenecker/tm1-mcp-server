import type pino from "pino";
import { TM1Error, TM1ErrorCode } from "../types.js";
import { isNetworkError, lostTrack } from "./http-errors.js";
import {
  abortableSleep,
  isTimeoutError,
  readBodyWithin,
  releaseBody,
} from "./http-utils.js";

const ASYNC_POLL_MIN_MS = 100;
const ASYNC_POLL_MAX_MS = 1000;
const ASYNC_MAX_POLL_FAILURES = 3;
const ASYNC_CANCEL_TIMEOUT_MS = 5000;
const CANCELLABLE_POLL_START_MS = 10;
const CANCELLABLE_POLL_FLOOR_MS = 5000;
// The ID goes into the URL of the poll and of a DELETE, so only what an ID can
// hold: `../` in it would point that DELETE at any other object.
const ASYNC_ID_RE = /_async\('([\w.-]{1,200})'\)/;

export interface AsyncTransport {
  readonly version: 11 | 12;
  readonly logger: pino.Logger;
  resolveAsyncUrl(asyncId: string): string;
  pollUrl(
    url: string,
    signal?: AbortSignal,
    timeoutMs?: number,
  ): Promise<Response>;
  deleteUrl(url: string, timeoutMs: number): Promise<number>;
}

export function extractAsyncId(accepted: Response, path: string): string {
  const id = ASYNC_ID_RE.exec(accepted.headers.get("location") ?? "")?.[1];
  if (id === undefined) {
    throw lostTrack(
      path,
      "TM1 accepted the request (202) but named no _async operation",
    );
  }
  return id;
}

export async function asyncResult(
  res: Response,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Response> {
  const status = Number.parseInt(res.headers.get("asyncresult") ?? "", 10);
  if (!Number.isInteger(status) || status === res.status) return res;
  const text = await readBodyWithin(res, timeoutMs, signal, (r) => r.text());
  return new Response(status === 204 || !text ? null : text, { status });
}

export async function cancelAsync(
  tx: AsyncTransport,
  url: string,
  path: string,
): Promise<boolean> {
  try {
    const status = await tx.deleteUrl(url, ASYNC_CANCEL_TIMEOUT_MS);
    tx.logger.warn({ endpoint: path, status }, "Cancelled async TM1 operation");
    return status === 204;
  } catch (err) {
    tx.logger.error(
      { err, endpoint: path },
      "Could not cancel async TM1 operation",
    );
    return false;
  }
}

export function releaseAsync(
  tx: AsyncTransport,
  url: string,
  path: string,
): void {
  tx.deleteUrl(url, ASYNC_CANCEL_TIMEOUT_MS).catch((err: unknown) => {
    tx.logger.warn(
      { err, endpoint: path },
      "Could not free a finished async TM1 operation",
    );
  });
}

export async function awaitAsync(
  tx: AsyncTransport,
  accepted: Response,
  path: string,
  deadline: number,
  budgetMs: number,
  signal?: AbortSignal,
): Promise<Response> {
  const runId = extractAsyncId(accepted, path);
  const url = tx.resolveAsyncUrl(runId);
  let delay = ASYNC_POLL_MIN_MS;
  let failures = 0;
  try {
    for (;;) {
      await abortableSleep(delay, signal);
      delay = Math.min(delay * 2, ASYNC_POLL_MAX_MS);
      let res: Response;
      try {
        res = await tx.pollUrl(url, signal);
      } catch (e) {
        if (signal?.aborted) throw e;
        if (!isTimeoutError(e) && !isNetworkError(e)) throw e;
        if (++failures >= ASYNC_MAX_POLL_FAILURES) {
          throw lostTrack(path, e instanceof Error ? e.message : String(e), {
            runId,
          });
        }
        continue;
      }
      failures = 0;
      if (res.status === 200) {
        return await asyncResult(res, budgetMs, signal);
      }
      if (res.status !== 202) {
        throw lostTrack(path, `polling answered HTTP ${res.status}`);
      }
      if (Date.now() >= deadline) {
        throw new TM1Error({
          code: TM1ErrorCode.LOCK_TIMEOUT,
          message: `${path} was still running on the TM1 server when the ${budgetMs}ms wait ran out. It was NOT cancelled.`,
          endpoint: path,
          runId,
          hint: `Only the waiting stopped, not the run: do not start it again. Wait for its outcome with tm1_run_status(runId='${runId}').`,
        });
      }
    }
  } catch (e) {
    if (signal?.aborted) await cancelAsync(tx, url, path);
    throw e;
  }
}

async function pollUntilDone(
  tx: AsyncTransport,
  url: string,
  path: string,
  deadline: number,
  budgetMs: number,
  signal?: AbortSignal,
): Promise<Response | "budget"> {
  let delay = CANCELLABLE_POLL_START_MS;
  let failures = 0;
  for (;;) {
    await abortableSleep(delay, signal);
    delay = Math.min(delay * 2, ASYNC_POLL_MAX_MS);
    const pollMs = Math.min(
      budgetMs,
      Math.max(deadline - Date.now(), CANCELLABLE_POLL_FLOOR_MS),
    );
    let res: Response;
    try {
      res = await tx.pollUrl(url, signal, pollMs);
    } catch (e) {
      if (signal?.aborted) throw e;
      if (isTimeoutError(e)) return "budget";
      if (!isNetworkError(e)) throw e;
      if (++failures >= ASYNC_MAX_POLL_FAILURES) {
        throw lostTrack(path, e instanceof Error ? e.message : String(e));
      }
      continue;
    }
    failures = 0;
    if (res.status === 200) {
      try {
        return await asyncResult(res, pollMs, signal);
      } catch (e) {
        if (!signal?.aborted && isTimeoutError(e)) return "budget";
        throw e;
      }
    }
    if (res.status !== 202) {
      throw lostTrack(path, `polling answered HTTP ${res.status}`);
    }
    if (Date.now() >= deadline) return "budget";
  }
}

export async function awaitCancellable(
  tx: AsyncTransport,
  accepted: Response,
  path: string,
  deadline: number,
  budgetMs: number,
  signal?: AbortSignal,
): Promise<Response> {
  const url = tx.resolveAsyncUrl(extractAsyncId(accepted, path));

  let outcome: Response | "budget";
  try {
    outcome = await pollUntilDone(tx, url, path, deadline, budgetMs, signal);
  } catch (e) {
    if (signal?.aborted) {
      await cancelAsync(tx, url, path);
    } else {
      releaseAsync(tx, url, path);
    }
    throw e;
  }
  if (outcome !== "budget") {
    releaseAsync(tx, url, path);
    return outcome;
  }

  const cancelled = await cancelAsync(tx, url, path);
  const cancelAction =
    tx.version === 12
      ? "tm1_rest_write (POST Jobs('id')/tm1.Cancel)"
      : "tm1_rest_write (POST Threads(id)/tm1.CancelOperation)";
  throw new TM1Error({
    code: TM1ErrorCode.LOCK_TIMEOUT,
    message: `Request to ${path} timed out after ${budgetMs}ms`,
    endpoint: path,
    cancelled,
    hint: !cancelled
      ? `The cancel was not confirmed, so the query may still be running on the server — check tm1_get_activity and cancel it with ${cancelAction} before retrying.`
      : tx.version === 12
        ? "TM1 accepted the cancel, but v12 can run a scan to its end before it stops — check tm1_get_activity before retrying, and narrow the query (filters, fewer members)."
        : "The query was cancelled on the server. Narrow it (filters, fewer members) before retrying.",
  });
}

export async function pollAsyncOnce(
  tx: AsyncTransport,
  asyncId: string,
  path: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<
  { status: "working" } | { status: "completed"; response: Response }
> {
  const url = tx.resolveAsyncUrl(asyncId);
  let res: Response;
  try {
    res = await tx.pollUrl(url, signal, timeoutMs);
  } catch (e) {
    if (signal?.aborted) throw e;
    if (isTimeoutError(e) || isNetworkError(e)) {
      throw lostTrack(path, e instanceof Error ? e.message : String(e));
    }
    throw e;
  }
  if (res.status === 202) {
    releaseBody(res);
    return { status: "working" };
  }
  if (res.status === 200) {
    const response = await asyncResult(res, timeoutMs, signal);
    return { status: "completed", response };
  }
  releaseBody(res);
  throw lostTrack(path, `polling answered HTTP ${res.status}`, {
    httpStatus: res.status,
  });
}
