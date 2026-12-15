// Token login: Entra access token → CAM passport, before every v11 login.
//
// A CAM namespace that federates to Entra with MFA takes no password; it
// takes an Entra access token for an app it trusts, as a named parameter of
// PUT <cognos>/api/v1/session, and answers with a cam_passport cookie. TM1
// accepts that as `Authorization: CAMPassport <passport>`.
//
// The passport's visa ends at the access token's exp (~1 h), whatever the
// activity. Nothing here watches the clock: TM1 answers 401 once the visa is
// gone, the transport's re-auth asks the profile for a new login request, and
// that mints a fresh token and passport (http.ts → SessionManager).
import type { CamTokenConfig } from "../../config.js";
import {
  EntraGrantError,
  refreshAccessToken,
  type EntraTokens,
} from "../../lib/entra.js";
import { TM1Error, TM1ErrorCode } from "../../types.js";
import { maskSecretValues } from "../../lib/mask-secrets.js";
import { cookieValue } from "../cookies.js";

// Renew the access token this long before Entra's exp, so a passport is
// never minted from a token about to die.
const EXPIRY_MARGIN_MS = 5 * 60 * 1000;

/**
 * Called with the refresh token Entra rotated to and the one it replaced;
 * persists it. Must not throw.
 */
export type RefreshTokenSink = (refreshToken: string, previous: string) => void;

const LOGIN_HINT =
  "Run `npx -y @ffschrattenecker/tm1-mcp-server login <connection>` to sign in again; no restart is needed.";

/** A login failure retrying cannot fix: SessionManager latches on it. */
function rejected(message: string, hint?: string): TM1Error {
  return new TM1Error({
    code: TM1ErrorCode.AUTH_FAILED,
    message,
    ...(hint ? { hint } : {}),
  });
}

/**
 * Exchange an access token for a CAM passport. A 4xx means CAM refused the
 * token and is thrown as AUTH_FAILED; a 5xx or network error as a plain Error
 * (the next call retries).
 *
 * Direct, with verified TLS — neither TM1_PROXY nor
 * TM1_SSL_REJECT_UNAUTHORIZED applies. The request carries a bearer-grade
 * token, and a SOCKS proxy that reaches Cognos only over plain HTTP on its
 * internal address (measured) would put that token on the wire in clear.
 * A CAM that browsers sign in through is reachable with a real certificate.
 */
export async function fetchCamPassport(
  cam: CamTokenConfig,
  accessToken: string,
  timeoutMs: number,
): Promise<string> {
  const url = `${cam.camUrl}/api/v1/session`;
  const response = await fetch(url, {
    method: "PUT",
    redirect: "error",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      parameters: [
        { name: "CAMNamespace", value: cam.namespace },
        { name: cam.tokenField, value: accessToken },
      ],
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const body = await response.text();
  const passport = cookieValue(response, "cam_passport");
  if (response.ok && passport) return passport;
  const detail = maskSecretValues(
    body
      .replace(/<[^>]*>/g, " ")
      .replace(/\s+/g, " ")
      .trim(),
  );
  const message =
    `CAM namespace "${cam.namespace}" at ${url} answered ${response.status}` +
    (response.ok ? " without a cam_passport cookie" : "") +
    (detail ? `: ${detail.slice(0, 300)}` : "");
  if (response.status >= 400 && response.status < 500) {
    throw rejected(
      message,
      `Check TM1_CAM_NAMESPACE, TM1_CAM_TOKEN_FIELD and TM1_ENTRA_SCOPE: the namespace must accept a token for that scope under that parameter name.`,
    );
  }
  throw new Error(message);
}

export class CamTokenLogin {
  private tokens: EntraTokens | undefined;
  private refreshToken: string | undefined;
  private inflightRefresh: Promise<string> | null = null;

  constructor(
    private readonly cam: CamTokenConfig,
    private readonly timeoutMs: number,
    private readonly onRefreshToken?: RefreshTokenSink,
  ) {
    this.refreshToken = cam.refreshToken;
  }

  /** A fresh CAM passport. */
  async passport(): Promise<string> {
    const accessToken = await this.accessToken();
    return fetchCamPassport(this.cam, accessToken, this.timeoutMs);
  }

  private async accessToken(): Promise<string> {
    if (this.tokens && this.tokens.expiresAt - EXPIRY_MARGIN_MS > Date.now()) {
      return this.tokens.accessToken;
    }
    if (this.inflightRefresh) {
      return this.inflightRefresh;
    }
    if (!this.refreshToken) {
      throw rejected(
        "No sign-in stored for this connection (TM1_ENTRA_REFRESH_TOKEN is not in the keychain).",
        LOGIN_HINT,
      );
    }
    this.inflightRefresh = (async () => {
      let tokens: EntraTokens;
      try {
        tokens = await refreshAccessToken(
          this.cam,
          this.refreshToken!,
          this.timeoutMs,
        );
      } catch (err) {
        if (err instanceof EntraGrantError) {
          throw rejected(err.message, LOGIN_HINT);
        }
        throw err;
      }
      this.tokens = tokens;
      if (tokens.refreshToken && tokens.refreshToken !== this.refreshToken) {
        const previous = this.refreshToken!;
        this.refreshToken = tokens.refreshToken;
        this.onRefreshToken?.(tokens.refreshToken, previous);
      }
      return tokens.accessToken;
    })().finally(() => {
      this.inflightRefresh = null;
    });
    return this.inflightRefresh;
  }
}
