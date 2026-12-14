// A deploy must be able to REMOVE what the source no longer has. TM1 applies
// `Parameters: []`, `Variables: []` and `DataSource: {Type: "None"}` (measured
// on 11.8 and 12.5 on 2026-09-25); the tools used to skip exactly those
// calls, so a removed parameter or a source switched to None stayed on the
// server while the deploy reported success.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { TM1Client } from "../../src/tm1-client.js";
import { registerUpsertProcess } from "../../src/tools/ti-development/upsert-process.js";
import { registerImportProcessFromGit } from "../../src/tools/ti-development/import-process-from-git.js";
import { registerImportProFile } from "../../src/tools/ti-development/import-pro-file.js";
import { registerInstallProBundle } from "../../src/tools/ti-development/install-pro-bundle.js";
import { registerSearchCode } from "../../src/tools/ti-development/search-code.js";
import type { ToolRegistrar } from "../../src/tools/define-tool.js";
import { captureTool } from "../helpers/client-harness.js";
import { ProcessVariablesInputSchema } from "../../src/schemas/processes.js";
import { serializeToPro } from "../../src/lib/pro-serializer.js";
import { parseProcessFromGit } from "../../src/lib/git-process.js";

// These are overwrites: the fork asks for confirm and backs the installed
// version up first. Neither is what this file tests.
const savedBackupDir = process.env.TM1_PROCESS_BACKUP_DIR;
beforeEach(() => {
  process.env.TM1_PROCESS_BACKUP_DIR = "off";
});
afterEach(() => {
  if (savedBackupDir === undefined) delete process.env.TM1_PROCESS_BACKUP_DIR;
  else process.env.TM1_PROCESS_BACKUP_DIR = savedBackupDir;
});

const IGNORED = "IgnoredInputVarName=vsOld\fVarType=32\fColType=1165\f";
const NORMAL = "VarType=32\fColType=827\f";

function harness(
  register: ToolRegistrar,
  opts: {
    exists: boolean;
    serverUIData?: string[];
    installedVars?: Array<{
      name: string;
      type: "String" | "Numeric";
      position: number;
    }>;
  },
) {
  const calls: Array<[string, ...unknown[]]> = [];
  const rec =
    (name: string) =>
    async (...args: unknown[]) => {
      calls.push([name, ...args]);
    };
  const processes = {
    exists: async (name: string) => {
      calls.push(["exists", name]);
      return opts.exists;
    },
    list: async () => (opts.exists ? [{ name: "Load.Sales" }] : []),
    create: rec("create"),
    update: rec("update"),
    check: async (input: unknown) => {
      calls.push(["check", input]);
      return { success: true, errors: [] };
    },
    getCode: async () => ({
      prolog: "",
      metadata: "",
      data: "",
      epilog: "",
    }),
    getParameters: async () => [],
    getVariables: async () => opts.installedVars ?? [],
    getDataSource: async () => ({ type: "None" }),
    getVariableLayout: async () => ({
      variables: opts.installedVars ?? [],
      ignoredColumns: (opts.serverUIData ?? [])
        .map((u, i) => ({ position: i + 1, u }))
        .filter((c) => c.u.includes("ColType=1165")),
      ...(opts.serverUIData ? { variablesUIData: opts.serverUIData } : {}),
    }),
  };
  const { cb } = captureTool(register, { processes } as unknown as TM1Client);
  const call = cb;
  return {
    calls,
    run: async (args: Record<string, unknown>) =>
      JSON.parse(
        (await call({ confirm: "Load.Sales", ...args }, {})).content[0].text,
      ) as Record<string, unknown>,
    of: (name: string) => calls.filter((c) => c[0] === name),
  };
}

describe("tm1_upsert_process", () => {
  it("variables: [] is sent, like parameters: []", async () => {
    const h = harness(registerUpsertProcess, { exists: true });
    const out = await h.run({
      processName: "Load.Sales",
      variables: [],
      mode: "update",
    });
    expect(h.of("update")).toEqual([
      ["update", "Load.Sales", { variables: [] }],
    ]);
    expect(out.appliedSteps).toEqual(["updateProcess"]);
    expect(out.updatedParts).toEqual(["variables"]);
  });

  it("variables: [] is preserved in preflight and dryRun instead of falling back to installed variables", async () => {
    const installedVars = [
      { name: "vRegion", type: "String" as const, position: 1 },
    ];
    const hPre = harness(registerUpsertProcess, {
      exists: true,
      installedVars,
    });
    await hPre.run({
      processName: "Load.Sales",
      variables: [],
      mode: "update",
      preflight: true,
    });
    expect(hPre.of("check")[0]?.[1]).toMatchObject({ variables: [] });

    const hDry = harness(registerUpsertProcess, {
      exists: true,
      installedVars,
    });
    const dryOut = await hDry.run({
      processName: "Load.Sales",
      variables: [],
      mode: "update",
      dryRun: true,
    });
    expect(hDry.of("check")[0]?.[1]).toMatchObject({ variables: [] });
    expect((dryOut.diff as Record<string, unknown>).identical).toBe(false);
    expect((dryOut.diff as Record<string, unknown>).variables).toBeDefined();
  });

  it("passes variablesUIData through verbatim", async () => {
    const h = harness(registerUpsertProcess, { exists: true });
    await h.run({
      processName: "Load.Sales",
      variables: [{ name: "v1", type: "String", position: 2 }],
      variablesUIData: [IGNORED, NORMAL],
      mode: "update",
    });
    expect(h.of("update")[0]?.[2]).toMatchObject({
      variables: [{ name: "v1", type: "String", position: 2 }],
      variablesUIData: [IGNORED, NORMAL],
    });
  });

  it("warns when the kept column layout no longer fits the new variables", async () => {
    const h = harness(registerUpsertProcess, {
      exists: true,
      serverUIData: [NORMAL, IGNORED, NORMAL, NORMAL],
    });
    const out = await h.run({
      processName: "Load.Sales",
      variables: [{ name: "v1", type: "String", position: 1 }],
      mode: "update",
    });
    expect(out.warning).toMatch(/3 used and 1 ignored/);
  });

  it("stays quiet when the kept layout still fits", async () => {
    const h = harness(registerUpsertProcess, {
      exists: true,
      serverUIData: [NORMAL, IGNORED],
    });
    const out = await h.run({
      processName: "Load.Sales",
      variables: [{ name: "v1", type: "String", position: 1 }],
      mode: "update",
    });
    expect(out.warning).toBeUndefined();
  });
});

describe("imports apply empty lists and a None source", () => {
  it("tm1_import_process_from_git", async () => {
    const h = harness(registerImportProcessFromGit, { exists: true });
    await h.run({
      jsonContent: JSON.stringify({
        name: "Load.Sales",
        hasSecurityAccess: false,
        dataSource: { type: "None" },
        parameters: [],
        variables: [],
      }),
      tiContent: "#region Prolog\r\n#endregion\r\n",
      mode: "update",
      preflight: false,
    });
    expect(h.of("update")).toHaveLength(1);
    expect(h.of("update")[0]?.[2]).toMatchObject({
      parameters: [],
      variables: [],
      dataSource: { type: "None" },
      hasSecurityAccess: false,
    });
  });

  it("tm1_import_pro_file uses exists() instead of list() and sends a single PATCH", async () => {
    const h = harness(registerImportProFile, { exists: true });
    await h.run({
      content: [
        `602,"Load.Sales"`,
        `562,"NULL"`,
        `572,0`,
        `573,0`,
        `574,0`,
        `575,0`,
      ].join("\n"),
      mode: "update",
      preflight: false,
    });
    expect(h.of("exists")).toEqual([["exists", "Load.Sales"]]);
    expect(h.of("update")).toHaveLength(1);
    expect(h.of("update")[0]?.[2]).toMatchObject({
      parameters: [],
      variables: [],
      dataSource: { type: "None" },
    });
  });
});

// The .pro footer (576 UIData, 1217 HasSecurityAccess) and the 582 block are
// tested in the parser and serializer on their own; this runs the import
// handler, where they have to reach the service unchanged.
describe("tm1_import_pro_file carries the footer and the column layout", () => {
  it("passes false, an empty UIData and 582,0 through to a new process", async () => {
    const h = harness(registerImportProFile, { exists: false });
    await h.run({
      content: serializeToPro({
        name: "Load.Sales",
        variablesUIData: [],
        uiData: "",
        hasSecurityAccess: false,
      }),
      mode: "create",
      preflight: false,
    });
    expect(h.of("create")).toHaveLength(1);
    expect(h.of("update")).toHaveLength(1);
    expect(h.of("update")[0]?.[2]).toMatchObject({
      variablesUIData: [],
      uiData: "",
      hasSecurityAccess: false,
    });
  });

  it("leaves both alone when the file has neither", async () => {
    const h = harness(registerImportProFile, { exists: true });
    await h.run({
      content: serializeToPro({ name: "Load.Sales" }),
      mode: "update",
      preflight: false,
    });
    const patch = h.of("update")[0]?.[2] as Record<string, unknown>;
    expect(patch.variablesUIData).toBeUndefined();
    expect(patch.uiData).toBeUndefined();
    expect(patch.hasSecurityAccess).toBeUndefined();
  });
});

describe("variable position validation across upsert, check, and git", () => {
  it.each([
    [
      "duplicate positions",
      [
        { name: "vRegion", type: "String", position: 1 },
        { name: "vProduct", type: "String", position: 1 },
      ],
    ],
    ["position 0", [{ name: "vRegion", type: "String", position: 0 }]],
  ])("rejects %s in upsert, check, and git", async (_label, variables) => {
    expect(ProcessVariablesInputSchema.safeParse(variables).success).toBe(
      false,
    );

    expect(() =>
      parseProcessFromGit(
        JSON.stringify({
          name: "Load.Sales",
          dataSource: { type: "None" },
          parameters: [],
          variables,
        }),
        "#region Prolog\r\n#endregion\r\n",
      ),
    ).toThrow(/variables/i);
  });
});

describe("tm1_install_pro_bundle case/space-insensitive lookup & error processName", () => {
  let tmpDir: string;
  const savedAllowPaths = process.env.TM1_ALLOWED_PATHS;
  beforeEach(() => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), "tm1-bundle-test-"));
    process.env.TM1_ALLOWED_PATHS = tmpDir;
  });
  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
    if (savedAllowPaths === undefined) delete process.env.TM1_ALLOWED_PATHS;
    else process.env.TM1_ALLOWED_PATHS = savedAllowPaths;
  });

  it("matches installed names case/space-insensitively in overwrites and loop, and preserves processName on error", async () => {
    writeFileSync(
      path.join(tmpDir, "LoadSales.pro"),
      serializeToPro({ name: "Load Sales" }),
    );
    writeFileSync(
      path.join(tmpDir, "LoadRegion.pro"),
      serializeToPro({ name: "Load Region" }),
    );

    const calls: unknown[] = [];
    const { cb } = captureTool(registerInstallProBundle, {
      processes: {
        list: async (opts?: unknown) => {
          calls.push(["list", opts]);
          return [{ name: "loadsales" }];
        },
        create: async () => undefined,
        update: async (name: string) => {
          if (name === "Load Region") throw new Error("boom");
        },
      },
    } as unknown as TM1Client);

    const res = JSON.parse(
      (await cb({ directory: tmpDir, continueOnError: true }, {})).content[0]
        .text,
    );
    expect(calls[0]).toEqual(["list", { namesOnly: true }]);
    expect(res.overwrites).toEqual(["Load Sales"]);
    expect(res.results).toEqual([
      expect.objectContaining({
        processName: "Load Region",
        status: "error",
        error: "boom",
      }),
      expect.objectContaining({ processName: "Load Sales", status: "updated" }),
    ]);
  });
});

describe("tm1_search_code tab projection", () => {
  it("passes searchTabs to getAllCode(includeControl, undefined, searchTabs)", async () => {
    const calls: unknown[] = [];
    const { cb } = captureTool(registerSearchCode, {
      processes: {
        getAllCode: async (
          includeControl?: boolean,
          top?: number,
          tabs?: ReadonlyArray<string>,
        ) => {
          calls.push([includeControl, top, tabs]);
          return [
            {
              name: "Sales.Load",
              prolog: "CellPutN(1, 'Sales', 'Region');",
              metadata: "",
              data: "",
              epilog: "",
              hasSecurityAccess: false,
            },
          ];
        },
      },
    } as unknown as TM1Client);

    const res = JSON.parse(
      (
        await cb(
          {
            pattern: "CellPutN",
            includeControl: false,
            tabs: ["prolog", "epilog"],
          },
          {},
        )
      ).content[0].text,
    );
    expect(calls[0]).toEqual([false, undefined, ["prolog", "epilog"]]);
    expect(res.matchCount).toBe(1);
  });
});
