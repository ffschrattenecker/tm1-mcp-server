import { PRODUCT, VERSION } from "../version.js";
import {
  currentTraceContext,
  traceOutboundHeaders,
} from "../lib/trace-context.js";

const USER_AGENT = `${PRODUCT}/${VERSION}`;

export function isSafeHttpMethod(method: string): boolean {
  return method === "GET" || method === "HEAD";
}

export function tm1SessionHeaders(
  extra?: Record<string, string>,
): Record<string, string> {
  return {
    "User-Agent": USER_AGENT,
    "TM1-SessionContext": USER_AGENT,
    "TM1-Session-Context": USER_AGENT,
    ...traceOutboundHeaders(currentTraceContext()),
    ...extra,
  };
}

export function abortReason(signal: AbortSignal | undefined): Error {
  return signal?.reason instanceof Error
    ? signal.reason
    : new DOMException("This operation was aborted", "AbortError");
}

export function isTimeoutError(error: unknown): boolean {
  return error instanceof DOMException && error.name === "TimeoutError";
}

export function linkAbortSignals(
  local: AbortController,
  external?: AbortSignal,
): () => void {
  if (!external) return () => undefined;
  if (external.aborted) {
    local.abort(external.reason);
    return () => undefined;
  }
  const onAbort = (): void => local.abort(external.reason);
  external.addEventListener("abort", onAbort, { once: true });
  return () => external.removeEventListener("abort", onAbort);
}

export function readBodyWithin<T>(
  response: Response,
  ms: number,
  signal: AbortSignal | undefined,
  consume: (r: Response) => Promise<T>,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let source: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let finished = false;
    const finish = (): void => {
      finished = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const fail = (reason: Error): void => {
      if (finished) return;
      finish();
      source?.cancel(reason).catch(() => undefined);
      reject(reason);
    };
    const onAbort = (): void => fail(abortReason(signal));
    const arm = (): void => {
      clearTimeout(timer);
      timer = setTimeout(
        () => fail(new DOMException("Request timed out", "TimeoutError")),
        ms,
      );
    };
    if (signal?.aborted) return onAbort();
    signal?.addEventListener("abort", onAbort, { once: true });
    arm();

    let watched = response;
    if (response.body) {
      const reader: ReadableStreamDefaultReader<Uint8Array> =
        response.body.getReader();
      source = reader;
      watched = new Response(
        new ReadableStream<Uint8Array>({
          async pull(controller) {
            const chunk = await reader.read();
            if (chunk.done) {
              controller.close();
              return;
            }
            arm();
            controller.enqueue(chunk.value);
          },
          cancel: (reason) => reader.cancel(reason),
        }),
        {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
        },
      );
    }
    consume(watched).then(
      (value) => {
        if (finished) return;
        finish();
        resolve(value);
      },
      (err: Error) => fail(err),
    );
  });
}

export function releaseBody(response: Response): void {
  if (!response.bodyUsed) {
    void response.body?.cancel().catch(() => undefined);
  }
}

export function retryAfterMs(header: string | null): number {
  if (!header) return 0;
  const trimmed = header.trim();
  if (!trimmed) return 0;
  const secs = Number(trimmed);
  if (!Number.isFinite(secs) || secs < 0) return 0;
  return Math.min(secs * 1000, 10_000);
}

export function abortableSleep(
  ms: number,
  signal?: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortReason(signal));
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(abortReason(signal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
