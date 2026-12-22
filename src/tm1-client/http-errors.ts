import { TM1Error, TM1ErrorCode } from "../types.js";
import { maskSecretValues } from "../lib/mask-secrets.js";

export const MAX_THROTTLE_RETRIES = 5;

const NETWORK_ERROR_CODES: ReadonlySet<string> = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ETIMEDOUT",
  "ECONNRESET",
  "ECONNABORTED",
  "EPIPE",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENETDOWN",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
]);

function errorCodeOf(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const code = (value as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

export function isNetworkError(error: unknown): boolean {
  if (error instanceof DOMException && error.name === "TimeoutError")
    return false;
  if (error instanceof Error && error.name === "AbortError") return false;

  const causeCode = errorCodeOf((error as { cause?: unknown }).cause);
  if (causeCode !== undefined && NETWORK_ERROR_CODES.has(causeCode))
    return true;

  const directCode = errorCodeOf(error);
  if (directCode !== undefined && NETWORK_ERROR_CODES.has(directCode))
    return true;

  if (
    error instanceof TypeError &&
    (error.message === "fetch failed" ||
      (error as { cause?: unknown }).cause !== undefined)
  ) {
    return true;
  }

  if (error instanceof Error) {
    const msg = error.message.toLowerCase();
    return (
      msg.includes("fetch failed") ||
      msg.includes("econnrefused") ||
      msg.includes("enotfound") ||
      msg.includes("etimedout") ||
      msg.includes("network")
    );
  }
  return false;
}

export function odataErrorText(parsed: unknown): string | undefined {
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const err = (parsed as { error?: unknown }).error;
  if (typeof err !== "object" || err === null) return undefined;
  const message = (err as { message?: unknown }).message;
  if (typeof message === "string") return message;
  if (typeof message === "object" && message !== null) {
    const value = (message as { value?: unknown }).value;
    if (typeof value === "string") return value;
  }
  return undefined;
}

/** {@link odataErrorText} of an unparsed response body. */
export function odataErrorBody(body: string): string | undefined {
  try {
    return odataErrorText(JSON.parse(body));
  } catch {
    return undefined;
  }
}

export function classifyHttpError(
  status: number,
  endpoint: string,
  rawDetails?: string,
): TM1Error {
  const details =
    rawDetails === undefined ? undefined : maskSecretValues(rawDetails);
  if (
    details &&
    /No(Read|Write|Admin)Rights|ObjectSecurity|SecurityAccess/i.test(details)
  ) {
    return new TM1Error({
      code: TM1ErrorCode.PERMISSION_DENIED,
      message: details,
      httpStatus: status,
      endpoint,
      details,
    });
  }
  switch (status) {
    case 401:
      return new TM1Error({
        code: TM1ErrorCode.AUTH_FAILED,
        message: details ?? "Authentication failed",
        httpStatus: status,
        endpoint,
        details,
      });
    case 403:
      return new TM1Error({
        code: TM1ErrorCode.PERMISSION_DENIED,
        message: details ?? "Permission denied",
        httpStatus: status,
        endpoint,
        details,
      });
    case 404:
      return new TM1Error({
        code: TM1ErrorCode.NOT_FOUND,
        message: details ?? "Resource not found",
        httpStatus: status,
        endpoint,
        details,
      });
    case 409:
      return new TM1Error({
        code: TM1ErrorCode.CONFLICT,
        message: details ?? "Resource conflict",
        httpStatus: status,
        endpoint,
        details,
      });
    case 429:
      return new TM1Error({
        code: TM1ErrorCode.TM1_ERROR,
        message: details ?? "TM1 throttled the request (HTTP 429)",
        httpStatus: status,
        endpoint,
        details,
        hint: `TM1 throttled the request after ${MAX_THROTTLE_RETRIES} retries and did not apply the refused request. Wait briefly and retry, or reduce concurrent request volume.`,
      });
    default:
      return new TM1Error({
        code: TM1ErrorCode.TM1_ERROR,
        message: details ?? `TM1 API error (HTTP ${status})`,
        httpStatus: status,
        endpoint,
        details,
      });
  }
}

export function lockTimeoutError(path: string, ms: number): TM1Error {
  return new TM1Error({
    code: TM1ErrorCode.LOCK_TIMEOUT,
    message: `Request to ${path} timed out after ${ms}ms`,
    endpoint: path,
  });
}

export function lostTrack(
  path: string,
  why: string,
  opts: { runId?: string; httpStatus?: number } = {},
): TM1Error {
  return new TM1Error({
    code: TM1ErrorCode.CONNECTION_FAILED,
    message: `Lost track of the async run of ${path}: ${why}. It may still be running, or may have finished.`,
    endpoint: path,
    ...opts,
    hint: opts.runId
      ? `The outcome is unknown, but the run can be picked up again: call tm1_run_status(runId='${opts.runId}'). Do not start it again before that; a re-run risks a duplicate execution.`
      : "The outcome is unknown. Check Threads (v11) or Jobs (v12) and MessageLogEntries (v11) with tm1_rest_read before running it again — a re-run risks a duplicate execution.",
  });
}
