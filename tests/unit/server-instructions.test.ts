import { describe, it, expect } from "vitest";
import pino from "pino";
import { ConnectionRegistry } from "../../src/connections.js";
import type { TM1Client } from "../../src/tm1-client.js";
import { serverInstructions } from "../../src/server-instructions.js";
import { modeForRegistry } from "../../src/tools/compiled-surface.js";

function instructionsFor(env: Record<string, string>): string {
  const registry = ConnectionRegistry.fromEnvironment(
    {
      TM1_BASE_URL: "https://tm1.example:8010",
      TM1_USER: "u",
      TM1_PASSWORD: "p",
      ...env,
    },
    pino({ level: "silent" }),
  );
  return serverInstructions(registry, { mode: modeForRegistry(registry) });
}

describe("server instructions: connection names", () => {
  const client = { version: 12 } as TM1Client;

  it("states the usable connection names once when there are several", () => {
    const registry = ConnectionRegistry.of([
      { name: "dev", client, mode: "readwrite" },
      { name: "prod", client, mode: "readonly" },
    ]);
    const text = serverInstructions(registry, { mode: "readwrite" });
    expect(text).toContain("Connections: dev, prod");
    expect(text).toContain("tm1_list_connections");
  });

  it("names nothing with a single connection", () => {
    const registry = ConnectionRegistry.of([
      { name: "dev", client, mode: "readwrite" },
    ]);
    const text = serverInstructions(registry, { mode: "readwrite" });
    expect(text).not.toContain("Connections:");
    expect(text).not.toContain("dev");
  });

  it("names nothing while no connection is usable", () => {
    const text = serverInstructions(ConnectionRegistry.of([]), {
      mode: "readonly",
    });
    expect(text).not.toContain("Connections:");
    expect(text).toContain("tm1_list_connections");
  });
});

describe("server instructions: hidden write tools", () => {
  it("explains the default readonly mode and how to leave it", () => {
    const text = instructionsFor({});
    expect(text).toContain("Read-only mode");
    expect(text).toContain("TM1_MODE=readwrite");
  });

  it("gives the prod lock as the reason, not TM1_MODE", () => {
    const text = instructionsFor({
      TM1_MODE: "readwrite",
      TM1_ENVIRONMENT: "prod",
    });
    expect(text).toContain("Read-only mode");
    expect(text).toContain("TM1_ALLOW_PROD_WRITES=true");
    expect(text).not.toContain("TM1_MODE=readwrite");
  });

  it("has its own wording for sandbox mode", () => {
    const text = instructionsFor({ TM1_MODE: "sandbox" });
    expect(text).toContain("Sandbox mode");
    expect(text).not.toContain("Read-only mode");
  });

  it("adds nothing in readwrite mode", () => {
    const text = instructionsFor({ TM1_MODE: "readwrite" });
    expect(text).not.toMatch(/hidden|TM1_MODE/);
  });
});
