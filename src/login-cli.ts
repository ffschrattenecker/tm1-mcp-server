// `tm1-mcp-server login <connection>` — the one interactive step of the
// token login (see tm1-client/connection/cam-token.ts): device-code sign-in
// with Entra, one proof that the chain reaches TM1, and the refresh token
// into the OS keychain. Prints no token.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseDotenv } from "dotenv";
import pino from "pino";
import { loadConfig, type CamTokenConfig, type TM1Config } from "./config.js";
import { connectionsDir } from "./connections.js";
import {
  pollDeviceCode,
  startDeviceCode,
  type EntraClient,
  type EntraTokens,
} from "./lib/entra.js";
import { keychainStore, type SecretStore } from "./secrets.js";
import { fetchCamPassport } from "./tm1-client/connection/cam-token.js";
import { closeTm1Dispatchers } from "./tm1-client/dispatcher.js";
import { SessionManager } from "./session-manager.js";
import { TM1Client } from "./tm1-client.js";

const USAGE = `Usage: tm1-mcp-server login <connection>

Signs in to Entra ID with a device code and stores the refresh token in the
OS keychain, for a connection whose .env sets TM1_CAM_URL (token login).
Sign out: tm1-mcp-server secrets delete <connection> TM1_ENTRA_REFRESH_TOKEN`;

export interface LoginIo {
  out: (line: string) => void;
  err: (line: string) => void;
}

/** Seams for tests; each defaults to the real thing. */
export interface LoginDeps {
  store?: SecretStore;
  signIn?: (
    client: EntraClient,
    io: LoginIo,
    timeoutMs: number,
  ) => Promise<EntraTokens>;
}

async function deviceSignIn(
  client: EntraClient,
  io: LoginIo,
  timeoutMs: number,
): Promise<EntraTokens> {
  const code = await startDeviceCode(client, timeoutMs);
  io.err("");
  io.err(code.message);
  io.err("");
  return pollDeviceCode(client, code, timeoutMs);
}

/**
 * Who TM1 says the passport belongs to. A plain CAMPassport login through the
 * regular client, so the session is opened and closed like any other.
 */
async function tm1ActiveUser(
  config: TM1Config,
  passport: string,
): Promise<string> {
  const logger = pino({ level: "silent" });
  const passportConfig = {
    ...config,
    camToken: undefined,
    camPassport: passport,
  };
  const sessionManager = new SessionManager(passportConfig, logger);
  const client = new TM1Client(passportConfig, sessionManager, logger);
  // No post-login sandboxing probe: it would race the logout below.
  sessionManager.onLogin = undefined;
  try {
    await client.connect();
    const body = await client.rest.get("ActiveUser?$select=Name,FriendlyName");
    const user = (body.kind === "json" ? body.json : {}) as {
      Name?: string;
      FriendlyName?: string;
    };
    return user.FriendlyName && user.FriendlyName !== user.Name
      ? `${user.Name} (${user.FriendlyName})`
      : String(user.Name);
  } finally {
    await client.disconnect();
  }
}

export async function runLoginCli(
  args: string[],
  env: NodeJS.ProcessEnv,
  io: LoginIo = processIo,
  deps: LoginDeps = {},
): Promise<number> {
  const [connection, ...extra] = args;
  if (!connection || connection === "--help" || connection === "help") {
    io.out(USAGE);
    return connection ? 0 : 2;
  }
  if (extra.length > 0) {
    io.err(USAGE);
    return 2;
  }
  if (
    connection === "." ||
    connection === ".." ||
    connection.includes("/") ||
    connection.includes("\\") ||
    // eslint-disable-next-line no-control-regex
    /[\u0000-\u001f\u007f]/.test(connection)
  ) {
    io.err(`Invalid connection name "${connection}".`);
    return 2;
  }
  const envFile = join(connectionsDir(env), connection, ".env");
  if (!existsSync(envFile)) {
    io.err(`No connection "${connection}": ${envFile} does not exist.`);
    return 2;
  }

  let config: TM1Config;
  try {
    config = loadConfig(parseDotenv(readFileSync(envFile)), {
      deferSecrets: true,
    });
  } catch (err) {
    io.err(`${envFile}: ${err instanceof Error ? err.message : String(err)}`);
    return 2;
  }
  const cam = config.camToken;
  if (!cam) {
    io.err(
      `"${connection}" does not use the token login: set TM1_CAM_URL and the TM1_CAM_* / TM1_ENTRA_* keys in ${envFile}.`,
    );
    return 2;
  }

  let store: SecretStore;
  try {
    store = deps.store ?? (await keychainStore());
  } catch (err) {
    io.err(err instanceof Error ? err.message : String(err));
    return 1;
  }

  try {
    return await signInAndStore(connection, config, cam, store, io, deps);
  } finally {
    // The CAM and TM1 calls leave pooled sockets open; close them so the CLI
    // process can end.
    await closeTm1Dispatchers();
  }
}

async function signInAndStore(
  connection: string,
  config: TM1Config,
  cam: CamTokenConfig,
  store: SecretStore,
  io: LoginIo,
  deps: LoginDeps,
): Promise<number> {
  let tokens: EntraTokens;
  try {
    tokens = await (deps.signIn ?? deviceSignIn)(
      cam,
      io,
      config.requestTimeoutMs,
    );
  } catch (err) {
    io.err(err instanceof Error ? err.message : String(err));
    return 1;
  }
  if (!tokens.refreshToken) {
    io.err(
      "Entra returned no refresh token, so the sign-in cannot be kept. " +
        "The app registration must allow offline_access.",
    );
    return 1;
  }

  let passport: string;
  try {
    passport = await fetchCamPassport(
      cam,
      tokens.accessToken,
      config.requestTimeoutMs,
    );
  } catch (err) {
    io.err(
      `Signed in to Entra, but CAM refused the token; nothing stored. ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return 1;
  }

  // CAM accepted the sign-in: worth keeping even if TM1 is unreachable now.
  store.set(connection, "TM1_ENTRA_REFRESH_TOKEN", tokens.refreshToken);
  io.out(
    `Signed in; refresh token stored in the OS keychain for "${connection}".`,
  );

  try {
    const user = await tm1ActiveUser(config, passport);
    io.out(`TM1 ${config.baseUrl} logs this connection in as ${user}.`);
    return 0;
  } catch (err) {
    io.err(
      `TM1 check failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    return 1;
  }
}

const processIo: LoginIo = {
  out: (line) => process.stdout.write(`${line}\n`),
  err: (line) => process.stderr.write(`${line}\n`),
};
