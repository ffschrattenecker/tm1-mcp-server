import { describe, it, expect } from "vitest";
import { runPreflight } from "../../src/tools/ti-development/preflight.js";
import { registerUpsertProcess } from "../../src/tools/ti-development/upsert-process.js";
import type { TM1Client } from "../../src/tm1-client.js";
import { captureParsedTool } from "../helpers/client-harness.js";

interface Calls {
  check: unknown[];
  writes: string[];
}

function client(
  opts: {
    cubes?: string[];
    exists?: boolean;
    installed?: { prolog: string; epilog: string };
    syntaxOk?: boolean;
  },
  calls: Calls,
) {
  return {
    cubes: {
      list: async () => (opts.cubes ?? []).map((name) => ({ name })),
    },
    dimensions: { list: async () => [] },
    processes: {
      check: async (input: unknown) => {
        calls.check.push(input);
        return opts.syntaxOk === false
          ? {
              success: false,
              errors: [{ procedure: "Prolog", lineNumber: 1, message: "bad" }],
            }
          : { success: true, errors: [] };
      },
      exists: async () => opts.exists ?? false,
      getCode: async () => ({
        prolog: opts.installed?.prolog ?? "",
        metadata: "",
        data: "",
        epilog: opts.installed?.epilog ?? "",
      }),
      getParameters: async () => [],
      getVariables: async () => [],
      create: async () => void calls.writes.push("create"),
      updateCode: async () => void calls.writes.push("updateCode"),
    },
  } as unknown as TM1Client;
}

describe("runPreflight", () => {
  it("fails on a syntax error from TM1's native CompileProcess check", async () => {
    const calls: Calls = { check: [], writes: [] };
    const failure = await runPreflight(client({ syntaxOk: false }, calls), {
      name: "P",
      prolog: "x",
      metadata: "",
      data: "",
      epilog: "",
    });
    expect(failure).toMatchObject({
      stage: "preflight",
      check: "syntax",
      code: "VALIDATION_ERROR",
    });
    expect(failure?.errors).toHaveLength(1);
    expect(failure?.hint).toContain("preflight:false");
  });

  it("passes when TM1 syntax check succeeds (without static reference checks)", async () => {
    const calls: Calls = { check: [], writes: [] };
    expect(
      await runPreflight(client({ cubes: [] }, calls), {
        name: "P",
        prolog: "CellPutN(1, 'AnyCube', 'a');",
        metadata: "",
        data: "",
        epilog: "",
      }),
    ).toBeUndefined();
  });
});

describe("tm1_upsert_process preflight", () => {
  function call(c: TM1Client, args: Record<string, unknown>) {
    const h = captureParsedTool(registerUpsertProcess, c);
    return h(args) as Promise<{
      isError?: boolean;
      content: Array<{ text: string }>;
    }>;
  }

  it("defaults preflight to false and writes without calling check", async () => {
    const calls: Calls = { check: [], writes: [] };
    await call(client({ exists: false }, calls), {
      processName: "P",
      prolog: "CellGetN('Gone', 'a');",
    });
    expect(calls.check).toEqual([]);
    expect(calls.writes).toEqual(["create", "updateCode"]);
  });

  it("checks the installed tabs when preflight:true, and writes nothing on syntax failure", async () => {
    const calls: Calls = { check: [], writes: [] };
    const res = await call(
      client(
        {
          exists: true,
          syntaxOk: false,
          installed: { prolog: "", epilog: "CellGetN('Gone', 'a');" },
        },
        calls,
      ),
      {
        processName: "P",
        prolog: "CellGetN('Sales', 'a');",
        preflight: true,
      },
    );
    expect(calls.check[0]).toMatchObject({
      prolog: "CellGetN('Sales', 'a');",
      epilog: "CellGetN('Gone', 'a');",
    });
    expect(res.isError).toBe(true);
    expect(JSON.parse(res.content[0].text)).toMatchObject({
      stage: "preflight",
      check: "syntax",
    });
    expect(calls.writes).toEqual([]);
  });

  it("preflight:false skips the syntax check", async () => {
    const calls: Calls = { check: [], writes: [] };
    await call(client({ exists: false, syntaxOk: false }, calls), {
      processName: "P",
      prolog: "x",
      preflight: false,
    });
    expect(calls.check).toEqual([]);
    expect(calls.writes).toEqual(["create", "updateCode"]);
  });
});
