import { describe, it, expect, vi, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { qualifyMdxMember } from "../../src/lib/mdx.js";
import { buildSampleCellsMdx } from "../../src/lib/sample-cells.js";
import {
  maskCodeLine,
  maskSecretsDeep,
  maskSecretValues,
} from "../../src/lib/mask-secrets.js";
import { compileUserRegex } from "../../src/lib/safe-regex.js";
import { shapeBody } from "../../src/tools/rest/shape.js";
import { planRead, planWrite } from "../../src/tools/rest/guard.js";
import { readLocalTextFile } from "../../src/tools/local-file.js";
import { registerManageSandbox } from "../../src/tools/sandboxes/manage-sandbox.js";
import { buildCallGraph } from "../../src/lib/callgraph/callGraph.js";
import type { ReferenceIndex } from "../../src/lib/callgraph/referenceIndex.js";
import {
  runWithCallerPrincipal,
  Tm1TaskManager,
} from "../../src/tasks/tm1-task-manager.js";
import { FileService } from "../../src/tm1-client/services/file-service.js";
import type { TM1HttpClient } from "../../src/tm1-client/http.js";
import type { TM1Client } from "../../src/tm1-client.js";
import { captureTool } from "../helpers/client-harness.js";

const tmpDirs: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("security hardening regressions", () => {
  describe("MDX injection prevention", () => {
    it("escapes bracket injection in qualifyMdxMember and rejects cross-dimension refs", () => {
      const escaped = qualifyMdxMember("Account", "A] + {[Other].[X]");
      expect(escaped).toBe("[Account].[A]] + {[Other]].[X]]]");
      expect(() => qualifyMdxMember("Account", "[OtherDim].[Secret]")).toThrow(
        /does not match cube dimension/i,
      );
    });

    it("escapes dimension and member names in buildSampleCellsMdx", () => {
      const { mdx } = buildSampleCellsMdx({
        cubeName: "Sales]1",
        dimensions: ["Dim]A", "DimB"],
        maxCells: 10,
        filters: { "Dim]A": ["Elem]1"] },
        leavesOnly: false,
      });
      expect(mdx).toContain("[Dim]]A].[Elem]]1]");
      expect(mdx).toContain("FROM [Sales]]1]");
    });
  });

  describe("secret masking", () => {
    it("masks JSON-quoted secrets, pwd=, Authorization, Cookie, and URL credentials", () => {
      const raw =
        '{"password":"s3cr3t"} pwd=letmein Authorization: Bearer tok123 Cookie: TM1SessionId=abc999 https://svc:p4ss@tm1.example.com/api';
      const masked = maskSecretValues(raw);
      expect(masked).not.toContain("s3cr3t");
      expect(masked).not.toContain("letmein");
      expect(masked).not.toContain("tok123");
      expect(masked).not.toContain("abc999");
      expect(masked).not.toContain("p4ss");
      expect(masked).toContain("***");
    });

    it("masks TI escaped-quote secrets, ODBCOpenEx, and ExecuteCommand password flags", () => {
      const odbc = maskCodeLine("ODBCOpenEx('dsn', 'user', 'pa''ss');");
      expect(odbc).not.toContain("pa''ss");
      expect(odbc).toContain("***");

      const exec = maskCodeLine(
        "ExecuteCommand('cli.exe --password=supersecret -p tok', 1);",
      );
      expect(exec).not.toContain("supersecret");
      expect(exec).not.toContain("tok");
    });

    it("handles cyclic objects, prototype keys, and { Name, Value } pairs in maskSecretsDeep", () => {
      const cyclic: Record<string, unknown> = {
        Name: "pPassword",
        Value: "topsecret",
      };
      cyclic.self = cyclic;
      const out = maskSecretsDeep(cyclic) as Record<string, unknown>;
      expect(out.Value).toBe("***");
      expect(out.self).toBe("[Circular]");
      expect(Object.prototype.hasOwnProperty.call(out, "__proto__")).toBe(
        false,
      );
    });

    it("masks Processes.Code in rest shapeBody", () => {
      const shaped = shapeBody(
        {
          kind: "json",
          json: {
            Name: "Load",
            Code: "ODBCOpen('dsn', 'u', 'verysecret');",
          },
        },
        10_000,
        { code: true },
      );
      const body = shaped.data as Record<string, unknown>;
      expect(String(body.Code)).not.toContain("verysecret");
      expect(String(body.Code)).toContain("***");
    });
  });

  describe("ReDoS static analyzer", () => {
    it("rejects exponential, lookaround, backreference, and oversized patterns", () => {
      expect(() => compileUserRegex("(\\w|\\w){1,26}!")).toThrow();
      expect(() => compileUserRegex(".*a.*a.*a.*a.*a!")).toThrow();
      expect(() => compileUserRegex("(?=a+a+)b")).toThrow();
      expect(() => compileUserRegex("([a-z]+)\\1+")).toThrow();
      expect(() => compileUserRegex("a".repeat(501))).toThrow();
      expect(compileUserRegex("^Load_[A-Za-z0-9_]+$")).toBeInstanceOf(RegExp);
    });
  });

  describe("sandbox bypass & control-char checks", () => {
    it("blocks space-insensitive collision with foreign sandboxes and rejects control chars", async () => {
      const list = vi.fn(async () => [
        { name: "mcp-prod" },
        { name: "mcp -foreign" },
      ]);
      const create = vi.fn(async () => {});
      const client = {
        mode: "sandbox",
        sandboxPrefix: "mcp-",
        sandboxes: {
          list,
          create,
          discardChanges: vi.fn(),
          delete: vi.fn(),
        },
      } as unknown as TM1Client;

      const { cb } = captureTool(registerManageSandbox, client);

      // Space-insensitive collision with unmanaged "mcp -foreign"
      await expect(
        cb({ op: "delete", sandboxName: "mcp-foreign" }, {}),
      ).rejects.toThrow(/resolves to unmanaged sandbox/i);

      // Control character rejected
      await expect(
        cb({ op: "create", sandboxName: "mcp-bad\nname" }, {}),
      ).rejects.toThrow(/control character/i);
    });
  });

  describe("REST guard", () => {
    it("rejects encoded slash traversal and enforces strict compile action", () => {
      expect(() => planRead("Processes('a%2Fb')")).toThrow(/encoded slash/i);
      expect(() => planRead("Processes('P')/tm1.compile('extra')")).toThrow();
      const compile = planWrite("POST", "Processes('P')/tm1.compile");
      expect(compile.method).toBe("POST");
    });
  });

  describe("FileService & local file caps", () => {
    it("rejects backslashes and control characters in FileService paths", async () => {
      const http = {
        request: vi.fn(),
        requestText: vi.fn(),
      } as unknown as TM1HttpClient;
      const files = new FileService(http);
      await expect(files.delete("dir\\evil.csv")).rejects.toThrow(/backslash/i);
      await expect(files.delete("bad\x00.csv")).rejects.toThrow(
        /control character/i,
      );
    });

    it("enforces max-bytes cap in readLocalTextFile", async () => {
      const dir = mkdtempSync(path.join(os.tmpdir(), "tm1-sec-"));
      tmpDirs.push(dir);
      const file = path.join(dir, "big.txt");
      writeFileSync(file, "x".repeat(256), "utf8");
      await expect(readLocalTextFile(file, 64)).rejects.toThrow(/exceeding/i);
    });
  });

  describe("TM1 task principal isolation & callgraph node budget", () => {
    it("isolates tasks across caller principals and caps callgraph nodes", async () => {
      const sessionManager = {
        resolveInfo: () => ({
          name: "dev",
          mode: "read-write",
          environment: "dev",
          version: 12,
        }),
        get: async () => ({
          processes: {
            startExecute: vi.fn(async () => ({
              kind: "async",
              asyncId: "a-1",
              path: "/api/v1/_async('a-1')",
            })),
          },
        }),
      };
      const loggerStub = {
        child: () => ({
          info: vi.fn(),
          warn: vi.fn(),
          error: vi.fn(),
          debug: vi.fn(),
        }),
      };
      const tm = new Tm1TaskManager(
        sessionManager as never,
        {} as never,
        loggerStub as never,
      );
      try {
        const created = await runWithCallerPrincipal("alice", () =>
          tm.startToolTask("tm1_execute_process", { processName: "P" }),
        );
        if (!("taskId" in created)) {
          throw new Error(
            `Expected task creation, got: ${JSON.stringify(created)}`,
          );
        }
        const taskId = created.taskId;
        await expect(
          runWithCallerPrincipal("bob", () => tm.getTask(taskId)),
        ).rejects.toThrow(/Unknown or expired task/i);
      } finally {
        tm.dispose();
      }

      // Diamond DAG with 20 edges per node would explode without maxNodes
      const bySourceProcess = new Map<
        string,
        Array<{
          sourceKind: "process";
          sourceName: string;
          targetKind: "process";
          targetName: string;
          section: string;
          line: number;
          funcName: string;
          snippet: string;
        }>
      >();
      for (let level = 0; level < 6; level++) {
        const src = level === 0 ? "Root" : `N${level}`;
        const edges = [];
        for (let b = 0; b < 4; b++) {
          edges.push({
            sourceKind: "process" as const,
            sourceName: src,
            targetKind: "process" as const,
            targetName: `N${level + 1}`,
            section: "prolog",
            line: b + 1,
            funcName: "ExecuteProcess",
            snippet: `ExecuteProcess('N${level + 1}');`,
          });
        }
        bySourceProcess.set(src.toLowerCase(), edges);
      }
      const index = {
        bySourceProcess,
        byProcess: new Map(),
        byCube: new Map(),
        byDimension: new Map(),
        processParams: new Map(),
        processDefaults: new Map(),
        unresolvedCallsBySourceProcess: new Map(),
        choreTasks: new Map(),
      } as unknown as ReferenceIndex;

      const graph = buildCallGraph(index, "Root", {
        direction: "downstream",
        maxNodes: 15,
      });
      const serialized = JSON.stringify(graph);
      expect(serialized).toContain('"nodeLimitReached":true');
    });
  });
});
