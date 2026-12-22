import type pino from "pino";
import { connectionIdOf, type TM1Config } from "../config.js";
import type { SessionManager } from "../session-manager.js";
import {
  createConnectionProfile,
  type ConnectionProfile,
} from "./connection/profile.js";
import { TM1Error, TM1ErrorCode } from "../types.js";
import { getTm1Dispatcher, tm1Fetch } from "./dispatcher.js";
import { tm1Events, type Tm1MutationEvent } from "../lib/tm1-events.js";
import {
  MAX_THROTTLE_RETRIES,
  classifyHttpError,
  isNetworkError,
  lockTimeoutError,
  odataErrorBody,
  odataErrorText,
} from "./http-errors.js";
import {
  abortableSleep,
  isSafeHttpMethod,
  isTimeoutError,
  linkAbortSignals,
  readBodyWithin,
  releaseBody,
  retryAfterMs,
  tm1SessionHeaders,
} from "./http-utils.js";
import {
  awaitAsync,
  awaitCancellable,
  cancelAsync,
  extractAsyncId,
  pollAsyncOnce as pollAsyncHandle,
  type AsyncTransport,
} from "./async-ops.js";

export { classifyHttpError, odataErrorText, tm1SessionHeaders };

const MAX_NETWORK_RETRIES = 3;
const BACKOFF_BASE_MS = 1000;
const THROTTLE_BASE_MS = 250;
const ASYNC_DEFAULT_BUDGET_MS = 3_600_000;

export interface RequestOptions {
  timeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
  async?: boolean;
  cancellable?: boolean;
}

export class TM1HttpClient {
  private readonly config: TM1Config;
  public readonly logger: pino.Logger;
  protected readonly sessionManager: SessionManager;
  private readonly profile: ConnectionProfile;
  private readonly mutationListeners: Array<(e: Tm1MutationEvent) => void> = [];

  constructor(
    config: TM1Config,
    sessionManager: SessionManager,
    logger: pino.Logger,
  ) {
    this.config = config;
    this.sessionManager = sessionManager;
    this.logger = logger;
    this.profile = createConnectionProfile(config);
  }

  get version(): 11 | 12 {
    return this.config.version;
  }

  public onMutation(listener: (e: Tm1MutationEvent) => void): void {
    this.mutationListeners.push(listener);
  }

  private emitMutation(method: string, path: string): void {
    if (isSafeHttpMethod(method)) return;
    const e = { method, path, connectionId: connectionIdOf(this.config) };
    tm1Events.emit("mutation", e);
    for (const listener of this.mutationListeners) listener(e);
  }

  private get asyncTx(): AsyncTransport {
    return {
      version: this.config.version,
      logger: this.logger,
      resolveAsyncUrl: (asyncId) =>
        `${this.config.baseUrl}${this.profile.resolveApiPath(`/api/v1/_async('${asyncId}')`)}`,
      pollUrl: (url, signal, timeoutMs) =>
        this.sendWithReauth(
          (c) =>
            this.executeRequest(url, "GET", c, undefined, timeoutMs, signal),
          url,
          signal,
        ),
      deleteUrl: async (url, timeoutMs) => {
        const cookie = await this.sessionManager.ensureSession();
        const res = await this.sendOnce(
          url,
          "DELETE",
          tm1SessionHeaders({
            Cookie: this.sessionManager.cookieHeader(cookie),
            Accept: "application/json",
          }),
          undefined,
          timeoutMs,
        );
        releaseBody(res);
        return res.status;
      },
    };
  }

  public async request<T = unknown>(
    method: string,
    path: string,
    body?: unknown,
    opts?: RequestOptions,
  ): Promise<T> {
    const url = `${this.config.baseUrl}${this.profile.resolveApiPath(path)}`;
    const isSafeMethod = isSafeHttpMethod(method);
    const maxAttempts = isSafeMethod ? MAX_NETWORK_RETRIES : 0;
    const isCancellable = opts?.cancellable === true;
    const isAsync = opts?.async === true || isCancellable;
    const timeoutMs =
      opts?.async === true
        ? (opts.timeoutMs ?? ASYNC_DEFAULT_BUDGET_MS)
        : opts?.timeoutMs;
    const budgetMs = timeoutMs ?? this.config.requestTimeoutMs;
    const deadline = Date.now() + budgetMs;
    const extraHeaders: Record<string, string> | undefined = isAsync
      ? { Prefer: "respond-async" }
      : undefined;

    const settle = async (response: Response): Promise<T> => {
      let final = response;
      if (isAsync && response.status === 202) {
        final = isCancellable
          ? await awaitCancellable(
              this.asyncTx,
              response,
              path,
              deadline,
              budgetMs,
              opts?.signal,
            )
          : await awaitAsync(
              this.asyncTx,
              response,
              path,
              deadline,
              budgetMs,
              opts?.signal,
            );
      }
      const result = await this.handleResponse<T>(
        final,
        path,
        budgetMs,
        opts?.signal,
      );
      this.emitMutation(method, path);
      return result;
    };

    let lastError: unknown;
    for (let attempt = 0; attempt <= maxAttempts; attempt++) {
      if (attempt > 0) {
        const delayMs = BACKOFF_BASE_MS * Math.pow(2, attempt - 1);
        this.logger.warn(
          { attempt, delayMs, endpoint: path },
          "Retrying after network error",
        );
        await abortableSleep(delayMs, opts?.signal);
      }

      try {
        const response = await this.sendWithReauth(
          (cookie) =>
            this.executeRequest(
              url,
              method,
              cookie,
              body,
              timeoutMs,
              opts?.signal,
              extraHeaders,
            ),
          path,
          opts?.signal,
        );

        if (response.status === 401) {
          releaseBody(response);
          throw new TM1Error({
            code: TM1ErrorCode.AUTH_FAILED,
            message: "Authentication failed after re-authentication attempt",
            httpStatus: 401,
            endpoint: path,
          });
        }

        return await settle(response);
      } catch (error) {
        if (error instanceof TM1Error) throw error;

        if (isTimeoutError(error)) {
          throw new TM1Error({
            code: TM1ErrorCode.LOCK_TIMEOUT,
            message: `Request to ${path} timed out after ${budgetMs}ms`,
            endpoint: path,
            hint: isSafeMethod
              ? "Query timed out — result set may be too large. Add filters or reduce scope. If a lock is suspected, read Threads (v11) or Jobs (v12) with tm1_rest_read."
              : "Request timed out — TM1 server may be waiting on a lock held by another session. Read Threads (v11) or Jobs (v12) with tm1_rest_read to find it; cancel it with tm1_rest_write (POST Threads(id)/tm1.CancelOperation or Jobs('id')/tm1.Cancel).",
          });
        }

        if (opts?.signal?.aborted) throw error;

        if (isNetworkError(error)) {
          lastError = error;
          this.logger.error(
            { err: error, attempt, endpoint: path },
            "Network error during request",
          );
          continue;
        }

        throw new TM1Error({
          code: TM1ErrorCode.CONNECTION_FAILED,
          message: error instanceof Error ? error.message : String(error),
          endpoint: path,
        });
      }
    }

    throw new TM1Error({
      code: TM1ErrorCode.CONNECTION_FAILED,
      message: isSafeMethod
        ? `Request failed after ${MAX_NETWORK_RETRIES} retries: ${lastError instanceof Error ? lastError.message : String(lastError)}`
        : `Request failed (no retry for ${method}): ${lastError instanceof Error ? lastError.message : String(lastError)}`,
      endpoint: path,
    });
  }

  public async requestRaw(
    method: string,
    path: string,
    opts?: RequestOptions,
  ): Promise<string> {
    return this.fetchRaw(method, path, opts, (r) => r.text());
  }

  public async requestRawBytes(
    method: string,
    path: string,
    opts?: RequestOptions,
  ): Promise<Buffer> {
    return this.fetchRaw(method, path, opts, async (r) =>
      Buffer.from(await r.arrayBuffer()),
    );
  }

  private async fetchRaw<T>(
    method: string,
    path: string,
    opts: RequestOptions | undefined,
    consume: (r: Response) => Promise<T>,
  ): Promise<T> {
    const url = `${this.config.baseUrl}${this.profile.resolveApiPath(path)}`;
    const effectiveTimeout = opts?.timeoutMs ?? this.config.requestTimeoutMs;

    const response = await this.sendWithReauthAndTimeout(
      (c) =>
        this.sendOnce(
          url,
          method,
          tm1SessionHeaders({
            Cookie: this.sessionManager.cookieHeader(c),
            Accept: "*/*",
          }),
          undefined,
          effectiveTimeout,
          opts?.signal,
        ),
      path,
      effectiveTimeout,
      opts?.signal,
    );

    if (!response.ok) {
      let body = "";
      try {
        body = await readBodyWithin(
          response,
          effectiveTimeout,
          opts?.signal,
          (r) => r.text(),
        );
      } catch {
        /* ignore */
      }
      throw classifyHttpError(
        response.status,
        path,
        odataErrorBody(body) ?? (body || undefined),
      );
    }
    this.emitMutation(method, path);
    try {
      return await readBodyWithin(
        response,
        effectiveTimeout,
        opts?.signal,
        consume,
      );
    } catch (err) {
      if (isTimeoutError(err)) throw lockTimeoutError(path, effectiveTimeout);
      throw err;
    }
  }

  public async requestBinary(
    method: string,
    path: string,
    body: Uint8Array,
    contentType: string = "application/octet-stream",
    opts?: RequestOptions,
  ): Promise<void> {
    const url = `${this.config.baseUrl}${this.profile.resolveApiPath(path)}`;
    const effectiveTimeout = opts?.timeoutMs ?? this.config.requestTimeoutMs;

    const response = await this.sendWithReauthAndTimeout(
      (c) =>
        this.sendOnce(
          url,
          method,
          tm1SessionHeaders({
            Cookie: this.sessionManager.cookieHeader(c),
            Accept: "application/json,*/*",
            "Content-Type": contentType,
          }),
          body,
          effectiveTimeout,
          opts?.signal,
        ),
      path,
      effectiveTimeout,
      opts?.signal,
    );

    if (!response.ok) {
      let errBody = "";
      try {
        errBody = await readBodyWithin(
          response,
          effectiveTimeout,
          opts?.signal,
          (r) => r.text(),
        );
      } catch {
        /* ignore */
      }
      throw classifyHttpError(response.status, path, errBody || undefined);
    }
    releaseBody(response);
    this.emitMutation(method, path);
  }

  private async sendOnce(
    url: string,
    method: string,
    headers: Record<string, string>,
    body: string | Uint8Array | undefined,
    timeoutMs: number,
    externalSignal?: AbortSignal,
  ): Promise<Response> {
    const controller = new AbortController();
    const timeout = setTimeout(
      () =>
        controller.abort(new DOMException("Request timed out", "TimeoutError")),
      timeoutMs,
    );
    const unlink = linkAbortSignals(controller, externalSignal);
    try {
      return await tm1Fetch(url, {
        method,
        headers,
        body,
        signal: controller.signal,
        dispatcher: getTm1Dispatcher(this.config),
      } as unknown as RequestInit);
    } finally {
      clearTimeout(timeout);
      unlink();
    }
  }

  private async sendWithReauth(
    send: (cookie: string) => Promise<Response>,
    path: string,
    signal?: AbortSignal,
  ): Promise<Response> {
    let throttled = 0;
    const sendWithThrottleRetry = async (cookie: string): Promise<Response> => {
      for (;;) {
        const res = await send(cookie);
        if (res.status !== 429 || throttled >= MAX_THROTTLE_RETRIES) {
          return res;
        }
        const retryAfter = retryAfterMs(res.headers.get("Retry-After"));
        releaseBody(res);
        const delayMs =
          retryAfter ||
          THROTTLE_BASE_MS * 2 ** throttled + Math.random() * THROTTLE_BASE_MS;
        throttled++;
        this.logger.warn(
          { attempt: throttled, delayMs, endpoint: path },
          "TM1 throttled request (429), retrying",
        );
        await abortableSleep(delayMs, signal);
      }
    };

    const cookie = await this.sessionManager.ensureSession();
    const response = await sendWithThrottleRetry(cookie);
    if (response.status !== 401) return response;
    this.logger.warn({ endpoint: path }, "Received 401, re-authenticating");
    releaseBody(response);
    const newCookie = await this.sessionManager.authenticate(cookie);
    return sendWithThrottleRetry(newCookie);
  }

  private async sendWithReauthAndTimeout(
    send: (cookie: string) => Promise<Response>,
    path: string,
    effectiveTimeout: number,
    signal?: AbortSignal,
  ): Promise<Response> {
    try {
      return await this.sendWithReauth(send, path, signal);
    } catch (err) {
      if (isTimeoutError(err)) throw lockTimeoutError(path, effectiveTimeout);
      throw err;
    }
  }

  private async executeRequest(
    url: string,
    method: string,
    cookie: string,
    body?: unknown,
    timeoutMs?: number,
    externalSignal?: AbortSignal,
    extraHeaders?: Record<string, string>,
  ): Promise<Response> {
    const headers = tm1SessionHeaders({
      Cookie: this.sessionManager.cookieHeader(cookie),
      Accept: "application/json",
      "Accept-Encoding": "gzip, deflate",
      ...extraHeaders,
    });

    const isWriteMethod =
      method === "POST" || method === "PUT" || method === "PATCH";
    if (body !== undefined || isWriteMethod) {
      headers["Content-Type"] = "application/json";
    }

    const serializedBody: string | undefined =
      body !== undefined
        ? JSON.stringify(body)
        : isWriteMethod
          ? ""
          : undefined;

    return this.sendOnce(
      url,
      method,
      headers,
      serializedBody,
      timeoutMs ?? this.config.requestTimeoutMs,
      externalSignal,
    );
  }

  public async startAsync<T = unknown>(
    method: string,
    path: string,
    body?: unknown,
    opts?: RequestOptions,
  ): Promise<
    { status: "accepted"; asyncId: string } | { status: "completed"; result: T }
  > {
    const url = `${this.config.baseUrl}${this.profile.resolveApiPath(path)}`;
    const timeoutMs = opts?.timeoutMs ?? this.config.requestTimeoutMs;
    const response = await this.sendWithReauth(
      (cookie) =>
        this.executeRequest(
          url,
          method,
          cookie,
          body,
          timeoutMs,
          opts?.signal,
          { Prefer: "respond-async" },
        ),
      path,
      opts?.signal,
    );
    if (response.status === 401) {
      releaseBody(response);
      throw new TM1Error({
        code: TM1ErrorCode.AUTH_FAILED,
        message: "Authentication failed after re-authentication attempt",
        httpStatus: 401,
        endpoint: path,
      });
    }
    if (response.status === 202) {
      const asyncId = extractAsyncId(response, path);
      releaseBody(response);
      return { status: "accepted", asyncId };
    }
    const result = await this.handleResponse<T>(
      response,
      path,
      timeoutMs,
      opts?.signal,
    );
    this.emitMutation(method, path);
    return { status: "completed", result };
  }

  public async pollAsyncOnce<T = unknown>(
    asyncId: string,
    path: string,
    method = "POST",
    opts?: RequestOptions,
  ): Promise<{ status: "working" } | { status: "completed"; result: T }> {
    const timeoutMs = opts?.timeoutMs ?? this.config.requestTimeoutMs;
    const polled = await pollAsyncHandle(
      this.asyncTx,
      asyncId,
      path,
      timeoutMs,
      opts?.signal,
    );
    if (polled.status === "working") return polled;
    const result = await this.handleResponse<T>(
      polled.response,
      path,
      timeoutMs,
      opts?.signal,
    );
    this.emitMutation(method, path);
    return { status: "completed", result };
  }

  public async cancelAsyncById(
    asyncId: string,
    path: string,
  ): Promise<boolean> {
    return cancelAsync(
      this.asyncTx,
      this.asyncTx.resolveAsyncUrl(asyncId),
      path,
    );
  }

  private async handleResponse<T>(
    response: Response,
    endpoint: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<T> {
    if (response.ok) {
      const text = await readBodyWithin(response, timeoutMs, signal, (r) =>
        r.text(),
      );
      if (response.status === 204 || !text) {
        return undefined as T;
      }
      this.logger.debug(
        { endpoint, status: response.status },
        "Request successful",
      );
      try {
        return JSON.parse(text) as T;
      } catch {
        throw new TM1Error({
          code: TM1ErrorCode.TM1_ERROR,
          message:
            `TM1 returned a non-JSON response body (status ${response.status}) for ${endpoint}. ` +
            `This usually means a proxy or gateway returned HTML/text instead of the TM1 REST API.`,
          httpStatus: response.status,
          endpoint,
        });
      }
    }

    let details: string | undefined;
    try {
      const errorBody = await readBodyWithin(response, timeoutMs, signal, (r) =>
        r.text(),
      );
      if (errorBody) {
        const parsed: unknown = JSON.parse(errorBody);
        details = odataErrorText(parsed) ?? errorBody;
      }
    } catch {
      /* ignore parse errors */
    }

    const error = classifyHttpError(response.status, endpoint, details);
    this.logger.error(
      { endpoint, status: response.status, code: error.code },
      error.message,
    );
    throw error;
  }
}
