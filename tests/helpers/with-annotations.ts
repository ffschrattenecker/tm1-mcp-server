import type pino from "pino";
import type { McpServer } from "@modelcontextprotocol/server";
import type { ZodRawShape } from "zod";
import { DEFAULT_MAX_RESPONSE_CHARS } from "../../src/config.js";
import {
  prepareToolRegistration,
  type ToolCallback,
} from "../../src/tools/with-annotations.js";

/**
 * Test-only McpServer Proxy wrapping `registerTool` with `prepareToolRegistration`.
 */
export function withAnnotations(
  server: McpServer,
  logger: pino.Logger,
  mode: "readwrite" | "sandbox" | "readonly",
  responseMode: "legacy" | "structured" = "legacy",
  maxResponseChars: number = DEFAULT_MAX_RESPONSE_CHARS,
): McpServer {
  const originalRegisterTool = server.registerTool.bind(server) as (
    ...args: unknown[]
  ) => unknown;

  return new Proxy(server, {
    get(target, prop, receiver) {
      if (prop !== "registerTool") {
        return Reflect.get(target, prop, receiver) as unknown;
      }
      return (
        name: string,
        rawConfig: {
          description?: string;
          inputSchema?: ZodRawShape;
        },
        rawCb: ToolCallback,
      ) => {
        const prepared = prepareToolRegistration(
          name,
          rawConfig.description ?? "",
          rawConfig.inputSchema ?? {},
          rawCb,
          { logger, mode, responseMode, maxResponseChars },
        );
        if (!prepared) return undefined;
        const config: Record<string, unknown> = {
          title: prepared.title,
          description: prepared.description,
          inputSchema: prepared.slimInputSchema,
          annotations: prepared.annotations,
        };
        return originalRegisterTool(name, config, prepared.wrappedCb);
      };
    },
  });
}
