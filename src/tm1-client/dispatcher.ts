// Per-request TLS dispatcher for TM1 fetches. It sets `rejectUnauthorized:
// false` on undici's Agent for TM1 fetches only: a process-wide
// `NODE_TLS_REJECT_UNAUTHORIZED=0` would also disable verification for the MCP
// transport and other HTTPS calls.
//
// The Agent is cached so connection-pooling stays effective across requests.
import { isIP, type Socket } from "node:net";
import { connect as tlsConnect } from "node:tls";
import {
  Agent,
  Socks5ProxyAgent,
  fetch as undiciFetch,
  type buildConnector,
} from "undici";

type connector = buildConnector.connector;
import type { TM1Config } from "../config.js";

//
// headersTimeout/bodyTimeout are switched off on purpose. undici's defaults
// (300 s each) end any request that has not answered after five minutes with
// UND_ERR_HEADERS_TIMEOUT — measured: a 400 s budget died at 300.8 s on both
// fetch paths. A TI process runs as long as it runs and TM1 has no timeout
// for it, so the only limit is our own per-request AbortSignal (timeoutMs),
// which http.ts maps to LOCK_TIMEOUT.
const agents = new Map<string, Agent>();

// A proxied connection cannot use undici's Socks5ProxyAgent as the dispatcher:
// the Pool it builds per origin ignores headersTimeout/bodyTimeout, so a long TI
// run would die at the 300 s default. Instead a plain Agent (timeouts off) gets a
// custom `connect` that opens the SOCKS5 tunnel through a Socks5ProxyAgent and, for
// https targets, layers TLS on top. socks5h:// is accepted as an alias: undici
// always hands the proxy the hostname and lets it resolve.
function proxiedConnect(proxy: string, verify: boolean) {
  const url = new URL(proxy);
  if (url.protocol === "socks5h:") url.protocol = "socks5:";
  // createSocks5Connection is a public method missing from undici's typings.
  const socks = new Socks5ProxyAgent(url) as unknown as {
    createSocks5Connection(host: string, port: number): Promise<Socket>;
  };
  return (
    opts: { hostname: string; port: string; protocol: string },
    callback: (err: Error | null, socket?: Socket) => void,
  ) => {
    const port = Number(opts.port) || (opts.protocol === "https:" ? 443 : 80);
    socks.createSocks5Connection(opts.hostname, port).then((socket) => {
      if (opts.protocol !== "https:") return callback(null, socket);
      const tls = tlsConnect({
        socket,
        // SNI must not carry an IP address (RFC 6066).
        ...(isIP(opts.hostname) ? {} : { servername: opts.hostname }),
        rejectUnauthorized: verify,
      });
      tls.once("secureConnect", () => callback(null, tls));
      tls.once("error", (err) => callback(err));
    }, callback);
  };
}

export function getTm1Dispatcher(config: TM1Config): Agent {
  const verify = config.ssl.rejectUnauthorized;
  const key = `${verify}|${config.proxy ?? ""}`;
  let agent = agents.get(key);
  if (!agent) {
    agent = new Agent({
      connect: config.proxy
        ? (proxiedConnect(config.proxy, verify) as connector)
        : { rejectUnauthorized: verify },
      headersTimeout: 0,
      bodyTimeout: 0,
    });
    agents.set(key, agent);
  }
  return agent;
}

/** Close every cached Agent (CLI commands, before the process ends). */
export async function closeTm1Dispatchers(): Promise<void> {
  const all = [...agents.values()];
  agents.clear();
  await Promise.allSettled(all.map((agent) => agent.close()));
}

// Node's BUILT-IN fetch silently drops Set-Cookie headers when handed a
// dispatcher from the npm undici package (cross-instance Headers handling;
// reproduced on Node 26 + undici 7.25 — auth broke with "no TM1SessionId
// cookie found"). Pair the npm Agent with the npm fetch instead, where the
// instances match. Unit tests stub globalThis.fetch — honor the stub when
// present (identity check against the built-in captured at module load).
const builtinFetch = globalThis.fetch;

export function tm1Fetch(url: string, init: RequestInit): Promise<Response> {
  if (globalThis.fetch !== builtinFetch) {
    return globalThis.fetch(url, init);
  }
  return undiciFetch(url, init as unknown as Parameters<typeof undiciFetch>[1]);
}
