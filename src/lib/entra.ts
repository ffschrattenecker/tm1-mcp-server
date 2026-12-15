// Entra ID (Azure AD) v2 token endpoint: device-code sign-in and the
// refresh-token grant. Plain fetch on purpose — two endpoints, and MSAL's own
// token cache would duplicate the keychain entry the server already keeps.
//
// The calls go straight to login.microsoftonline.com with verified TLS,
// never through TM1_PROXY: that proxy reaches the TM1 network, not Entra.

export interface EntraClient {
  tenant: string;
  clientId: string;
  /** Without offline_access; it is added so a refresh token comes back. */
  scope: string;
}

export interface EntraTokens {
  accessToken: string;
  /** Epoch ms. */
  expiresAt: number;
  /** Entra rotates it on every refresh; absent when it did not. */
  refreshToken?: string | undefined;
}

export interface DeviceCode {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  /** Entra's own sentence: where to go and which code to enter. */
  message: string;
  intervalSec: number;
  expiresAt: number;
}

/**
 * Entra refused the grant itself (invalid_grant, interaction_required, …):
 * the refresh token is expired or revoked, or a policy wants a new sign-in.
 * Retrying cannot help; only a new `login` can.
 */
export class EntraGrantError extends Error {
  constructor(
    readonly error: string,
    description: string,
  ) {
    super(`Entra refused the sign-in (${error}): ${firstLine(description)}`);
    this.name = "EntraGrantError";
  }
}

// Errors that mean "this grant is dead", as opposed to a bad request from us
// or a passing Entra outage.
const GRANT_ERRORS = new Set([
  "invalid_grant",
  "interaction_required",
  "consent_required",
  "login_required",
  "expired_token",
  "access_denied",
]);

function firstLine(text: string): string {
  return (text.split(/\r?\n/)[0] ?? "").trim();
}

function endpoint(client: EntraClient, path: "devicecode" | "token"): string {
  return `https://login.microsoftonline.com/${encodeURIComponent(
    client.tenant,
  )}/oauth2/v2.0/${path}`;
}

function scopeOf(client: EntraClient): string {
  const parts = client.scope.split(/\s+/).filter(Boolean);
  if (!parts.includes("offline_access")) parts.push("offline_access");
  return parts.join(" ");
}

interface TokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number | string;
  error?: string;
  error_description?: string;
}

async function postForm(
  url: string,
  form: Record<string, string>,
  timeoutMs: number,
): Promise<{ status: number; json: TokenResponse & Record<string, unknown> }> {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams(form).toString(),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  let json: TokenResponse & Record<string, unknown>;
  try {
    json = JSON.parse(text) as TokenResponse & Record<string, unknown>;
  } catch {
    throw new Error(
      `Entra answered ${response.status} with no JSON from ${url}`,
    );
  }
  return { status: response.status, json };
}

function tokensOf(json: TokenResponse): EntraTokens {
  const expiresIn = Number(json.expires_in ?? 3600);
  return {
    accessToken: json.access_token!,
    expiresAt: Date.now() + expiresIn * 1000,
    refreshToken: json.refresh_token || undefined,
  };
}

function failure(status: number, json: TokenResponse): Error {
  const error = json.error ?? `HTTP ${status}`;
  const description = json.error_description ?? "";
  if (GRANT_ERRORS.has(error)) return new EntraGrantError(error, description);
  return new Error(
    `Entra token request failed (${error}): ${firstLine(description)}`,
  );
}

/** New access token from a refresh token. */
export async function refreshAccessToken(
  client: EntraClient,
  refreshToken: string,
  timeoutMs: number,
): Promise<EntraTokens> {
  const { status, json } = await postForm(
    endpoint(client, "token"),
    {
      grant_type: "refresh_token",
      client_id: client.clientId,
      refresh_token: refreshToken,
      scope: scopeOf(client),
    },
    timeoutMs,
  );
  if (status === 200 && json.access_token) return tokensOf(json);
  throw failure(status, json);
}

/** Step 1 of the device-code sign-in. */
export async function startDeviceCode(
  client: EntraClient,
  timeoutMs: number,
): Promise<DeviceCode> {
  const { status, json } = await postForm(
    endpoint(client, "devicecode"),
    { client_id: client.clientId, scope: scopeOf(client) },
    timeoutMs,
  );
  if (status !== 200 || typeof json.device_code !== "string") {
    throw failure(status, json);
  }
  return {
    deviceCode: json.device_code,
    userCode: String(json.user_code),
    verificationUri: String(json.verification_uri),
    message: String(json.message),
    intervalSec: Math.max(
      1,
      Number.isFinite(Number(json.interval)) && Number(json.interval) > 0
        ? Number(json.interval)
        : 5,
    ),
    expiresAt: Date.now() + Number(json.expires_in ?? 900) * 1000,
  };
}

/** Step 2: poll until the user finished signing in, or the code expired. */
export async function pollDeviceCode(
  client: EntraClient,
  code: DeviceCode,
  timeoutMs: number,
  sleep: (ms: number) => Promise<void> = (ms) =>
    new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<EntraTokens> {
  let interval = code.intervalSec;
  for (;;) {
    if (Date.now() > code.expiresAt) {
      throw new EntraGrantError("expired_token", "The device code expired.");
    }
    await sleep(interval * 1000);
    const { status, json } = await postForm(
      endpoint(client, "token"),
      {
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        client_id: client.clientId,
        device_code: code.deviceCode,
      },
      timeoutMs,
    );
    if (status === 200 && json.access_token) return tokensOf(json);
    if (json.error === "authorization_pending") continue;
    if (json.error === "slow_down") {
      interval += 5;
      continue;
    }
    throw failure(status, json);
  }
}
