import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { loadConfig, type TM1Config } from "../../src/config.js";
import { ConnectionRegistry } from "../../src/connections.js";
import { runLoginCli } from "../../src/login-cli.js";
import { chunkedStore } from "../../src/secrets.js";
import { SessionManager } from "../../src/session-manager.js";
import { createConnectionProfile } from "../../src/tm1-client/connection/profile.js";
import { TM1ErrorCode } from "../../src/types.js";
import { baseTestConfig } from "../helpers/tm1-config.js";
import { MemorySecretStore } from "../helpers/memory-secret-store.js";
import type { FnSpy } from "../helpers/spy-types.js";

const TOKEN_ENV = {
  TM1_BASE_URL: "https://tm1.example:12345",
  TM1_SECRETS: "keychain",
  TM1_CAM_URL: "https://cognos.example:9300/",
  TM1_CAM_NAMESPACE: "NS",
  TM1_CAM_TOKEN_FIELD: "AccessTokenParam",
  TM1_ENTRA_TENANT: "tenant-id",
  TM1_ENTRA_CLIENT_ID: "client-id",
  TM1_ENTRA_SCOPE: "api://app/Scope",
};

const ENTRA_TOKEN =
  "https://login.microsoftonline.com/tenant-id/oauth2/v2.0/token";
const CAM_SESSION = "https://cognos.example:9300/api/v1/session";
const TM1_LOGIN =
  "https://tm1.example:12345/api/v1/Configuration/ProductVersion";

function json(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

const entraOk = (refresh = "rt-2", expiresIn = 3600) =>
  json({ access_token: "at-1", refresh_token: refresh, expires_in: expiresIn });
const camOk = (passport = "pp-1") =>
  new Response("{}", {
    status: 201,
    headers: { "Set-Cookie": `cam_passport=${passport}; Path=/; Secure` },
  });
const tm1Ok = () =>
  new Response(JSON.stringify({ value: "11.8" }), {
    status: 200,
    headers: { "Set-Cookie": "TM1SessionId=sess-1; Path=/api/; HttpOnly" },
  });

function tokenConfig(extra: NodeJS.ProcessEnv = {}): TM1Config {
  return loadConfig({
    ...TOKEN_ENV,
    TM1_ENTRA_REFRESH_TOKEN: "rt-1",
    ...extra,
  });
}

const silent = pino({ level: "silent" });

describe("token login config", () => {
  it("TM1_CAM_URL selects it; TM1_USER and TM1_PASSWORD are not required", () => {
    const config = tokenConfig();
    expect(config.camToken).toEqual({
      camUrl: "https://cognos.example:9300",
      namespace: "NS",
      tokenField: "AccessTokenParam",
      tenant: "tenant-id",
      clientId: "client-id",
      scope: "api://app/Scope",
      refreshToken: "rt-1",
    });
  });

  it("names every missing key", () => {
    const { TM1_CAM_NAMESPACE: _a, TM1_ENTRA_SCOPE: _b, ...env } = TOKEN_ENV;
    expect(() => loadConfig(env)).toThrow(
      /requires: TM1_CAM_NAMESPACE, TM1_ENTRA_SCOPE/,
    );
  });

  it.each(["TM1_CAM_PASSPORT", "TM1_NAMESPACE"])(
    "refuses %s alongside it",
    (key) => {
      expect(() => tokenConfig({ [key]: "x" })).toThrow(
        new RegExp(`remove ${key}`),
      );
    },
  );

  it("requires the keychain", () => {
    expect(() => tokenConfig({ TM1_SECRETS: "" })).toThrow(
      /TM1_SECRETS=keychain/,
    );
  });

  it("is v11 only", () => {
    expect(() => tokenConfig({ TM1_VERSION: "12" })).toThrow(/v11 only/);
  });

  it("loads without a refresh token (the login says to run `login`)", () => {
    expect(loadConfig(TOKEN_ENV).camToken?.refreshToken).toBeUndefined();
  });
});

describe("chunkedStore", () => {
  function rawMap() {
    const map = new Map<string, string>();
    const store = chunkedStore((account) => ({
      getPassword: () => map.get(account) ?? null,
      setPassword: (v: string) => void map.set(account, v),
      deletePassword: () => map.delete(account),
    }));
    return { map, store };
  }

  it("stores a short value in one entry, unchanged", () => {
    const { map, store } = rawMap();
    store.set("c", "TM1_PASSWORD", "secret");
    expect([...map]).toEqual([["c/TM1_PASSWORD", "secret"]]);
    expect(store.get("c", "TM1_PASSWORD")).toBe("secret");
  });

  it("splits a long value and reads it back", () => {
    const { map, store } = rawMap();
    const long = "a".repeat(1000) + "b".repeat(1000) + "c".repeat(500);
    store.set("c", "TM1_ENTRA_REFRESH_TOKEN", long);
    expect(map.size).toBe(4);
    expect([...map.values()].every((v) => v.length <= 1000)).toBe(true);
    expect(store.get("c", "TM1_ENTRA_REFRESH_TOKEN")).toBe(long);
  });

  it("drops stale parts when a long value is replaced or deleted", () => {
    const { map, store } = rawMap();
    store.set("c", "TM1_ENTRA_REFRESH_TOKEN", "x".repeat(2500));
    store.set("c", "TM1_ENTRA_REFRESH_TOKEN", "y".repeat(1500));
    expect(map.size).toBe(3);
    store.set("c", "TM1_ENTRA_REFRESH_TOKEN", "short");
    expect(map.size).toBe(1);
    store.set("c", "TM1_ENTRA_REFRESH_TOKEN", "z".repeat(1500));
    expect(store.delete("c", "TM1_ENTRA_REFRESH_TOKEN")).toBe(true);
    expect(map.size).toBe(0);
  });
});

describe("token login session", () => {
  let fetchSpy: FnSpy;

  beforeEach(() => {
    fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const urls = () => fetchSpy.mock.calls.map((c) => String(c[0]));

  it("refreshes the token, gets a passport and logs in with it", async () => {
    fetchSpy
      .mockResolvedValueOnce(entraOk())
      .mockResolvedValueOnce(camOk())
      .mockResolvedValueOnce(tm1Ok());
    const sink = vi.fn();
    const sm = new SessionManager(tokenConfig(), silent, {
      onRefreshToken: sink,
    });

    await expect(sm.authenticate()).resolves.toBe("sess-1");

    expect(urls()).toEqual([ENTRA_TOKEN, CAM_SESSION, TM1_LOGIN]);
    const entraBody = new URLSearchParams(fetchSpy.mock.calls[0][1].body);
    expect(entraBody.get("grant_type")).toBe("refresh_token");
    expect(entraBody.get("refresh_token")).toBe("rt-1");
    expect(entraBody.get("scope")).toBe("api://app/Scope offline_access");
    const camInit = fetchSpy.mock.calls[1][1];
    expect(camInit.method).toBe("PUT");
    expect(JSON.parse(camInit.body)).toEqual({
      parameters: [
        { name: "CAMNamespace", value: "NS" },
        { name: "AccessTokenParam", value: "at-1" },
      ],
    });
    expect(fetchSpy.mock.calls[2][1].headers.Authorization).toBe(
      "CAMPassport pp-1",
    );
    expect(sink).toHaveBeenCalledWith("rt-2", "rt-1");
  });

  it("re-auth reuses a live access token and mints a new passport", async () => {
    fetchSpy
      .mockResolvedValueOnce(entraOk())
      .mockResolvedValueOnce(camOk("pp-1"))
      .mockResolvedValueOnce(tm1Ok())
      .mockResolvedValueOnce(new Response(null, { status: 204 })) // logout
      .mockResolvedValueOnce(camOk("pp-2"))
      .mockResolvedValueOnce(tm1Ok());
    const sm = new SessionManager(tokenConfig(), silent);
    await sm.authenticate();
    await sm.authenticate("sess-1");
    expect(urls().filter((u) => u === ENTRA_TOKEN)).toHaveLength(1);
    expect(fetchSpy.mock.calls[5][1].headers.Authorization).toBe(
      "CAMPassport pp-2",
    );
  });

  it("refreshes again once the access token is near expiry", async () => {
    fetchSpy
      .mockResolvedValueOnce(entraOk("rt-2", 120))
      .mockResolvedValueOnce(camOk())
      .mockResolvedValueOnce(tm1Ok())
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(entraOk("rt-3"))
      .mockResolvedValueOnce(camOk())
      .mockResolvedValueOnce(tm1Ok());
    const sink = vi.fn();
    const sm = new SessionManager(tokenConfig(), silent, {
      onRefreshToken: sink,
    });
    await sm.authenticate();
    await sm.authenticate("sess-1");
    expect(urls().filter((u) => u === ENTRA_TOKEN)).toHaveLength(2);
    expect(
      new URLSearchParams(fetchSpy.mock.calls[4][1].body).get("refresh_token"),
    ).toBe("rt-2");
    expect(sink).toHaveBeenLastCalledWith("rt-3", "rt-2");
  });

  it("latches when Entra refuses the refresh token", async () => {
    fetchSpy.mockResolvedValue(
      json(
        {
          error: "invalid_grant",
          error_description: "AADSTS700082: expired\nTrace",
        },
        400,
      ),
    );
    const sm = new SessionManager(tokenConfig(), silent);
    const first = await sm.authenticate().catch((e: unknown) => e);
    expect(first).toMatchObject({ code: TM1ErrorCode.AUTH_FAILED });
    expect(String((first as Error).message)).toContain("AADSTS700082: expired");
    await expect(sm.authenticate()).rejects.toBe(first);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(sm.isLoginRejected()).toBe(true);
  });

  it("latches without a request when no sign-in is stored", async () => {
    const sm = new SessionManager(loadConfig(TOKEN_ENV), silent);
    await expect(sm.authenticate()).rejects.toMatchObject({
      code: TM1ErrorCode.AUTH_FAILED,
      message: expect.stringMatching(/No sign-in stored/),
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("latches when CAM refuses the token", async () => {
    fetchSpy
      .mockResolvedValueOnce(entraOk())
      .mockResolvedValueOnce(
        new Response("<html>denied</html>", { status: 441 }),
      );
    const sm = new SessionManager(tokenConfig(), silent);
    await expect(sm.authenticate()).rejects.toMatchObject({
      code: TM1ErrorCode.AUTH_FAILED,
      message: expect.stringMatching(/"NS".*441: denied/),
    });
    expect(sm.isLoginRejected()).toBe(true);
  });

  it("does not latch on a CAM outage", async () => {
    fetchSpy
      .mockResolvedValueOnce(entraOk())
      .mockResolvedValueOnce(new Response("down", { status: 503 }))
      .mockResolvedValueOnce(camOk())
      .mockResolvedValueOnce(tm1Ok());
    const sm = new SessionManager(tokenConfig(), silent);
    await expect(sm.authenticate()).rejects.toThrow(/503/);
    expect(sm.isLoginRejected()).toBe(false);
    await expect(sm.authenticate()).resolves.toBe("sess-1");
  });
});

describe("token login in the registry", () => {
  let dir: string;
  let fetchSpy: FnSpy;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tm1-camtoken-"));
    mkdirSync(join(dir, "sso"));
    writeFileSync(
      join(dir, "sso", ".env"),
      Object.entries(TOKEN_ENV)
        .map(([k, v]) => `${k}=${v}`)
        .join("\n"),
    );
    fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function connect(store: MemorySecretStore) {
    fetchSpy
      .mockResolvedValueOnce(entraOk("rt-2"))
      .mockResolvedValueOnce(camOk())
      .mockResolvedValue(tm1Ok());
    const registry = ConnectionRegistry.fromEnvironment(
      { TM1_CONNECTIONS_DIR: dir },
      silent,
      { secretStore: store },
    );
    await registry.get("sso");
    await vi.waitFor(() => expect(store.reads).toBeGreaterThan(0));
    return registry;
  }

  it("saves the rotated refresh token to the keychain", async () => {
    const store = new MemorySecretStore();
    store.set("sso", "TM1_ENTRA_REFRESH_TOKEN", "rt-1");
    await connect(store);
    await vi.waitFor(() =>
      expect(store.get("sso", "TM1_ENTRA_REFRESH_TOKEN")).toBe("rt-2"),
    );
  });

  it("keeps a sign-in `login` stored meanwhile", async () => {
    const store = new MemorySecretStore();
    store.set("sso", "TM1_ENTRA_REFRESH_TOKEN", "rt-1");
    const realGet = store.get.bind(store);
    let firstRead = true;
    vi.spyOn(store, "get").mockImplementation((c, k) => {
      // The registry's own read sees rt-1; by the save, `login` wrote rt-new.
      if (k === "TM1_ENTRA_REFRESH_TOKEN" && !firstRead) return "rt-new";
      if (k === "TM1_ENTRA_REFRESH_TOKEN") firstRead = false;
      return realGet(c, k);
    });
    const setSpy = vi.spyOn(store, "set");
    await connect(store);
    await new Promise((r) => setTimeout(r, 10));
    expect(setSpy).not.toHaveBeenCalled();
  });

  it("does not read its own rotation as changed credentials", async () => {
    const store = new MemorySecretStore();
    store.set("sso", "TM1_ENTRA_REFRESH_TOKEN", "rt-1");
    fetchSpy
      .mockResolvedValueOnce(entraOk("rt-2"))
      .mockResolvedValueOnce(new Response("denied", { status: 441 }));
    const registry = ConnectionRegistry.fromEnvironment(
      { TM1_CONNECTIONS_DIR: dir },
      silent,
      { secretStore: store },
    );
    const first = await registry.get("sso");
    expect(first.loginRejected).toBe(true);
    await vi.waitFor(() =>
      expect(store.get("sso", "TM1_ENTRA_REFRESH_TOKEN")).toBe("rt-2"),
    );
    await new Promise((r) => setTimeout(r, 10));
    const calls = fetchSpy.mock.calls.length;
    // A reload would log in again with rt-2: one more refused login.
    await expect(registry.get("sso")).resolves.toBe(first);
    expect(fetchSpy.mock.calls.length).toBe(calls);
  });
});

describe("login command", () => {
  let dir: string;
  const lines: string[] = [];
  const io = {
    out: (l: string) => void lines.push(l),
    err: (l: string) => void lines.push(l),
  };

  beforeEach(() => {
    lines.length = 0;
    dir = mkdtempSync(join(tmpdir(), "tm1-login-"));
    mkdirSync(join(dir, "sso"));
    writeFileSync(
      join(dir, "sso", ".env"),
      Object.entries(TOKEN_ENV)
        .map(([k, v]) => `${k}=${v}`)
        .join("\n"),
    );
    mkdirSync(join(dir, "plain"));
    writeFileSync(
      join(dir, "plain", ".env"),
      "TM1_BASE_URL=https://x\nTM1_USER=u\nTM1_PASSWORD=p\n",
    );
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const env = () => ({ TM1_CONNECTIONS_DIR: dir });
  const signIn = vi.fn(async () => ({
    accessToken: "at",
    expiresAt: Date.now() + 3600_000,
    refreshToken: "rt-login",
  }));

  const TM1_ACTIVE_USER =
    "https://tm1.example:12345/api/v1/ActiveUser?$select=Name,FriendlyName";
  const TM1_CLOSE = "https://tm1.example:12345/api/v1/ActiveSession/tm1.Close";

  // Answers each request by URL; `answers` overrides the happy path.
  function stubServers(answers: Record<string, () => Response> = {}): FnSpy {
    const routes: Record<string, () => Response> = {
      [CAM_SESSION]: () => camOk("pp-login"),
      [TM1_LOGIN]: tm1Ok,
      [TM1_ACTIVE_USER]: () =>
        json({ Name: "NS:someone", FriendlyName: "Some One" }),
      [TM1_CLOSE]: () => new Response(null, { status: 204 }),
      ...answers,
    };
    const spy: FnSpy = vi.fn(async (url: unknown) => {
      const route = routes[String(url)];
      if (!route) throw new Error(`unexpected fetch ${String(url)}`);
      return route();
    });
    vi.stubGlobal("fetch", spy);
    return spy;
  }

  afterEach(() => vi.unstubAllGlobals());

  it("stores the refresh token and names the TM1 user", async () => {
    const fetchSpy = stubServers();
    const store = new MemorySecretStore();
    const code = await runLoginCli(["sso"], env(), io, { store, signIn });
    expect(code).toBe(0);
    expect(store.get("sso", "TM1_ENTRA_REFRESH_TOKEN")).toBe("rt-login");
    expect(lines.join("\n")).toContain(
      "logs this connection in as NS:someone (Some One)",
    );
    expect(lines.join("\n")).not.toContain("rt-login");
    const calls = fetchSpy.mock.calls.map((c) => String(c[0]));
    expect(calls).toEqual([CAM_SESSION, TM1_LOGIN, TM1_ACTIVE_USER, TM1_CLOSE]);
    expect(fetchSpy.mock.calls[1][1].headers.Authorization).toBe(
      "CAMPassport pp-login",
    );
  });

  it("stores nothing when CAM refuses the token", async () => {
    const fetchSpy = stubServers({
      [CAM_SESSION]: () => new Response("{}", { status: 441 }),
    });
    const store = new MemorySecretStore();
    const code = await runLoginCli(["sso"], env(), io, { store, signIn });
    expect(code).toBe(1);
    expect(store.entries.size).toBe(0);
    expect(lines.join("\n")).toMatch(/CAM refused the token; nothing stored/);
    expect(fetchSpy.mock.calls.map((c) => String(c[0]))).toEqual([CAM_SESSION]);
  });

  it("keeps the refresh token when the TM1 check fails", async () => {
    stubServers({
      [TM1_LOGIN]: () => new Response("{}", { status: 401 }),
    });
    const store = new MemorySecretStore();
    const code = await runLoginCli(["sso"], env(), io, { store, signIn });
    expect(code).toBe(1);
    expect(store.get("sso", "TM1_ENTRA_REFRESH_TOKEN")).toBe("rt-login");
    expect(lines.join("\n")).toMatch(/TM1 check failed: .*401/);
  });

  it("refuses a connection without the token login", async () => {
    const code = await runLoginCli(["plain"], env(), io, {
      store: new MemorySecretStore(),
      signIn,
    });
    expect(code).toBe(2);
    expect(lines.join("\n")).toMatch(/does not use the token login/);
  });
});

describe("authMode and rejectionHint", () => {
  const fixCredentials = /^fix the credentials \(secrets set\)/;
  const cam = {
    camUrl: "https://cam",
    namespace: "NS",
    tokenField: "T",
    tenant: "t",
    clientId: "c",
    scope: "s",
  };
  const v12 = { version: 12, instance: "tm1", database: "db1" } as const;

  it.each<[Partial<TM1Config>, string, RegExp]>([
    [{}, "Basic", fixCredentials],
    [{ namespace: "LDAP" }, "CAMNamespace", fixCredentials],
    [{ camPassport: "pp" }, "CAMPassport", fixCredentials],
    [{ camToken: cam }, "CAMToken", /CAM passport.*`login <connection>`/],
    [
      { ...v12, authMode: "iam", apiKey: "k", iamUrl: "https://iam" },
      "v12:iam",
      fixCredentials,
    ],
    [
      {
        version: 12,
        authMode: "saas",
        tenant: "t",
        database: "db1",
        apiKey: "k",
      },
      "v12:saas",
      fixCredentials,
    ],
  ])("%o -> %s", (overrides, authMode, hint) => {
    const p = createConnectionProfile({
      ...baseTestConfig,
      version: 11,
      ...overrides,
    });
    expect(p.authMode).toBe(authMode);
    expect(p.rejectionHint).toMatch(hint);
  });
});
