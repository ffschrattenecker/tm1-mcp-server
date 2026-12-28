import { describe, it, expect, afterEach } from "vitest";
import { createServer, request as httpRequest } from "node:http";
import { connect } from "node:net";
import { McpServer } from "@modelcontextprotocol/server";
import pino from "pino";
import { startHttpTransport } from "../../src/http-transport.js";
import type { TM1Config } from "../../src/config.js";

// Grab a free ephemeral port by binding :0, reading it back, then releasing.
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const addr = s.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      s.close(() => resolve(port));
    });
  });
}

function makeConfig(port: number, token?: string): TM1Config {
  return {
    baseUrl: "http://localhost:9999",
    user: "admin",
    password: "",
    ssl: { rejectUnauthorized: false },
    keepAliveIntervalMs: 60_000,
    requestTimeoutMs: 5_000,
    logLevel: "error",
    tm1Version: "11.8",
    transport: "http",
    httpHost: "127.0.0.1",
    httpPort: port,
    httpAllowedOrigins: [],
    httpAllowedHosts: [],
    httpToken: token,
    mode: "readonly",
    sandboxPrefix: "mcp-",
    responseMode: "legacy",
    maxResponseChars: 80_000,
    toolDiscovery: "full",
    version: 11,
  };
}

// Minimal MCP server — no TM1 client needed. initialize is answered by the SDK.
function buildServer(): McpServer {
  return new McpServer({ name: "test-server", version: "0.0.0" });
}

const INIT = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "test-client", version: "1.0.0" },
  },
};

const silentLogger = pino({ level: "silent" });

describe("startHttpTransport (stateless, per-request)", () => {
  let close: (() => Promise<void>) | null = null;

  afterEach(async () => {
    if (close) await close();
    close = null;
  });

  function post(
    port: number,
    body: unknown,
    headers: Record<string, string> = {},
  ) {
    return fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...headers,
      },
      body: JSON.stringify(body),
    });
  }

  it("answers multiple sequential requests without a 500 on the second", async () => {
    const port = await freePort();
    close = await startHttpTransport(
      buildServer,
      makeConfig(port),
      silentLogger,
    );

    const r1 = await post(port, INIT);
    expect(r1.status).toBe(200);
    const b1 = (await r1.json()) as {
      result: { serverInfo: { name: string } };
    };
    expect(b1.result.serverInfo.name).toBe("test-server");

    // Shared-transport bug returned 500 here ("Stateless transport cannot be
    // reused across requests"). Each request must get a fresh transport.
    const r2 = await post(port, INIT);
    expect(r2.status).toBe(200);
    const b2 = (await r2.json()) as {
      result: { serverInfo: { name: string } };
    };
    expect(b2.result.serverInfo.name).toBe("test-server");

    const r3 = await post(port, INIT);
    expect(r3.status).toBe(200);
  });

  it("rejects a request with a missing/wrong bearer token", async () => {
    const port = await freePort();
    close = await startHttpTransport(
      buildServer,
      makeConfig(port, "s3cret"),
      silentLogger,
    );

    const noAuth = await post(port, INIT);
    expect(noAuth.status).toBe(401);

    const wrong = await post(port, INIT, { Authorization: "Bearer nope" });
    expect(wrong.status).toBe(401);

    const ok = await post(port, INIT, { Authorization: "Bearer s3cret" });
    expect(ok.status).toBe(200);
  });

  it("answers GET and DELETE with 405 instead of holding a server open", async () => {
    const port = await freePort();
    let builds = 0;
    close = await startHttpTransport(
      () => {
        builds++;
        return buildServer();
      },
      makeConfig(port),
      silentLogger,
    );

    for (const method of ["GET", "DELETE"]) {
      const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method,
        headers: { Accept: "text/event-stream" },
      });
      expect(res.status).toBe(405);
      expect(res.headers.get("allow")).toBe("POST");
    }
    expect(builds).toBe(0);
  });

  it("answers 500 when building the server throws", async () => {
    const port = await freePort();
    close = await startHttpTransport(
      () => {
        throw new Error("registration failed");
      },
      makeConfig(port),
      silentLogger,
    );

    const res = await post(port, INIT);
    expect(res.status).toBe(500);
  });

  it("returns 404 for non-/mcp paths", async () => {
    const port = await freePort();
    close = await startHttpTransport(
      buildServer,
      makeConfig(port),
      silentLogger,
    );

    const res = await fetch(`http://127.0.0.1:${port}/nope`, {
      method: "POST",
      body: "{}",
    });
    expect(res.status).toBe(404);
  });

  it("does not route /mcp-prefixed siblings like /mcpFoo (exact-path match)", async () => {
    const port = await freePort();
    close = await startHttpTransport(
      buildServer,
      makeConfig(port),
      silentLogger,
    );

    // Loose startsWith("/mcp") would have routed these into the transport.
    const foo = await fetch(`http://127.0.0.1:${port}/mcpFoo`, {
      method: "POST",
      body: "{}",
    });
    expect(foo.status).toBe(404);

    const bar = await fetch(`http://127.0.0.1:${port}/mcp-extra`, {
      method: "POST",
      body: "{}",
    });
    expect(bar.status).toBe(404);
  });

  it("still routes exact /mcp with a query string", async () => {
    const port = await freePort();
    close = await startHttpTransport(
      buildServer,
      makeConfig(port),
      silentLogger,
    );

    const res = await fetch(`http://127.0.0.1:${port}/mcp?x=1`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify(INIT),
    });
    expect(res.status).toBe(200);
  });
  it("answers 413 for an oversized body instead of buffering it", async () => {
    // Declared length is refused before any byte is read, so the test does not
    // have to push 64 MB across the loopback to prove the cap exists.
    const port = await freePort();
    close = await startHttpTransport(
      buildServer,
      makeConfig(port),
      silentLogger,
    );

    const status = await new Promise<number>((resolve, reject) => {
      const req = httpRequest(
        {
          host: "127.0.0.1",
          port,
          path: "/mcp",
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Content-Length": String(65 * 1024 * 1024),
          },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on("error", reject);
      // Header only: the server must answer without waiting for the body.
      req.flushHeaders();
    });

    expect(status).toBe(413);
  });

  // The SDK compares the Host header as a whole string, port included, so
  // bare "localhost" in allowedHosts never matched `localhost:<port>`.
  it.each(["127.0.0.1", "localhost", "[::1]"])(
    "accepts Host: %s:<port> on a loopback bind",
    async (hostName) => {
      const port = await freePort();
      close = await startHttpTransport(
        buildServer,
        makeConfig(port),
        silentLogger,
      );
      const body = JSON.stringify(INIT);
      const status = await new Promise<number>((resolve, reject) => {
        const req = httpRequest(
          {
            host: "127.0.0.1",
            port,
            path: "/mcp",
            method: "POST",
            headers: {
              Host: `${hostName}:${port}`,
              "Content-Type": "application/json",
              Accept: "application/json, text/event-stream",
              "Content-Length": String(Buffer.byteLength(body)),
            },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on("error", reject);
        req.end(body);
      });
      expect(status).toBe(200);
    },
  );

  it("enforces TM1_MCP_HTTP_ALLOWED_HOSTS (allows listed host and rejects 403 otherwise)", async () => {
    const port = await freePort();
    const cfg = {
      ...makeConfig(port),
      httpAllowedHosts: ["mcp.internal"],
    };
    close = await startHttpTransport(buildServer, cfg, silentLogger);

    const sendWithHost = (hostHeader: string) =>
      new Promise<number>((resolve, reject) => {
        const body = JSON.stringify(INIT);
        const req = httpRequest(
          {
            host: "127.0.0.1",
            port,
            path: "/mcp",
            method: "POST",
            headers: {
              Host: hostHeader,
              "Content-Type": "application/json",
              Accept: "application/json, text/event-stream",
              "Content-Length": String(Buffer.byteLength(body)),
            },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on("error", reject);
        req.end(body);
      });

    expect(await sendWithHost(`mcp.internal:${port}`)).toBe(200);
    expect(await sendWithHost(`evil.example:${port}`)).toBe(403);
  });

  it("answers 2026-07-28 server/discover over stateless HTTP", async () => {
    const port = await freePort();
    close = await startHttpTransport(
      buildServer,
      makeConfig(port),
      silentLogger,
    );

    const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2026-07-28",
        "Mcp-Method": "server/discover",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "server/discover",
        params: {
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      result: {
        supportedVersions: string[];
        _meta?: Record<string, { name?: string }>;
      };
    };
    expect(body.result.supportedVersions).toContain("2026-07-28");
    expect(
      body.result._meta?.["io.modelcontextprotocol/serverInfo"]?.name,
    ).toBe("test-server");
  });
});

it("closes a refused connection without waiting for its body", async () => {
  const port = await freePort();
  const close = await startHttpTransport(
    buildServer,
    makeConfig(port, "right"),
    pino({ level: "silent" }),
  );
  const socket = connect(port, "127.0.0.1");
  try {
    let answer = "";
    socket.on("data", (d) => (answer += String(d)));
    const closed = new Promise<void>((resolve) => {
      socket.on("close", () => resolve());
    });
    socket.write(
      "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\n" +
        "Authorization: Bearer wrong\r\nContent-Length: 60000000\r\n\r\n",
    );
    await closed;
    expect(answer).toMatch(/^HTTP\/1\.1 401 /);
  } finally {
    socket.destroy();
    await close();
  }
}, 5000);
