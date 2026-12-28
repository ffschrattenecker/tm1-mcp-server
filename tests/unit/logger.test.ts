import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pino from "pino";
import { describe, it, expect, afterEach } from "vitest";
import { flushLogs } from "../../src/logger.js";

const CHILD = fileURLToPath(
  new URL("./fixtures/logger-child.ts", import.meta.url),
);
const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));

let tmp: string | undefined;
afterEach(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true });
  tmp = undefined;
});

function runChild(
  env: Record<string, string>,
): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", CHILD], {
      cwd: REPO_ROOT,
      env: { ...process.env, ...env },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stderr }));
  });
}

function messages(text: string): string[] {
  return text
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => (JSON.parse(line) as { msg: string }).msg);
}

describe("createLogger output", () => {
  it("writes every line, including the shutdown line, to stderr and the file", async () => {
    tmp = mkdtempSync(join(tmpdir(), "tm1-logger-"));
    const file = join(tmp, "server.log");
    const { code, stderr } = await runChild({
      LOG_CHILD_FILE: file,
      LOG_CHILD_LINES: "500",
    });

    expect(code).toBe(0);
    const expected = [
      ...Array.from({ length: 500 }, (_, i) => `line ${i}`),
      "Shutting down TM1 MCP Server",
    ];
    expect(messages(stderr)).toEqual(expected);
    expect(messages(readFileSync(file, "utf8"))).toEqual(expected);
  });

  it("writes to stderr only when no log file is configured", async () => {
    const { code, stderr } = await runChild({ LOG_CHILD_LINES: "2" });

    expect(code).toBe(0);
    expect(messages(stderr)).toEqual([
      "line 0",
      "line 1",
      "Shutting down TM1 MCP Server",
    ]);
  });

  it("keeps stderr logging and exits cleanly when the log file cannot be opened", async () => {
    tmp = mkdtempSync(join(tmpdir(), "tm1-logger-"));
    const file = join(tmp, "missing-dir", "server.log");
    const { code, stderr } = await runChild({
      LOG_CHILD_FILE: file,
      LOG_CHILD_LINES: "2",
    });

    expect(code).toBe(0);
    expect(messages(stderr)).toContain("Shutting down TM1 MCP Server");
    expect(stderr).toContain("file logging disabled");
    expect(existsSync(file)).toBe(false);
  });
});

describe("flushLogs", () => {
  it("gives up after timeoutMs when the flush never completes", async () => {
    let flushes = 0;
    const stalled = { write: () => {}, flush: () => void flushes++ };
    await flushLogs(pino({}, stalled), 20);
    expect(flushes).toBe(1);
  });

  it("resolves when the flush throws", async () => {
    const broken = {
      write: () => {},
      flush: () => {
        throw new Error("closed");
      },
    };
    await expect(flushLogs(pino({}, broken), 60_000)).resolves.toBeUndefined();
  });
});
