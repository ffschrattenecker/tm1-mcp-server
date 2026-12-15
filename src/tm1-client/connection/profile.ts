// Connection profile: the v11↔v12 seam. Owns URL re-rooting and the login
// round-trip descriptor. Built from config inside SessionManager and
// TM1HttpClient. v11 = identity reroot + existing GET-ProductVersion login;
// v12 = database-rooted paths + POST /{instance}/auth/v1/session login.
import type { TM1Config } from "../../config.js";
import { odataKey } from "../services/odata-page.js";
import { CamTokenLogin, type RefreshTokenSink } from "./cam-token.js";

interface LoginRequest {
  url: string;
  method: "GET" | "POST";
  headers: Record<string, string>;
  body?: string;
}

export interface ConnectionProfile {
  /** Human-readable auth mode for logging; never the credential itself. */
  authMode: string;
  /** What to do after TM1 rejected the login (401/403), as a sentence. */
  rejectionHint: string;
  resolveApiPath(path: string): string;
  /**
   * May throw TM1Error AUTH_FAILED before TM1 is asked (token login: no
   * sign-in stored, Entra or CAM refused); SessionManager latches on it.
   */
  buildLoginRequest(): Promise<LoginRequest>;
}

const FIX_CREDENTIALS_HINT =
  "fix the credentials (secrets set) and retry; no restart is needed.";

function buildBasicToken(user: string, password: string): string {
  return "Basic " + Buffer.from(`${user}:${password}`).toString("base64");
}

function v11AuthMode(config: TM1Config): string {
  if (config.camPassport) return "CAMPassport";
  if (config.namespace) return "CAMNamespace";
  return "Basic";
}

// v11 Authorization header (Basic / CAMNamespace / CAMPassport). Lives here
// (rather than on SessionManager) so all login-header logic — v11 and v12 —
// is in one place.
function buildV11Authorization(config: TM1Config): string {
  const { user, password, namespace, camPassport } = config;
  if (camPassport) return `CAMPassport ${camPassport}`;
  if (namespace) {
    return (
      "CAMNamespace " +
      Buffer.from(`${user}:${password}:${namespace}`).toString("base64")
    );
  }
  return buildBasicToken(user, password);
}

export interface ProfileOptions {
  /** Persists a refresh token Entra rotated to (token login only). */
  onRefreshToken?: RefreshTokenSink | undefined;
}

export function createConnectionProfile(
  config: TM1Config,
  options: ProfileOptions = {},
): ConnectionProfile {
  if (config.version === 12) {
    return createV12Profile(config);
  }

  const { camToken } = config;
  if (camToken) {
    const login = new CamTokenLogin(
      camToken,
      config.requestTimeoutMs,
      options.onRefreshToken,
    );
    return {
      authMode: "CAMToken",
      rejectionHint:
        "TM1 refused the CAM passport, so the signed-in user is probably not a TM1 client; " +
        "sign in as another user with `login <connection>`. No restart is needed.",
      resolveApiPath: (path) => path,
      buildLoginRequest: async () => ({
        url: `${config.baseUrl}/api/v1/Configuration/ProductVersion`,
        method: "GET",
        headers: { Authorization: `CAMPassport ${await login.passport()}` },
      }),
    };
  }

  return {
    authMode: v11AuthMode(config),
    rejectionHint: FIX_CREDENTIALS_HINT,
    resolveApiPath: (path) => path,
    buildLoginRequest: () =>
      Promise.resolve({
        url: `${config.baseUrl}/api/v1/Configuration/ProductVersion`,
        method: "GET",
        headers: { Authorization: buildV11Authorization(config) },
      }),
  };
}

// IBM IAM api-key → access_token exchange (v12 iam mode). Mirrors TM1py's
// _generate_ibm_iam_cloud_access_token. Bounded by timeoutMs so a hung IAM
// endpoint can't hang authenticate() forever.
async function exchangeIamApiKey(
  apiKey: string,
  iamUrl: string,
  timeoutMs: number,
): Promise<string> {
  const body =
    "grant_type=urn%3Aibm%3Aparams%3Aoauth%3Agrant-type%3Aapikey&apikey=" +
    encodeURIComponent(apiKey);
  const response = await fetch(iamUrl, {
    method: "POST",
    redirect: "error",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body,
    signal: AbortSignal.timeout(timeoutMs ?? 30000),
  });
  if (!response.ok) {
    throw new Error(`IAM token exchange failed with status ${response.status}`);
  }
  const json = (await response.json()) as { access_token?: string };
  if (!json.access_token) {
    throw new Error(
      `IAM token exchange returned no access_token from ${iamUrl}`,
    );
  }
  return json.access_token;
}

// The Authorization header for a v12 login POST, by auth mode.
async function buildV12Authorization(config: TM1Config): Promise<string> {
  switch (config.authMode) {
    case "s2s":
      return (
        "Basic " +
        Buffer.from(`${config.clientId}:${config.clientSecret}`).toString(
          "base64",
        )
      );
    case "basic":
      return buildBasicToken(config.user, config.password);
    case "access_token":
    case "oidc":
      return `Bearer ${config.accessToken}`;
    case "iam": {
      const token = await exchangeIamApiKey(
        config.apiKey ?? "",
        config.iamUrl ?? "",
        config.requestTimeoutMs,
      );
      return `Bearer ${token}`;
    }
    default:
      throw new Error(`Unsupported v12 auth mode: ${String(config.authMode)}`);
  }
}

// PA SaaS: database root sits under /api/{tenant}/v0/tm1/{database}, and the
// login is a plain Basic GET with user "apikey" — there is no session POST.
// Every segment after /v0/tm1/ is read as a database name (measured on 12.6.4).
function createSaasProfile(config: TM1Config): ConnectionProfile {
  const dbRoot =
    `/api/${encodeURIComponent(config.tenant ?? "")}/v0/tm1/` +
    `${encodeURIComponent(config.database ?? "")}/api/v1`;
  return {
    authMode: "v12:saas",
    rejectionHint: FIX_CREDENTIALS_HINT,
    resolveApiPath: (path) => path.replace(/^\/api\/v1/, () => dbRoot),
    buildLoginRequest: () =>
      Promise.resolve({
        url: `${config.baseUrl}${dbRoot}/Configuration/ProductVersion`,
        method: "GET",
        headers: {
          Authorization: buildBasicToken("apikey", config.apiKey ?? ""),
        },
      }),
  };
}

function createV12Profile(config: TM1Config): ConnectionProfile {
  if (config.authMode === "saas") return createSaasProfile(config);
  const instance = config.instance ?? "";
  const database = config.database ?? "";
  // encodeURIComponent (not `enc`) for the instance: it's a bare path segment,
  // not an OData quoted key — no apostrophe-doubling needed, just percent-encoding.
  const dbRoot = `/${encodeURIComponent(instance)}/api/v1/Databases('${odataKey(database)}')`;
  return {
    authMode: `v12:${config.authMode ?? "s2s"}`,
    rejectionHint: FIX_CREDENTIALS_HINT,
    // Replacement FUNCTION, not a string: String.replace treats "$&"/"$$"/"$1"
    // in a string replacement specially, which would corrupt dbRoot if instance
    // or database contained a literal "$". A function return is used verbatim.
    resolveApiPath: (path) => path.replace(/^\/api\/v1/, () => dbRoot),
    buildLoginRequest: async () => ({
      url: `${config.baseUrl}/${encodeURIComponent(instance)}/auth/v1/session`,
      method: "POST",
      headers: {
        Authorization: await buildV12Authorization(config),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ User: config.user }),
    }),
  };
}
