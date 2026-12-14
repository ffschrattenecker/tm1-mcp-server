import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { FnSpy } from "../helpers/spy-types.js";
import { TM1HttpClient } from "../../src/tm1-client/http.js";
import { SessionManager } from "../../src/session-manager.js";
import { baseTestConfig } from "../helpers/tm1-config.js";
import { mockLogger } from "../helpers/client-harness.js";

function setup(
  answer: (
    url: string,
    init: RequestInit,
    n: number,
  ) => Response | Promise<Response>,
) {
  const cfg = { ...baseTestConfig, requestTimeoutMs: 30_000 };
  const sm = new SessionManager(cfg, mockLogger);
  vi.spyOn(sm, "ensureSession").mockResolvedValue("cookie-1");
  const authSpy = vi.spyOn(sm, "authenticate").mockResolvedValue("cookie-2");

  const calls: Array<{ method: string; url: string; cookie: string }> = [];
  const fetchSpy: FnSpy = vi.fn(
    async (url: string, init: RequestInit): Promise<Response> => {
      const cookie = (init.headers as Record<string, string>)?.Cookie ?? "";
      const path = String(url).replace(/^https?:\/\/[^/]+/, "");
      calls.push({ method: init.method ?? "GET", url: path, cookie });
      return answer(path, init, calls.length);
    },
  );
  vi.stubGlobal("fetch", fetchSpy);
  return { client: new TM1HttpClient(cfg, sm, mockLogger), calls, authSpy };
}

function make429(headers?: Record<string, string>): {
  res: Response;
  cancelSpy: ReturnType<typeof vi.fn>;
} {
  const cancelSpy = vi.fn().mockResolvedValue(undefined);
  const res = new Response(
    JSON.stringify({ error: { message: "Too many requests" } }),
    headers ? { status: 429, headers } : { status: 429 },
  );
  Object.defineProperty(res, "body", {
    value: { cancel: cancelSpy },
    configurable: true,
  });
  return { res, cancelSpy };
}

describe("TM1HttpClient 429 throttle retries", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("retries 429 on GET and POST and cancels intermediate response bodies", async () => {
    const cancelSpies: Array<ReturnType<typeof vi.fn>> = [];
    const { client, calls } = setup((_url, _init, n) => {
      if (n === 1 || n === 3) {
        const { res, cancelSpy } = make429({ "Retry-After": "0" });
        cancelSpies.push(cancelSpy);
        return res;
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    const getPromise = client.request<{ ok: boolean }>("GET", "/api/v1/Cubes");
    await vi.runAllTimersAsync();
    await expect(getPromise).resolves.toEqual({ ok: true });

    const postPromise = client.request<{ ok: boolean }>(
      "POST",
      "/api/v1/Cubes('Sales')/tm1.Update",
      { Value: 1 },
    );
    await vi.runAllTimersAsync();
    await expect(postPromise).resolves.toEqual({ ok: true });

    expect(calls).toHaveLength(4);
    expect(cancelSpies).toHaveLength(2);
    expect(cancelSpies[0]).toHaveBeenCalledTimes(1);
    expect(cancelSpies[1]).toHaveBeenCalledTimes(1);
  });

  it("honors Retry-After header and caps delay at 10_000ms", async () => {
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    const { client } = setup((_url, _init, n) => {
      if (n === 1) {
        return make429({ "Retry-After": "2" }).res;
      }
      if (n === 2) {
        return make429({ "Retry-After": "60" }).res;
      }
      return new Response(JSON.stringify({ value: [] }), { status: 200 });
    });

    const p = client.request("GET", "/api/v1/Dimensions");
    await vi.runAllTimersAsync();
    await p;

    const sleepDelays = setTimeoutSpy.mock.calls
      .map((c) => c[1])
      .filter(
        (ms): ms is number =>
          typeof ms === "number" && ms >= 2000 && ms < 30_000,
      );
    expect(sleepDelays).toContain(2000);
    expect(sleepDelays).toContain(10_000);
    expect(sleepDelays.some((ms) => ms > 10_000)).toBe(false);
  });

  it("exhausts after 5 retries and throws TM1Error(429) with actionable hint", async () => {
    const { client, calls } = setup(
      () =>
        new Response(JSON.stringify({ error: { message: "Rate limit" } }), {
          status: 429,
          headers: { "Retry-After": "1" },
        }),
    );

    const p = client.request(
      "POST",
      "/api/v1/Processes('LoadSales')/tm1.Execute",
    );
    const caught = p.catch((e: unknown) => e);
    await vi.runAllTimersAsync();
    const err = await caught;

    // 1 initial attempt + 5 retries = 6 total calls
    expect(calls).toHaveLength(6);
    expect(err).toMatchObject({
      code: "TM1_ERROR",
      httpStatus: 429,
      message: "Rate limit",
      hint: expect.stringMatching(/5 retries.*did not apply/),
    });
  });

  it("aborts immediately when AbortSignal fires during 429 backoff", async () => {
    const ac = new AbortController();
    const { client, calls } = setup(() => make429({ "Retry-After": "5" }).res);

    const p = client.request("GET", "/api/v1/Cubes", undefined, {
      signal: ac.signal,
    });
    const caught = p.catch((e: unknown) => e);

    // Let the first 429 land and enter abortableSleep(5000)
    await vi.advanceTimersByTimeAsync(100);
    ac.abort(new DOMException("Cancelled by user", "AbortError"));

    const err = await caught;
    expect(err).toBeInstanceOf(DOMException);
    expect((err as DOMException).name).toBe("AbortError");
    expect(calls).toHaveLength(1);
  });

  it("shares the 5-retry throttle budget across a 401 re-auth", async () => {
    const { client, calls, authSpy } = setup((_url, _init, n) => {
      // Calls 1-3: 429 (3 retries used)
      if (n <= 3) return make429({ "Retry-After": "1" }).res;
      // Call 4: 401 triggers re-auth
      if (n === 4) return new Response(null, { status: 401 });
      // Calls 5-6: 429 (2 more retries used = 5 total)
      if (n <= 6) return make429({ "Retry-After": "1" }).res;
      // Call 7: 6th 429 is NOT retried because shared budget of 5 is exhausted
      return new Response(
        JSON.stringify({ error: { message: "Still throttled" } }),
        { status: 429 },
      );
    });

    const p = client.request("GET", "/api/v1/Cubes");
    const caught = p.catch((e: unknown) => e);
    await vi.runAllTimersAsync();
    const err = await caught;

    expect(authSpy).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(7);
    expect(err).toMatchObject({
      code: "TM1_ERROR",
      httpStatus: 429,
      message: "Still throttled",
    });
  });
});
