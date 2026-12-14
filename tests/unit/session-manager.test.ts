import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { FnSpy } from "../helpers/spy-types.js";
import { SessionManager } from "../../src/session-manager.js";
import { makeTestConfig } from "../helpers/tm1-config.js";
import { mockLogger } from "../helpers/client-harness.js";

function mockFetchResponse(opts: {
  ok?: boolean;
  status?: number;
  statusText?: string;
  setCookie?: string | null;
}) {
  const headers = new Headers();
  if (opts.setCookie) {
    headers.set("set-cookie", opts.setCookie);
  }
  return {
    ok: opts.ok ?? true,
    status: opts.status ?? 200,
    statusText: opts.statusText ?? "OK",
    headers,
    json: vi.fn().mockResolvedValue({}),
    text: vi.fn().mockResolvedValue(""),
  } as unknown as Response;
}

describe("SessionManager", () => {
  let fetchSpy: FnSpy;

  beforeEach(() => {
    fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  describe("authenticate()", () => {
    it("should GET ProductVersion with Basic Auth and return session cookie", async () => {
      const sessionId = "abc123sessiontoken";
      fetchSpy.mockResolvedValueOnce(
        mockFetchResponse({
          ok: true,
          status: 200,
          setCookie: `TM1SessionId=${sessionId}; Path=/; HttpOnly`,
        }),
      );

      const sm = new SessionManager(makeTestConfig(), mockLogger);
      const cookie = await sm.authenticate();

      expect(cookie).toBe(sessionId);
      expect(fetchSpy).toHaveBeenCalledOnce();

      const [url, opts] = fetchSpy.mock.calls[0];
      expect(url).toBe(
        "https://tm1server:8010/api/v1/Configuration/ProductVersion",
      );
      expect(opts.method).toBe("GET");

      const expectedAuth = `Basic ${Buffer.from("admin:secret").toString("base64")}`;
      expect(opts.headers.Authorization).toBe(expectedAuth);
    });

    it("short-circuits to the current cookie when staleCookie was already rotated (no re-login)", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockFetchResponse({
          ok: true,
          setCookie: "TM1SessionId=fresh; Path=/",
        }),
      );
      const sm = new SessionManager(makeTestConfig(), mockLogger);
      const first = await sm.authenticate();
      expect(first).toBe("fresh");
      expect(fetchSpy).toHaveBeenCalledOnce();

      // A delayed 401 from a request still holding the old cookie asks to
      // re-auth. The session was already rotated to "fresh", so this must return
      // the fresh cookie without any logout+login (staggered-401 churn guard).
      const cookie = await sm.authenticate("old-stale-cookie");
      expect(cookie).toBe("fresh");
      expect(fetchSpy).toHaveBeenCalledOnce(); // no additional round-trip
    });

    it("performs a full re-auth when staleCookie matches the current session (genuine expiry)", async () => {
      fetchSpy
        .mockResolvedValueOnce(
          mockFetchResponse({ ok: true, setCookie: "TM1SessionId=c1; Path=/" }),
        )
        .mockResolvedValueOnce(mockFetchResponse({ ok: true })) // logout tm1.Close of c1
        .mockResolvedValueOnce(
          mockFetchResponse({ ok: true, setCookie: "TM1SessionId=c2; Path=/" }),
        );
      const sm = new SessionManager(makeTestConfig(), mockLogger);
      const first = await sm.authenticate();
      expect(first).toBe("c1");

      // staleCookie === current cookie → not rotated → real logout+login.
      const second = await sm.authenticate("c1");
      expect(second).toBe("c2");
      expect(fetchSpy).toHaveBeenCalledTimes(3);
    });

    it("should mark session as active after successful auth", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockFetchResponse({
          ok: true,
          setCookie: "TM1SessionId=sess1; Path=/",
        }),
      );

      const sm = new SessionManager(makeTestConfig(), mockLogger);
      expect(sm.isSessionActive()).toBe(false);

      await sm.authenticate();
      expect(sm.isSessionActive()).toBe(true);
    });

    it("should throw when authentication returns non-OK status", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockFetchResponse({
          ok: false,
          status: 401,
          statusText: "Unauthorized",
        }),
      );

      const sm = new SessionManager(makeTestConfig(), mockLogger);
      await expect(sm.authenticate()).rejects.toThrow(
        "Authentication failed with status 401: Unauthorized",
      );
      expect(sm.isSessionActive()).toBe(false);
    });

    it("never retries a login TM1 rejected (MaximumLoginAttempts lockout)", async () => {
      fetchSpy.mockResolvedValue(
        mockFetchResponse({
          ok: false,
          status: 401,
          statusText: "Unauthorized",
        }),
      );

      const sm = new SessionManager(makeTestConfig(), mockLogger);
      await expect(sm.authenticate()).rejects.toMatchObject({
        code: "AUTH_FAILED",
        httpStatus: 401,
      });
      await expect(sm.authenticate()).rejects.toMatchObject({
        code: "AUTH_FAILED",
      });
      await expect(sm.ensureSession()).rejects.toMatchObject({
        code: "AUTH_FAILED",
      });
      await expect(sm.keepAlive()).rejects.toMatchObject({
        code: "AUTH_FAILED",
      });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it("stops the keep-alive timer once TM1 rejects the login", async () => {
      vi.useFakeTimers();
      try {
        fetchSpy.mockResolvedValue(
          mockFetchResponse({
            ok: false,
            status: 403,
            statusText: "Forbidden",
          }),
        );
        const sm = new SessionManager(
          makeTestConfig({ keepAliveIntervalMs: 1000 }),
          mockLogger,
        );
        sm.startKeepAlive();
        await vi.advanceTimersByTimeAsync(10_000);
        expect(fetchSpy).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it("should throw when no TM1SessionId cookie in response", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockFetchResponse({ ok: true, setCookie: null }),
      );

      const sm = new SessionManager(makeTestConfig(), mockLogger);
      await expect(sm.authenticate()).rejects.toThrow(
        "no TM1SessionId cookie found",
      );
    });

    it("keeps every cookie behind a PAW gateway (TM1SessionId_<db> + paSession)", async () => {
      const gatewayLogin = mockFetchResponse({ ok: true });
      gatewayLogin.headers.append(
        "set-cookie",
        "TM1SessionId_Sales=tm1sess; Path=/; Secure; HttpOnly",
      );
      gatewayLogin.headers.append(
        "set-cookie",
        "paSession=pasess; Path=/; Secure; HttpOnly",
      );
      fetchSpy.mockResolvedValueOnce(gatewayLogin);
      fetchSpy.mockResolvedValueOnce(mockFetchResponse({ ok: true }));

      const sm = new SessionManager(makeTestConfig(), mockLogger);
      const cookie = await sm.authenticate();
      expect(sm.cookieHeader(cookie)).toBe(
        "TM1SessionId_Sales=tm1sess; paSession=pasess",
      );

      await sm.logout();
      const [, logoutOpts] = fetchSpy.mock.calls[1] as [
        string,
        { headers: Record<string, string> },
      ];
      expect(logoutOpts.headers.Cookie).toBe(
        "TM1SessionId_Sales=tm1sess; paSession=pasess",
      );
    });

    it("accepts a lone paSession cookie (PA SaaS sets no TM1SessionId)", async () => {
      const login = mockFetchResponse({ ok: true, setCookie: null });
      login.headers.append(
        "set-cookie",
        "paSession=pasess; Path=/; HttpOnly; Secure; SameSite=None",
      );
      fetchSpy.mockResolvedValueOnce(login);

      const sm = new SessionManager(makeTestConfig(), mockLogger);
      const cookie = await sm.authenticate();
      expect(sm.cookieHeader(cookie)).toBe("paSession=pasess");
    });

    it("sends only TM1SessionId to a direct TM1 even if other cookies are set", async () => {
      const login = mockFetchResponse({ ok: true });
      login.headers.append("set-cookie", "TM1SessionId=direct; Path=/api/");
      login.headers.append("set-cookie", "other=x; Path=/");
      fetchSpy.mockResolvedValueOnce(login);

      const sm = new SessionManager(makeTestConfig(), mockLogger);
      const cookie = await sm.authenticate();
      expect(cookie).toBe("direct");
      expect(sm.cookieHeader(cookie)).toBe("TM1SessionId=direct");
    });

    it("should throw on timeout", async () => {
      fetchSpy.mockImplementationOnce(
        (_url: string, opts: { signal: AbortSignal }) =>
          new Promise((_resolve, reject) => {
            opts.signal.addEventListener("abort", () => {
              const err = new DOMException(
                "The operation was aborted.",
                "AbortError",
              );
              reject(err);
            });
          }),
      );

      const sm = new SessionManager(
        makeTestConfig({ requestTimeoutMs: 50 }),
        mockLogger,
      );
      await expect(sm.authenticate()).rejects.toThrow("timed out");
    });

    it.each<[string, Partial<Parameters<typeof makeTestConfig>[0]>, string]>([
      [
        "Basic with special characters in credentials",
        { user: "user@domain", password: "p@ss:word!" },
        `Basic ${Buffer.from("user@domain:p@ss:word!").toString("base64")}`,
      ],
      [
        // Mirrors TM1py: base64("user:password:namespace") with the CAMNamespace scheme.
        "CAMNamespace when a namespace is configured",
        { user: "alice", password: "pw", namespace: "LDAP" },
        `CAMNamespace ${Buffer.from("alice:pw:LDAP").toString("base64")}`,
      ],
      [
        // Passport mode ignores user/password and namespace.
        "CAMPassport when a passport is configured",
        { user: "", password: "", camPassport: "PASSPORT_TOKEN" },
        "CAMPassport PASSPORT_TOKEN",
      ],
      [
        "passport over namespace when both are set",
        { namespace: "LDAP", camPassport: "PT" },
        "CAMPassport PT",
      ],
    ])("sends %s", async (_name, overrides, expected) => {
      fetchSpy.mockResolvedValueOnce(
        mockFetchResponse({ ok: true, setCookie: "TM1SessionId=tok; Path=/" }),
      );
      const sm = new SessionManager(makeTestConfig(overrides), mockLogger);
      await sm.authenticate();

      const [, opts] = fetchSpy.mock.calls[0];
      expect(opts.headers.Authorization).toBe(expected);
    });

    it("v12 s2s: logs in via POST /{instance}/auth/v1/session with User body", async () => {
      const config = makeTestConfig({
        baseUrl: "http://host:4444",
        user: "admin",
        version: 12,
        instance: "tm1",
        database: "db1",
        authMode: "s2s",
        clientId: "cid",
        clientSecret: "csec",
      });
      const sm = new SessionManager(config, mockLogger);
      fetchSpy.mockResolvedValue(
        mockFetchResponse({
          status: 201,
          setCookie: "TM1SessionId=jwt-abc; Path=/; HttpOnly",
        }),
      );

      const cookie = await sm.authenticate();

      expect(cookie).toBe("jwt-abc");
      const [url, init] = fetchSpy.mock.calls[0];
      expect(url).toBe("http://host:4444/tm1/auth/v1/session");
      expect(init.method).toBe("POST");
      expect(init.body).toBe(JSON.stringify({ User: "admin" }));
      expect(init.headers.Authorization).toBe(
        "Basic " + Buffer.from("cid:csec").toString("base64"),
      );
    });

    it("v12 keepAlive targets the database-rooted ActiveSession", async () => {
      const config = makeTestConfig({
        baseUrl: "http://host:4444",
        version: 12,
        instance: "tm1",
        database: "db1",
        authMode: "s2s",
        clientId: "c",
        clientSecret: "s",
      });
      const sm = new SessionManager(config, mockLogger);
      fetchSpy.mockResolvedValue(
        mockFetchResponse({
          status: 201,
          setCookie: "TM1SessionId=jwt; Path=/",
        }),
      );
      await sm.authenticate();
      fetchSpy.mockResolvedValue(mockFetchResponse({ ok: true, status: 200 }));
      await sm.keepAlive();
      const lastUrl = fetchSpy.mock.calls.at(-1)![0];
      expect(lastUrl).toBe(
        "http://host:4444/tm1/api/v1/Databases('db1')/ActiveSession",
      );
    });
  });

  describe("concurrent re-auth dedup (regression)", () => {
    it("dedupes concurrent authenticate() calls into a single login", async () => {
      // Two requests whose sessions expire at once both re-auth via the HTTP
      // 401 handler. They must share one login, not open two sessions and
      // clobber each other's cookie.
      fetchSpy.mockResolvedValue(
        mockFetchResponse({ ok: true, setCookie: "TM1SessionId=tok; Path=/" }),
      );

      const sm = new SessionManager(makeTestConfig(), mockLogger);
      const [a, b] = await Promise.all([sm.authenticate(), sm.authenticate()]);

      expect(a).toBe(b);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe("re-auth and logout ordering (regression)", () => {
    it("re-auth with an existing cookie sends one tm1.Close then logs in (no self-await deadlock)", async () => {
      fetchSpy
        .mockResolvedValueOnce(
          mockFetchResponse({ ok: true, setCookie: "TM1SessionId=c1; Path=/" }),
        )
        .mockResolvedValueOnce(mockFetchResponse({ ok: true })) // tm1.Close of c1
        .mockResolvedValueOnce(
          mockFetchResponse({ ok: true, setCookie: "TM1SessionId=c2; Path=/" }),
        );

      const sm = new SessionManager(makeTestConfig(), mockLogger);
      await sm.authenticate();
      const second = await sm.authenticate("c1");

      expect(second).toBe("c2");
      expect(fetchSpy).toHaveBeenCalledTimes(3);
      const [closeUrl, closeOpts] = fetchSpy.mock.calls[1] as [
        string,
        { method: string; body: string; headers: Record<string, string> },
      ];
      expect(closeUrl).toBe(
        "https://tm1server:8010/api/v1/ActiveSession/tm1.Close",
      );
      expect(closeOpts.method).toBe("POST");
      expect(closeOpts.body).toBe("{}");
      expect(closeOpts.headers["Content-Type"]).toBe("application/json");
      expect(closeOpts.headers.Cookie).toBe("TM1SessionId=c1");
    });

    it("logout() during an in-flight login waits for it and deletes the new session", async () => {
      let resolveLogin!: (res: Response) => void;
      const heldLogin = new Promise<Response>((resolve) => {
        resolveLogin = resolve;
      });
      fetchSpy
        .mockImplementationOnce(() => heldLogin)
        .mockResolvedValueOnce(mockFetchResponse({ ok: true })); // tm1.Close

      const sm = new SessionManager(makeTestConfig(), mockLogger);
      const authPromise = sm.authenticate();
      const logoutPromise = sm.logout();

      resolveLogin(
        mockFetchResponse({ ok: true, setCookie: "TM1SessionId=late; Path=/" }),
      );
      await Promise.all([authPromise, logoutPromise]);

      expect(fetchSpy).toHaveBeenCalledTimes(2);
      const [closeUrl, closeOpts] = fetchSpy.mock.calls[1] as [
        string,
        { method: string; headers: Record<string, string> },
      ];
      // DELETE /ActiveSession is refused by TM1 and leaves the session open.
      expect(closeUrl).toBe(
        "https://tm1server:8010/api/v1/ActiveSession/tm1.Close",
      );
      expect(closeOpts.method).toBe("POST");
      expect(closeOpts.headers.Cookie).toBe("TM1SessionId=late");
      expect(sm.isSessionActive()).toBe(false);
    });
  });

  describe("logout() outcome", () => {
    it("logs a warning and still clears the session when TM1 refuses tm1.Close", async () => {
      fetchSpy
        .mockResolvedValueOnce(
          mockFetchResponse({
            ok: true,
            setCookie: "TM1SessionId=tok; Path=/",
          }),
        )
        .mockResolvedValueOnce(
          mockFetchResponse({
            ok: false,
            status: 400,
            statusText: "Bad Request",
          }),
        );
      const sm = new SessionManager(makeTestConfig(), mockLogger);
      await sm.authenticate();
      vi.mocked(mockLogger.warn).mockClear();
      vi.mocked(mockLogger.info).mockClear();

      await expect(sm.logout()).resolves.toBeUndefined();

      expect(mockLogger.warn).toHaveBeenCalledWith(
        { status: 400 },
        expect.stringContaining("refused the logout"),
      );
      expect(mockLogger.info).not.toHaveBeenCalledWith("Logged out from TM1");
      expect(sm.isSessionActive()).toBe(false);
    });

    it("stays silent when the session is already gone (401)", async () => {
      fetchSpy
        .mockResolvedValueOnce(
          mockFetchResponse({
            ok: true,
            setCookie: "TM1SessionId=tok; Path=/",
          }),
        )
        .mockResolvedValueOnce(
          mockFetchResponse({
            ok: false,
            status: 401,
            statusText: "Unauthorized",
          }),
        );
      const sm = new SessionManager(makeTestConfig(), mockLogger);
      await sm.authenticate();
      vi.mocked(mockLogger.warn).mockClear();
      vi.mocked(mockLogger.info).mockClear();

      await sm.logout();

      expect(mockLogger.warn).not.toHaveBeenCalled();
      expect(mockLogger.info).toHaveBeenCalledWith("Logged out from TM1");
      expect(sm.isSessionActive()).toBe(false);
    });
  });

  describe("keepAlive()", () => {
    it("clears the session cookie on keep-alive timeout to force re-auth", async () => {
      // Initial auth succeeds.
      fetchSpy.mockResolvedValueOnce(
        mockFetchResponse({
          ok: true,
          setCookie: "TM1SessionId=sess1; Path=/",
        }),
      );
      // Keep-alive hangs until its timeout aborts the request.
      fetchSpy.mockImplementationOnce(
        (_url: string, opts: { signal: AbortSignal }) =>
          new Promise((_resolve, reject) => {
            opts.signal.addEventListener("abort", () => {
              reject(new DOMException("The operation aborted.", "AbortError"));
            });
          }),
      );

      const sm = new SessionManager(
        makeTestConfig({ requestTimeoutMs: 50 }),
        mockLogger,
      );
      await sm.authenticate();
      expect(sm.isSessionActive()).toBe(true);

      // Timeout is swallowed (returns normally) but the cookie must be cleared.
      await sm.keepAlive();
      expect(sm.isSessionActive()).toBe(false);
    });

    it("does not clear a rotated session cookie when a stale keep-alive times out", async () => {
      // Initial auth -> sess1.
      fetchSpy.mockResolvedValueOnce(
        mockFetchResponse({
          ok: true,
          setCookie: "TM1SessionId=sess1; Path=/",
        }),
      );

      let abortKeepAlive!: () => void;
      // Keep-alive with sess1 hangs until we trigger its timeout abort.
      fetchSpy.mockImplementationOnce(
        (_url: string, opts: { signal: AbortSignal }) =>
          new Promise((_resolve, reject) => {
            opts.signal.addEventListener("abort", () => {
              reject(new DOMException("The operation aborted.", "AbortError"));
            });
            abortKeepAlive = () => {
              /* resolved by withTimeout timer */
            };
            void abortKeepAlive;
          }),
      );
      // Concurrent re-auth: logout old session + login -> sess2.
      fetchSpy.mockResolvedValueOnce(
        mockFetchResponse({ ok: true, status: 204 }),
      );
      fetchSpy.mockResolvedValueOnce(
        mockFetchResponse({
          ok: true,
          setCookie: "TM1SessionId=sess2; Path=/",
        }),
      );

      const sm = new SessionManager(
        makeTestConfig({ requestTimeoutMs: 50 }),
        mockLogger,
      );
      await sm.authenticate();

      const kaPromise = sm.keepAlive();
      // Rotate the session while keep-alive is in flight.
      const rotated = await sm.authenticate("sess1");
      expect(rotated).toBe("sess2");

      // Wait for keep-alive's 50ms timeout to fire; sess2 must remain active.
      await kaPromise;
      expect(sm.isSessionActive()).toBe(true);
      await expect(sm.ensureSession()).resolves.toBe("sess2");
    });

    it("should GET /api/v1/ActiveSession with session cookie", async () => {
      // First authenticate
      fetchSpy.mockResolvedValueOnce(
        mockFetchResponse({
          ok: true,
          setCookie: "TM1SessionId=sess1; Path=/",
        }),
      );
      // Then keep-alive
      fetchSpy.mockResolvedValueOnce(
        mockFetchResponse({ ok: true, status: 200 }),
      );

      const sm = new SessionManager(makeTestConfig(), mockLogger);
      await sm.authenticate();
      await sm.keepAlive();

      expect(fetchSpy).toHaveBeenCalledTimes(2);
      const [url, opts] = fetchSpy.mock.calls[1];
      expect(url).toBe("https://tm1server:8010/api/v1/ActiveSession");
      expect(opts.method).toBe("GET");
      expect(opts.headers.Cookie).toBe("TM1SessionId=sess1");
    });

    it("should re-authenticate when keep-alive returns 401", async () => {
      // Initial auth
      fetchSpy.mockResolvedValueOnce(
        mockFetchResponse({
          ok: true,
          setCookie: "TM1SessionId=old; Path=/",
        }),
      );
      // Keep-alive returns 401
      fetchSpy.mockResolvedValueOnce(
        mockFetchResponse({
          ok: false,
          status: 401,
          statusText: "Unauthorized",
        }),
      );
      // Re-auth flow: doAuthenticate logs out the (now-dead) "old" session
      // first — a best-effort tm1.Close — then performs the fresh login. The
      // keep-alive path no longer nulls the cookie before re-auth so that a
      // concurrent rotation isn't clobbered (staggered-401 churn fix), which is
      // why the logout round-trip is now observable here.
      fetchSpy.mockResolvedValueOnce(
        mockFetchResponse({ ok: true }), // logout tm1.Close
      );
      fetchSpy.mockResolvedValueOnce(
        mockFetchResponse({
          ok: true,
          setCookie: "TM1SessionId=new; Path=/",
        }),
      );

      const sm = new SessionManager(makeTestConfig(), mockLogger);
      await sm.authenticate();
      await sm.keepAlive();

      expect(fetchSpy).toHaveBeenCalledTimes(4);
      expect(sm.isSessionActive()).toBe(true);
    });

    it("should authenticate if no session exists when keepAlive is called", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockFetchResponse({
          ok: true,
          setCookie: "TM1SessionId=fresh; Path=/",
        }),
      );

      const sm = new SessionManager(makeTestConfig(), mockLogger);
      await sm.keepAlive();

      expect(fetchSpy).toHaveBeenCalledOnce();
      expect(sm.isSessionActive()).toBe(true);
    });

    it("should throw on non-401 error status", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockFetchResponse({
          ok: true,
          setCookie: "TM1SessionId=sess1; Path=/",
        }),
      );
      fetchSpy.mockResolvedValueOnce(
        mockFetchResponse({
          ok: false,
          status: 500,
          statusText: "Internal Server Error",
        }),
      );

      const sm = new SessionManager(makeTestConfig(), mockLogger);
      await sm.authenticate();
      await expect(sm.keepAlive()).rejects.toThrow(
        "Keep-alive failed with status 500",
      );
    });
  });

  describe("startKeepAlive() / stopKeepAlive()", () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it("runs keep-alive at the configured interval, once, and stops on stop", async () => {
      fetchSpy.mockResolvedValue(
        mockFetchResponse({
          ok: true,
          setCookie: "TM1SessionId=sess1; Path=/",
        }),
      );
      const sm = new SessionManager(
        makeTestConfig({ keepAliveIntervalMs: 1000 }),
        mockLogger,
      );
      await sm.authenticate();

      sm.startKeepAlive();
      sm.startKeepAlive(); // second call must not start a duplicate timer
      await vi.advanceTimersByTimeAsync(1000);
      // Auth call + exactly one keep-alive
      expect(fetchSpy.mock.calls.length).toBe(2);

      sm.stopKeepAlive();
      const callsBefore = fetchSpy.mock.calls.length;
      await vi.advanceTimersByTimeAsync(5000);
      expect(fetchSpy.mock.calls.length).toBe(callsBefore);
    });
  });
});
