// Shared scaffolding for unit tests that drive a TM1Client (or one of its
// layers) against a stubbed fetch, or a single tool handler directly.
import { vi } from "vitest";
import type pino from "pino";
import { z, ZodObject, type ZodRawShape, type ZodTypeAny } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import type { TM1Config } from "../../src/config.js";
import { SessionManager } from "../../src/session-manager.js";
import { TM1Client } from "../../src/tm1-client.js";
import type { ClientSource } from "../../src/tools/define-tool.js";

/**
 * A silent pino stand-in. Module state is per test file (vitest isolates
 * modules), so a file asserting on `mockLogger.warn` sees only its own calls.
 */
export const mockLogger = {
  info: vi.fn(),
  error: vi.fn(),
  warn: vi.fn(),
  debug: vi.fn(),
  fatal: vi.fn(),
  trace: vi.fn(),
  child: vi.fn().mockReturnThis(),
  level: "silent",
  flush: vi.fn(),
} as unknown as pino.Logger;

/** A fetch `Response` stub whose body is `body` as JSON. */
export function mockResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? "OK" : "Error",
    headers: new Headers(),
    text: vi.fn().mockResolvedValue(JSON.stringify(body)),
    json: vi.fn().mockResolvedValue(body),
  } as unknown as Response;
}

/** A 204 (or other empty-body) response: no text, json rejects. */
export function mockEmpty(status = 204): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: "No Content",
    headers: new Headers(),
    text: vi.fn().mockResolvedValue(""),
    json: vi.fn().mockRejectedValue(new Error("No content")),
  } as unknown as Response;
}

/**
 * A SessionManager that never reaches the network: `ensureSession` resolves
 * to `cookie`, the 401 re-login (`authenticate`) to `reauth`, and keep-alive
 * is a no-op.
 */
export function stubSession(
  config: TM1Config,
  cookie = "session123",
  reauth = cookie,
): SessionManager {
  const sm = new SessionManager(config, mockLogger);
  vi.spyOn(sm, "ensureSession").mockResolvedValue(cookie);
  vi.spyOn(sm, "authenticate").mockResolvedValue(reauth);
  vi.spyOn(sm, "startKeepAlive").mockImplementation(() => {});
  vi.spyOn(sm, "stopKeepAlive").mockImplementation(() => {});
  return sm;
}

/** A TM1Client over {@link stubSession}, talking to whatever fetch is stubbed. */
export function stubbedClient(config: TM1Config, cookie?: string): TM1Client {
  return new TM1Client(config, stubSession(config, cookie), mockLogger);
}

/** A tool handler as registered through `server.registerTool(name, config, cb)`. */
export type ToolCb<A = Record<string, unknown>> = (
  args: A,
  extra: Record<string, unknown>,
) => Promise<{
  isError?: boolean;
  content: Array<{ type: string; text: string }>;
}>;

/**
 * The raw shape behind a registered input.
 */
export function shapeOf(input: unknown): Record<string, ZodTypeAny> {
  if (input instanceof ZodObject) return input.shape;
  if (input && typeof input === "object" && "shape" in input) {
    return (input as { shape: Record<string, ZodTypeAny> }).shape;
  }
  return input as Record<string, ZodTypeAny>;
}

/**
 * Register one tool against a fake server and hand back what the SDK would
 * hold: its raw input shape and its handler.
 */
export function captureTool<A = Record<string, unknown>, S = ClientSource>(
  register: (server: McpServer, source: S) => void,
  source: S,
): { schema: ZodRawShape; cb: ToolCb<A> } {
  let captured: { schema: ZodRawShape; cb: ToolCb<A> } | undefined;
  const server = {
    registerTool: (
      _n: string,
      cfg: { inputSchema: ZodRawShape },
      cb: ToolCb<A>,
    ) => {
      captured = { schema: cfg.inputSchema, cb };
    },
  } as unknown as McpServer;
  register(server, source);
  if (!captured) throw new Error("tool was not registered");
  return captured;
}

/**
 * {@link captureTool}, returning a one-argument caller that parses its input
 * through the tool's schema first — so zod defaults apply, as through the SDK.
 */
export function captureParsedTool<R = unknown, S = ClientSource>(
  register: (server: McpServer, source: S) => void,
  source: S,
): (args: Record<string, unknown>) => Promise<R> {
  const { schema, cb } = captureTool(register, source);
  const parser = z.object(schema);
  return (args) => cb(parser.parse(args), {}) as Promise<R>;
}
