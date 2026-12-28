import { SANDBOX_PREFIX_PATTERN } from "./lib/sandbox-policy.js";
import { parseToolsets, type ToolsetName } from "./tools/toolsets.js";

export interface TM1Config {
  baseUrl: string;
  user: string;
  password: string;
  // Optional CAM (Cognos Access Manager) namespace. When set, the client
  // authenticates with `Authorization: CAMNamespace base64(user:password:namespace)`
  // instead of native Basic auth. Mirrors TM1py's namespace-based CAM login.
  namespace?: string | undefined;
  // Optional pre-obtained CAM passport token. When set, takes precedence over
  // namespace/Basic and authenticates with `Authorization: CAMPassport <token>`.
  // Use when an external SSO/gateway step already produced the passport — the
  // server does no user/password round-trip in this mode.
  camPassport?: string | undefined;
  // Token login (v11): an Entra access token, refreshed from the keychain's
  // TM1_ENTRA_REFRESH_TOKEN, is exchanged for a CAM passport before every TM1
  // login. Selected by TM1_CAM_URL. See tm1-client/connection/cam-token.ts.
  camToken?: CamTokenConfig | undefined;
  ssl: {
    rejectUnauthorized: boolean;
  };
  // Optional SOCKS5 proxy URL (`socks5://host:port`, optional user:pass@) that every
  // TM1 request is tunnelled through. baseUrl then names the real TM1 host.
  proxy?: string | undefined;
  keepAliveIntervalMs: number;
  requestTimeoutMs: number;
  logLevel: "debug" | "info" | "warn" | "error";
  logFile?: string | undefined;
  tm1Version: string;
  transport: "stdio" | "http";
  httpHost: string;
  httpPort: number;
  // Origin headers accepted by the Streamable HTTP transport when DNS-rebinding
  // protection is enabled. Defaults to loopback origins; extend via env when
  // serving from an explicit hostname.
  httpAllowedOrigins: string[];
  // Extra Host headers (hostname or host:port) accepted by the Streamable HTTP
  // transport past DNS-rebinding protection (TM1_MCP_HTTP_ALLOWED_HOSTS).
  httpAllowedHosts: string[];
  // Optional bearer token for the Streamable HTTP transport. When set, every
  // incoming /mcp request must carry `Authorization: Bearer <token>`. Unset
  // (default) means no transport-level auth — only safe behind loopback or a
  // trusted reverse proxy.
  httpToken?: string | undefined;
  // When "readonly", only READ_ONLY-annotated tools are registered. Write and
  // destructive tools are excluded entirely — they don't appear in the tool
  // listing. Default: "readonly" — write/destructive tools are opt-in via
  // TM1_MODE=readwrite, so an unconfigured server cannot mutate or delete TM1
  // objects by accident.
  //
  // "sandbox" sits between the two: the read tools plus the tools whose spec
  // is `sandboxScoped`, and those write only into a sandbox whose name starts
  // with `sandboxPrefix` — never into base data, never into a sandbox another
  // application of the same account owns. Publishing stays readwrite-only.
  mode: "readwrite" | "sandbox" | "readonly";
  // Name prefix of the sandboxes the server may create, write, discard and
  // delete in sandbox mode (TM1_SANDBOX_PREFIX, default "mcp-").
  sandboxPrefix: string;
  // TM1_ENVIRONMENT: what this connection points at, as the operator labelled
  // it. Undefined when unset. "prod" forces mode to readonly unless
  // TM1_ALLOW_PROD_WRITES=true — a readwrite .env copied from a dev instance
  // must not quietly give an agent write tools on production.
  environment?: "dev" | "test" | "prod" | undefined;
  // Why mode differs from TM1_MODE, when it does.
  modeReason?: string | undefined;
  // How a successful tool result is put on the wire.
  //
  //   "legacy" (default) — the JSON body ships both as content[0].text and as
  //                  structuredContent, as the MCP spec recommends.
  //   "structured" — structuredContent only. Halves the wire bytes, but a
  //                  client that reads content[] alone (Kiro's IDE client) sees
  //                  an empty result.
  //
  // Claude Code de-duplicates the two copies (byte-identical tool_result at
  // 1 KB and 23 KB), so the saving is real only for clients that put the whole
  // CallToolResult into the prompt (Q DEV CLI / Kiro CLI).
  responseMode: "legacy" | "structured";
  // Upper bound on a successful tool result, in characters of what the client
  // receives. Past it the result is replaced by a RESPONSE_TOO_LARGE error that
  // says how to narrow the call — a client that truncates or offloads an
  // oversized result instead hands the model broken JSON or nothing at all.
  maxResponseChars: number;
  // Optional subset of tool categories/presets enabled for tools/list
  // (TM1_TOOLSETS). Undefined = register all toolsets.
  toolsets?: ReadonlySet<ToolsetName> | undefined;
  // Tool discovery mode (TM1_TOOL_DISCOVERY):
  //   "full"   (default) — register every enabled tool at top level.
  //   "search"           — expose a small pinned set plus search/describe/call
  //                        meta-tools to cut initial tools/list context cost.
  toolDiscovery: "full" | "search";
  // v12 (Planning Analytics Engine). version===12 selects the v12 connection
  // profile (URL reroot + POST /{instance}/auth/v1/session login). Selected
  // when instance+database are set, or TM1_VERSION major is 12.
  version: 11 | 12;
  instance?: string | undefined;
  // PA SaaS tenant ID (authMode "saas"); replaces instance in the URL.
  tenant?: string | undefined;
  database?: string | undefined;
  authMode?:
    "s2s" | "basic" | "access_token" | "oidc" | "iam" | "saas" | undefined;
  clientId?: string | undefined;
  clientSecret?: string | undefined;
  accessToken?: string | undefined;
  apiKey?: string | undefined;
  iamUrl?: string | undefined;
}

export interface CamTokenConfig {
  /** Cognos dispatcher root, e.g. https://host:9300 (no /api/v1/session). */
  camUrl: string;
  namespace: string;
  /** Parameter name under which the namespace's provider reads the token. */
  tokenField: string;
  tenant: string;
  clientId: string;
  /** Without offline_access; the token client adds it. */
  scope: string;
  /** Undefined while secrets are deferred, or before `login` ran. */
  refreshToken?: string | undefined;
}

/**
 * Refuse a user name or password inside a URL setting: URLs are logged and
 * quoted in errors, and fetch rejects such a URL anyway. `user:pw@host` and a
 * password with a slash do not parse as user info, so an "@" in anything but a
 * valid http(s) URL counts too. Never quotes the value.
 */
function refuseUrlCredentials(name: string, raw: string | undefined): void {
  if (!raw?.includes("@")) return;
  try {
    const url = new URL(raw);
    const isHttp = url.protocol === "https:" || url.protocol === "http:";
    if (isHttp && !url.username && !url.password) return;
  } catch {
    // falls through to the error below
  }
  throw new Error(
    `${name} must not contain a user name or password (user:password@host). ` +
      "Remove them from the URL and use the login settings of this connection.",
  );
}

const CAM_TOKEN_KEYS = [
  "TM1_CAM_URL",
  "TM1_CAM_NAMESPACE",
  "TM1_CAM_TOKEN_FIELD",
  "TM1_ENTRA_TENANT",
  "TM1_ENTRA_CLIENT_ID",
  "TM1_ENTRA_SCOPE",
] as const;

/**
 * The token-login settings, or undefined when TM1_CAM_URL is unset. Throws
 * on a half-configured or conflicting connection.
 */
function loadCamTokenConfig(
  env: NodeJS.ProcessEnv,
): CamTokenConfig | undefined {
  if (!env.TM1_CAM_URL?.trim()) return undefined;
  refuseUrlCredentials("TM1_CAM_URL", env.TM1_CAM_URL);
  const missing = CAM_TOKEN_KEYS.filter((key) => !env[key]?.trim());
  if (missing.length > 0) {
    throw new Error(
      `TM1_CAM_URL selects the token login, which also requires: ${missing.join(", ")}.`,
    );
  }
  // Each of these selects another login. A stored TM1_PASSWORD alone does
  // not, and is simply unused.
  const conflicting = (["TM1_CAM_PASSPORT", "TM1_NAMESPACE"] as const).filter(
    (key) => env[key] !== undefined && env[key] !== "",
  );
  if (conflicting.length > 0) {
    throw new Error(
      `TM1_CAM_URL selects the token login; remove ${conflicting.join(", ")} ` +
        "from the .env or the keychain (`secrets delete <connection> <KEY>`).",
    );
  }
  if (env.TM1_SECRETS?.trim().toLowerCase() !== "keychain") {
    throw new Error(
      "The token login keeps its refresh token in the OS keychain: set TM1_SECRETS=keychain.",
    );
  }
  const camUrl = env.TM1_CAM_URL.trim().replace(/\/+$/, "");
  let parsedCam: URL;
  try {
    parsedCam = new URL(camUrl);
  } catch {
    throw new Error(
      "Invalid TM1_CAM_URL: expected a full URL such as https://host:9300.",
    );
  }
  const camHost = parsedCam.hostname.toLowerCase();
  const camLoopback =
    camHost === "localhost" || camHost === "127.0.0.1" || camHost === "[::1]";
  if (
    parsedCam.protocol !== "https:" &&
    !(parsedCam.protocol === "http:" && camLoopback)
  ) {
    throw new Error(
      "TM1_CAM_URL must use https:// (http:// is allowed only for loopback).",
    );
  }
  return {
    camUrl,
    namespace: env.TM1_CAM_NAMESPACE!.trim(),
    tokenField: env.TM1_CAM_TOKEN_FIELD!.trim(),
    tenant: env.TM1_ENTRA_TENANT!.trim(),
    clientId: env.TM1_ENTRA_CLIENT_ID!.trim(),
    scope: env.TM1_ENTRA_SCOPE!.trim(),
    // A missing one is not a config error: the login says to run `login`.
    refreshToken: env.TM1_ENTRA_REFRESH_TOKEN || undefined,
  };
}

const VALID_LOG_LEVELS = ["debug", "info", "warn", "error"] as const;
const VALID_TRANSPORTS = ["stdio", "http"] as const;
const VALID_MODES = ["readwrite", "sandbox", "readonly"] as const;
const VALID_ENVIRONMENTS = ["dev", "test", "prod"] as const;
const VALID_RESPONSE_MODES = ["legacy", "structured"] as const;
const VALID_TOOL_DISCOVERY = ["full", "search"] as const;
const VALID_AUTH_MODES = [
  "s2s",
  "basic",
  "access_token",
  "oidc",
  "iam",
  "saas",
] as const;

// Parse a positive-integer env var. Empty/unset → default. A non-numeric or
// non-positive value throws at startup instead of silently becoming NaN — NaN
// makes setInterval/setTimeout fire continuously and ports resolve to ":NaN".
export const DEFAULT_MAX_RESPONSE_CHARS = 80_000;

function parseIntEnv(
  name: string,
  raw: string | undefined,
  def: number,
): number {
  if (raw === undefined || raw === "") return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`Invalid ${name}: "${raw}". Expected a positive integer.`);
  }
  return n;
}

// Settings that belong to the server process rather than to one TM1
// connection. loadConfig() folds them into every TM1Config; the
// multi-connection entry point reads them once from the process env.
export type ServerSettings = Pick<
  TM1Config,
  | "logLevel"
  | "logFile"
  | "transport"
  | "httpHost"
  | "httpPort"
  | "httpAllowedOrigins"
  | "httpAllowedHosts"
  | "httpToken"
  | "responseMode"
  | "maxResponseChars"
  | "toolsets"
  | "toolDiscovery"
>;

export function loadServerSettings(
  env: NodeJS.ProcessEnv = process.env,
): ServerSettings {
  // Same parse shape as TM1_MODE: case-insensitive, an unknown value throws at
  // startup instead of silently falling back to the default.
  const logLevelRaw = (env.TM1_LOG_LEVEL ?? "info").trim().toLowerCase();
  if (
    !VALID_LOG_LEVELS.includes(logLevelRaw as (typeof VALID_LOG_LEVELS)[number])
  ) {
    throw new Error(
      `Invalid TM1_LOG_LEVEL: "${env.TM1_LOG_LEVEL}". Expected one of ${VALID_LOG_LEVELS.join(", ")}.`,
    );
  }
  const logLevel = logLevelRaw as TM1Config["logLevel"];

  const logFile = env.TM1_LOG_FILE || undefined;

  // An unknown value fails startup: falling back to stdio would leave the
  // expected /mcp port unbound and the operator with no message.
  const transportRaw = (env.TM1_MCP_TRANSPORT ?? "stdio").trim().toLowerCase();
  if (
    !VALID_TRANSPORTS.includes(
      transportRaw as (typeof VALID_TRANSPORTS)[number],
    )
  ) {
    throw new Error(
      `Invalid TM1_MCP_TRANSPORT: "${env.TM1_MCP_TRANSPORT}". Expected "stdio" or "http".`,
    );
  }
  const transport = transportRaw as TM1Config["transport"];

  // Default to loopback. Binding to 0.0.0.0 must be opt-in to avoid exposing
  // a TM1-credentialed MCP server to the LAN by accident.
  const httpHost = (env.TM1_MCP_HTTP_HOST || "127.0.0.1").trim();
  const httpPort = parseIntEnv(
    "TM1_MCP_HTTP_PORT",
    env.TM1_MCP_HTTP_PORT,
    3000,
  );

  // Origin allow-list for DNS-rebinding protection. Loopback origins are
  // always included so localhost dev clients work out of the box; if the
  // server binds to a non-loopback host we add http://<host>:<port> too.
  // TM1_MCP_HTTP_ALLOWED_ORIGINS (comma-separated) appends extras and is the
  // hook for HTTPS reverse-proxies / browser clients on a different origin.
  const defaultOrigins = [
    `http://127.0.0.1:${httpPort}`,
    `http://localhost:${httpPort}`,
  ];
  if (
    httpHost !== "127.0.0.1" &&
    httpHost !== "localhost" &&
    httpHost !== "0.0.0.0" &&
    httpHost !== "::" &&
    httpHost !== "[::]"
  ) {
    const originHost =
      httpHost.includes(":") && !httpHost.startsWith("[")
        ? `[${httpHost}]`
        : httpHost;
    defaultOrigins.push(`http://${originHost}:${httpPort}`);
  }
  const extraOriginsRaw = env.TM1_MCP_HTTP_ALLOWED_ORIGINS;
  const extraOrigins = extraOriginsRaw
    ? extraOriginsRaw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : [];
  const httpAllowedOrigins = Array.from(
    new Set([...defaultOrigins, ...extraOrigins]),
  );

  const extraHostsRaw = env.TM1_MCP_HTTP_ALLOWED_HOSTS;
  const httpAllowedHosts = extraHostsRaw
    ? Array.from(
        new Set(
          extraHostsRaw
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean),
        ),
      )
    : [];

  const httpToken = env.TM1_MCP_HTTP_TOKEN || undefined;

  // Refuse a non-loopback HTTP bind without transport auth: TM1_MCP_HTTP_HOST=0.0.0.0
  // (or any LAN address) with no bearer token would expose an unauthenticated,
  // TM1-credentialed /mcp endpoint to the network. Loopback binds keep the
  // warn-only behavior (see http-transport.ts).
  const hostLower = httpHost.toLowerCase();
  const isLoopbackHost =
    hostLower === "localhost" ||
    hostLower === "::1" ||
    /^127\./.test(hostLower);
  if (transport === "http" && !isLoopbackHost && !httpToken) {
    throw new Error(
      `TM1_MCP_HTTP_HOST="${httpHost}" is not loopback and TM1_MCP_HTTP_TOKEN is unset. ` +
        `Refusing to expose an unauthenticated /mcp endpoint beyond localhost — set ` +
        `TM1_MCP_HTTP_TOKEN, or bind to 127.0.0.1/localhost.`,
    );
  }

  // Same parse shape as TM1_MODE: case-insensitive, unknown value throws at
  // startup rather than silently picking a wire format the operator did not ask
  // for.
  const responseModeRaw = (env.TM1_RESPONSE_MODE ?? "legacy")
    .trim()
    .toLowerCase();
  if (
    !VALID_RESPONSE_MODES.includes(
      responseModeRaw as (typeof VALID_RESPONSE_MODES)[number],
    )
  ) {
    throw new Error(
      `Invalid TM1_RESPONSE_MODE: "${env.TM1_RESPONSE_MODE}". Expected "legacy" or "structured".`,
    );
  }
  const responseMode = responseModeRaw as TM1Config["responseMode"];

  // ~80k characters sits under Claude Code's default MCP output cap (25k
  // tokens) with room for the envelope; 23 recorded results overflowed it.
  const maxResponseChars = parseIntEnv(
    "TM1_MAX_RESPONSE_CHARS",
    env.TM1_MAX_RESPONSE_CHARS,
    DEFAULT_MAX_RESPONSE_CHARS,
  );

  const toolsets = parseToolsets(env.TM1_TOOLSETS);

  const toolDiscoveryRaw = (env.TM1_TOOL_DISCOVERY ?? "full")
    .trim()
    .toLowerCase();
  if (
    !VALID_TOOL_DISCOVERY.includes(
      toolDiscoveryRaw as (typeof VALID_TOOL_DISCOVERY)[number],
    )
  ) {
    throw new Error(
      `Invalid TM1_TOOL_DISCOVERY: "${env.TM1_TOOL_DISCOVERY}". Expected "full" or "search".`,
    );
  }
  const toolDiscovery = toolDiscoveryRaw as TM1Config["toolDiscovery"];

  return {
    logLevel,
    logFile,
    transport,
    httpHost,
    httpPort,
    httpAllowedOrigins,
    httpAllowedHosts,
    httpToken,
    responseMode,
    maxResponseChars,
    ...(toolsets !== undefined ? { toolsets } : {}),
    toolDiscovery,
  };
}

export interface LoadConfigOptions {
  /**
   * The secrets are not in `env` yet: they are read from the OS keychain when
   * the connection is first used (see ./secrets.ts), and loadConfig runs again
   * then, with them. Until then a missing secret is not an error, and neither
   * is a missing TM1_USER — the keychain may hold a TM1_CAM_PASSPORT.
   */
  deferSecrets?: boolean;
}

// `env` defaults to the process environment. The multi-connection registry
// passes one record per connection folder instead (see ./connections.ts).
export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  options: LoadConfigOptions = {},
): TM1Config {
  const deferred = options.deferSecrets === true;
  const baseUrl = env.TM1_BASE_URL;
  refuseUrlCredentials("TM1_BASE_URL", baseUrl);
  const user = env.TM1_USER;
  const password = env.TM1_PASSWORD;

  // CAM auth (mirrors TM1py's RestService._build_authorization_token):
  //   TM1_CAM_PASSPORT set → "CAMPassport <token>"      (no user/password round-trip)
  //   TM1_NAMESPACE set     → "CAMNamespace b64(u:p:ns)" (needs user + password + namespace)
  //   neither               → "Basic b64(u:p)"           (native TM1)
  // SSO/gateway (Windows SSPI) is intentionally unsupported here: TM1py only does
  // it via the Windows-only requests_negotiate_sspi package. Supply a passport
  // obtained out-of-band via TM1_CAM_PASSPORT instead.
  const namespace = env.TM1_NAMESPACE || undefined;
  const camPassport = env.TM1_CAM_PASSPORT || undefined;
  const camToken = loadCamTokenConfig(env);

  // Which connection this is has to be known BEFORE the required-variable
  // check below, because the answer decides which credential is required.
  const tm1Version = env.TM1_VERSION || "11.8";
  const instance = env.TM1_INSTANCE || undefined;
  const database = env.TM1_DATABASE || undefined;
  const versionMajor = Number.parseInt(tm1Version, 10);
  // "saas" exists only on v12; without this a saas config missing
  // TM1_DATABASE would fall back to v11 and demand TM1_USER/TM1_PASSWORD.
  const isV12 =
    Boolean(instance || database) ||
    versionMajor === 12 ||
    env.TM1_AUTH_MODE?.trim().toLowerCase() === "saas";
  const version: 11 | 12 = isV12 ? 12 : 11;

  // Every v12 auth mode except "basic" authenticates with a client secret, a
  // bearer token or an API key, and the session login sends no password at all
  // (connection/profile.ts buildV12Authorization). Demanding TM1_PASSWORD there
  // rejects exactly the configuration docs/CONFIGURATION.md prescribes, and it
  // does so at startup, before the server can say anything more useful. The v12
  // block below still requires whichever credential the chosen mode does need.
  const v12AuthMode = (env.TM1_AUTH_MODE ?? "s2s").trim().toLowerCase();
  const passwordlessV12 = version === 12 && v12AuthMode !== "basic";
  // PA SaaS logs in as the fixed user "apikey" with TM1_API_KEY as password.
  const saas = version === 12 && v12AuthMode === "saas";
  const tenant = env.TM1_TENANT || undefined;

  // Required: baseUrl always. user/password only when NOT using a passport — a
  // passport carries the authenticated identity, so TM1 needs no credentials.
  // Empty strings are rejected (treated as unset). Password may be empty — some
  // TM1 setups allow a blank password for the admin account — so we warn but
  // don't block, letting the real 401 (if any) surface with context.
  const missing: string[] = [];
  if (!baseUrl) missing.push("TM1_BASE_URL");
  if (!camPassport && !camToken && !deferred) {
    if (!user && !saas) missing.push("TM1_USER");
    if (password === undefined && !passwordlessV12) {
      missing.push("TM1_PASSWORD");
    }
  }

  if (missing.length > 0) {
    throw new Error(
      `Missing or empty required environment variables: ${missing.join(", ")}. ` +
        `Set them in your shell or .env file before starting the server.`,
    );
  }

  if (
    !camPassport &&
    !camToken &&
    !passwordlessV12 &&
    !deferred &&
    password === ""
  ) {
    process.stderr.write(
      "[tm1-mcp-server] WARNING: TM1_PASSWORD is empty. " +
        "If TM1 rejects with 401, check whether the account actually allows blank passwords.\n",
    );
  }

  const proxyRaw = env.TM1_PROXY?.trim();
  if (proxyRaw) {
    let proxyProtocol: string | undefined;
    try {
      proxyProtocol = new URL(proxyRaw).protocol;
    } catch {
      // falls through to the error below
    }
    if (proxyProtocol !== "socks5:" && proxyProtocol !== "socks5h:") {
      throw new Error(
        "TM1_PROXY must be a socks5:// or socks5h:// URL (e.g. socks5://proxy.example.com:1080); " +
          "other proxy types are not supported.",
      );
    }
  }

  const sslRaw = env.TM1_SSL_REJECT_UNAUTHORIZED;
  const rejectUnauthorized = sslRaw === undefined ? true : sslRaw !== "false";

  const keepAliveIntervalMs = Math.max(
    1000,
    parseIntEnv("TM1_KEEP_ALIVE_INTERVAL", env.TM1_KEEP_ALIVE_INTERVAL, 60000),
  );

  const requestTimeoutMs = parseIntEnv(
    "TM1_REQUEST_TIMEOUT",
    env.TM1_REQUEST_TIMEOUT,
    30000,
  );

  const server = loadServerSettings(env);

  // Case-insensitive so a `TM1_MODE=ReadWrite` typo resolves to readwrite rather
  // than silently falling back to readonly (dropping every write tool without a
  // word). A genuinely-unknown value throws at startup — parity with the numeric
  // env vars — instead of failing quietly.
  const modeRaw = (env.TM1_MODE ?? "readonly").trim().toLowerCase();
  if (!VALID_MODES.includes(modeRaw as (typeof VALID_MODES)[number])) {
    throw new Error(
      `Invalid TM1_MODE: "${env.TM1_MODE}". Expected "readwrite", "sandbox" or "readonly".`,
    );
  }
  // The prefix is what keeps sandbox mode off sandboxes it did not create, so
  // it may not be empty, and it must itself be a legal sandbox name.
  const sandboxPrefix = (env.TM1_SANDBOX_PREFIX ?? "mcp-").trim();
  if (sandboxPrefix === "" || !SANDBOX_PREFIX_PATTERN.test(sandboxPrefix)) {
    throw new Error(
      `Invalid TM1_SANDBOX_PREFIX: "${env.TM1_SANDBOX_PREFIX}". Use letters, digits, "-", "_" or "." (not empty).`,
    );
  }
  const envRaw = env.TM1_ENVIRONMENT?.trim().toLowerCase() || undefined;
  if (
    envRaw !== undefined &&
    !VALID_ENVIRONMENTS.includes(envRaw as (typeof VALID_ENVIRONMENTS)[number])
  ) {
    throw new Error(
      `Invalid TM1_ENVIRONMENT: "${env.TM1_ENVIRONMENT}". Expected "dev", "test" or "prod".`,
    );
  }
  const environment = envRaw as TM1Config["environment"];
  const allowProdWrites =
    env.TM1_ALLOW_PROD_WRITES?.trim().toLowerCase() === "true";
  let mode = modeRaw as TM1Config["mode"];
  let modeReason: string | undefined;
  // Sandbox mode writes too (into sandboxes), so prod downgrades it as well.
  if (environment === "prod" && mode !== "readonly" && !allowProdWrites) {
    mode = "readonly";
    modeReason =
      "TM1_ENVIRONMENT=prod forces readonly; set TM1_ALLOW_PROD_WRITES=true to allow writes.";
  }

  // --- v12 (Planning Analytics Engine) connection ---------------------------
  // Keep the DISPLAY string (server_info, logs) consistent with the numeric
  // `version`: a v12 connection (isV12, via TM1_INSTANCE/TM1_DATABASE) declared
  // with a v11-looking TM1_VERSION="11.8" would otherwise report "11.8" to users
  // while behaving as v12. Service branching keys off the numeric `version`
  // (the authoritative source of truth), so this coercion is cosmetic-only — it
  // stops the user-facing string from contradicting the real connection version.
  const effectiveTm1Version =
    isV12 && versionMajor !== 12 ? "12.0" : tm1Version;

  let authMode: TM1Config["authMode"];
  let clientId: string | undefined;
  let clientSecret: string | undefined;
  let accessToken: string | undefined;
  let apiKey: string | undefined;
  let iamUrl: string | undefined;

  if (version === 12 && camToken) {
    throw new Error(
      "TM1_CAM_URL (token login) is for v11 only; v12 has TM1_AUTH_MODE=oidc/access_token.",
    );
  }

  if (version === 12) {
    if (saas && !tenant) {
      throw new Error(
        'TM1_AUTH_MODE="saas" requires TM1_TENANT (the PA SaaS tenant ID).',
      );
    }
    if (!instance && !saas) {
      throw new Error(
        "v12 connection requires TM1_INSTANCE (set alongside TM1_DATABASE).",
      );
    }
    if (!database) {
      throw new Error(
        "v12 connection requires TM1_DATABASE (set alongside TM1_INSTANCE).",
      );
    }
    const authModeRaw = v12AuthMode;
    if (
      !VALID_AUTH_MODES.includes(
        authModeRaw as (typeof VALID_AUTH_MODES)[number],
      )
    ) {
      throw new Error(
        `Invalid TM1_AUTH_MODE: "${env.TM1_AUTH_MODE}". ` +
          `Expected one of: ${VALID_AUTH_MODES.join(", ")}.`,
      );
    }
    authMode = authModeRaw as TM1Config["authMode"];

    clientId = env.TM1_CLIENT_ID || undefined;
    clientSecret = env.TM1_CLIENT_SECRET || undefined;
    accessToken = env.TM1_ACCESS_TOKEN || undefined;
    apiKey = env.TM1_API_KEY || undefined;
    iamUrl = env.TM1_IAM_URL?.trim() || undefined;
    if (iamUrl) {
      if (authMode === "iam") refuseUrlCredentials("TM1_IAM_URL", iamUrl);
      let parsedIam: URL;
      try {
        parsedIam = new URL(iamUrl);
      } catch {
        throw new Error(
          "Invalid TM1_IAM_URL: expected a full URL such as https://host/path.",
        );
      }
      const iamHost = parsedIam.hostname.toLowerCase();
      const iamLoopback =
        iamHost === "localhost" ||
        iamHost === "127.0.0.1" ||
        iamHost === "[::1]";
      if (
        parsedIam.protocol !== "https:" &&
        !(parsedIam.protocol === "http:" && iamLoopback)
      ) {
        throw new Error(
          "TM1_IAM_URL must use https:// (http:// is allowed only for loopback).",
        );
      }
    }

    const missingV12: string[] = [];
    // Every v12 mode — not just "basic" — sends `{ User: config.user }` in the
    // session login body (profile.ts buildLoginRequest), so TM1_USER is required
    // regardless of authMode. For authMode === "basic" the v11 `missing` check
    // above (camPassport-gated) already pushed TM1_USER and threw before this
    // block runs when it's absent, so this only actually fires for the
    // non-basic modes — no duplicate report.
    if (!user && !saas) missingV12.push("TM1_USER");
    if (authMode === "s2s") {
      if (!clientId) missingV12.push("TM1_CLIENT_ID");
      if (!clientSecret && !deferred) missingV12.push("TM1_CLIENT_SECRET");
    } else if (authMode === "access_token" || authMode === "oidc") {
      if (!accessToken && !deferred) missingV12.push("TM1_ACCESS_TOKEN");
    } else if (authMode === "iam") {
      if (!apiKey && !deferred) missingV12.push("TM1_API_KEY");
      if (!iamUrl) missingV12.push("TM1_IAM_URL");
    } else if (authMode === "saas") {
      if (!apiKey && !deferred) missingV12.push("TM1_API_KEY");
    }
    if (missingV12.length > 0) {
      throw new Error(
        `TM1_AUTH_MODE="${authMode}" requires: ${missingV12.join(", ")}. ` +
          `Set them before starting the server.`,
      );
    }
  }

  return {
    ...server,
    baseUrl: baseUrl!,
    // In passport mode user/password are unused; default to "" so the type stays
    // a plain string and the Authorization header is built from the passport.
    user: user ?? "",
    password: password ?? "",
    namespace,
    camPassport,
    ...(camToken ? { camToken } : {}),
    ssl: { rejectUnauthorized },
    ...(proxyRaw ? { proxy: proxyRaw } : {}),
    keepAliveIntervalMs,
    requestTimeoutMs,
    tm1Version: effectiveTm1Version,
    mode,
    sandboxPrefix,
    ...(environment !== undefined ? { environment } : {}),
    ...(modeReason !== undefined ? { modeReason } : {}),
    version,
    instance,
    tenant,
    database,
    authMode,
    clientId,
    clientSecret,
    accessToken,
    apiKey,
    iamUrl,
  };
}

/**
 * Stable label for a connection: host and port, plus the v12
 * instance (or SaaS tenant) and database. Keys mutation events: two folders
 * pointing at the same server share it, so a change made through one is known
 * to the other. It does not name the user, so a cache of what TM1 returned
 * needs the login in its key too.
 */
export function connectionIdOf(
  config: Pick<TM1Config, "baseUrl" | "instance" | "tenant" | "database">,
): string {
  let host: string;
  try {
    const url = new URL(config.baseUrl);
    host = url.port ? `${url.hostname}_${url.port}` : url.hostname;
  } catch {
    host = config.baseUrl;
  }
  return [host, config.instance, config.tenant, config.database]
    .filter((part): part is string => Boolean(part))
    .join("_");
}
