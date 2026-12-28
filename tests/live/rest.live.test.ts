// Live checks for tm1_rest_read / tm1_rest_write: the paths the tool descriptions
// and hints name must work on a real server.
//
// Every object is SANDBOX-prefixed and removed in afterAll (sweepSandbox in
// global-setup is the safety net).
//
// Opt-in: requires TM1_BASE_URL + TM1_USER (see harness.ts). Skips otherwise.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import {
  createCube,
  createDimension,
  dropIfExists,
  getHarness,
  LIVE_ENABLED,
  names,
  restGet,
  restWrite,
  SANDBOX,
  seg,
  type LiveHarness,
} from "./harness.js";

const DIM = `${SANDBOX}_REST_DIM`;
const DIM2 = `${SANDBOX}_REST_DIM2`;
const ALT = `${SANDBOX}_REST_ALT`;
const CUBE = `${SANDBOX}_REST_CUBE`;

describe.skipIf(!LIVE_ENABLED)("live: REST tools", () => {
  let h: LiveHarness;

  const cleanup = async () => {
    await dropIfExists(h, seg("Cubes", CUBE));
    for (const d of [DIM, DIM2]) await dropIfExists(h, seg("Dimensions", d));
  };

  beforeAll(async () => {
    h = await getHarness();
    await cleanup();
    await createDimension(h, DIM, [
      { name: "Total", children: ["A", { name: "B", weight: -1 }] },
      "A",
      "B",
    ]);
    await createDimension(h, DIM2, ["M"]);
    await createCube(h, CUBE, [DIM, DIM2]);
  });

  afterAll(async () => {
    await cleanup();
  });

  describe("reads", () => {
    it("filters control objects out with not startswith(Name,'}')", async () => {
      const all = await names(h, "Cubes");
      const plain = await restGet<Array<{ Name: string }>>(
        h,
        "Cubes?$select=Name&$filter=not startswith(Name,'}')",
      );
      expect(all.some((n) => n.startsWith("}"))).toBe(true);
      expect(plain.some((c) => c.Name.startsWith("}"))).toBe(false);
      expect(plain.map((c) => c.Name)).toContain(CUBE);
    });

    it("needs tolower() for a case-insensitive name match", async () => {
      const lower = DIM.toLowerCase();
      const exact = await restGet<unknown[]>(
        h,
        `Dimensions?$select=Name&$filter=contains(Name,'${lower}')`,
      );
      const folded = await restGet<Array<{ Name: string }>>(
        h,
        `Dimensions?$select=Name&$filter=contains(tolower(Name),'${lower}')`,
      );
      expect(exact).toHaveLength(0);
      expect(folded.map((d) => d.Name)).toContain(DIM);
    });

    it("filters on an enum property given as a plain string", async () => {
      const found = await restGet<Array<{ Name: string }>>(
        h,
        `${seg("Dimensions", DIM)}/${seg("Hierarchies", DIM)}/Elements?$select=Name&$filter=Type eq 'Consolidated'`,
      );
      expect(found.map((e) => e.Name)).toEqual(["Total"]);
    });

    it("names the dimension that lacks an MDX member", async () => {
      const { isError, json } = await h.call("tm1_execute_mdx", {
        mdx: `SELECT {[${DIM}].[Nope]} ON 0 FROM [${CUBE}] WHERE ([${DIM2}].[M])`,
      });
      expect(isError).toBe(true);
      expect(json.hint).toContain(
        `'Nope' does not exist in dimension '${DIM}'`,
      );
      expect(json.hint).toContain("Total");
    });

    it("filters the message log by level (v11)", async (ctx) => {
      if (h.client.version === 12) ctx.skip("v12 serves the log empty");
      const { json } = await h.ok("tm1_query_logs", {
        logType: "message",
        level: "INFO",
        lookbackMinutes: 43200,
        limit: 5,
      });
      expect(json.items.length).toBeGreaterThan(0);
      expect(
        json.items.every((e: { level: string }) => e.level === "Info"),
      ).toBe(true);
    });

    it("reads a cube's dimensions and a hierarchy's elements and edges", async () => {
      const cube = await restGet<{ Dimensions: Array<{ Name: string }> }>(
        h,
        `${seg("Cubes", CUBE)}?$select=Name&$expand=Dimensions($select=Name)`,
      );
      // With sandboxing on, TM1 lists the shared Sandboxes dimension first.
      expect(
        cube.Dimensions.map((d) => d.Name).filter((n) => n !== "Sandboxes"),
      ).toEqual([DIM, DIM2]);

      const hier = `${seg("Dimensions", DIM)}/${seg("Hierarchies", DIM)}`;
      const els = await restGet<Array<{ Name: string; Type: string }>>(
        h,
        `${hier}/Elements?$select=Name,Type`,
      );
      expect(els.map((e) => e.Name).sort()).toEqual(["A", "B", "Total"]);
      const edges = await restGet<
        Array<{ ParentName: string; ComponentName: string; Weight: number }>
      >(h, `${hier}/Edges`);
      expect(edges.find((e) => e.ComponentName === "B")?.Weight).toBe(-1);

      const count = await h.ok("tm1_rest_read", {
        path: `${hier}/Elements/$count`,
      });
      expect(Number(count.json.text ?? count.json.data)).toBe(3);
    });

    // The monitoring paths the prompts and hints name. Shape only, not
    // non-emptiness, where an idle server legitimately returns nothing.
    const monitoring: Array<{
      what: string;
      path: (version: 11 | 12) => string;
      v11Only?: boolean;
      check: (data: unknown) => void;
    }> = [
      {
        what: "the product version from Configuration",
        path: () => "Configuration?$select=ProductVersion",
        check: (cfg) =>
          expect((cfg as { ProductVersion?: string }).ProductVersion).toMatch(
            /\d+\.\d+/,
          ),
      },
      {
        what: "threads (v11) or jobs (v12)",
        path: (v) =>
          v === 12
            ? "Jobs"
            : "Threads?$select=ID,Type,Name,State,Function,ObjectName,ElapsedTime,WaitTime",
        check: (rows) => expect(rows).toBeInstanceOf(Array),
      },
      {
        what: "sessions with their user",
        path: () => "Sessions?$select=ID&$expand=User($select=Name)",
        check: (rows) => expect((rows as unknown[]).length).toBeGreaterThan(0),
      },
      {
        what: "the caller's groups",
        path: () => "ActiveUser/Groups?$select=Name",
        check: (rows) => expect((rows as unknown[]).length).toBeGreaterThan(0),
      },
      {
        what: "the newest message-log entries",
        path: () => "MessageLogEntries?$orderby=TimeStamp desc&$top=5",
        v11Only: true,
        check: (rows) =>
          expect((rows as unknown[]).length).toBeLessThanOrEqual(5),
      },
      {
        what: "the newest audit-log entries (empty if auditing is off)",
        path: () => "AuditLogEntries?$orderby=TimeStamp desc&$top=5",
        v11Only: true,
        check: (rows) => expect(rows).toBeInstanceOf(Array),
      },
    ];

    it.for(monitoring)("reads $what", async ({ path, v11Only, check }, ctx) => {
      if (v11Only && h.client.version === 12)
        ctx.skip("v12 serves the log empty");
      check(await restGet(h, path(h.client.version)));
    });

    it("refuses a raw $batch path with an error envelope and a hint", async () => {
      const r = await h.call("tm1_rest_read", { path: "$batch" });
      expect(r.isError).toBe(true);
      expect(r.json?.code).toBeTruthy();
      expect(r.json.hint).toBeTruthy();
    });

    // v12 deprecated the log collections in 12.0.0: they still answer 200,
    // always empty. An empty result there means "no data", not "nothing
    // happened".
    it("v12 answers the log collections empty", async (ctx) => {
      if (h.client.version !== 12) ctx.skip("v11 serves the logs");
      for (const coll of [
        "MessageLogEntries",
        "AuditLogEntries",
        "TransactionLogEntries",
      ]) {
        expect(await restGet<unknown[]>(h, `${coll}?$top=1`), coll).toEqual([]);
      }
    });

    it("reads the message log with a contains() filter, newest first (v11)", async (ctx) => {
      if (h.client.version === 12) ctx.skip("v12 serves the log empty");
      const rows = await restGet<Array<{ TimeStamp: string; Message: string }>>(
        h,
        "MessageLogEntries?$filter=contains(Message,'TM1')&$orderby=TimeStamp desc&$top=5",
      );
      expect(rows.length).toBeGreaterThan(0);
      const stamps = rows.map((r) => r.TimeStamp);
      expect([...stamps].sort().reverse()).toEqual(stamps);
    });

    it("bounds a transaction-log read by TimeStamp (v11)", async (ctx) => {
      if (h.client.version === 12) ctx.skip("v12 serves the log empty");
      const since = new Date(Date.now() - 3_600_000)
        .toISOString()
        .replace(/\.\d+Z$/, "Z");
      const rows = await restGet<unknown[]>(
        h,
        `TransactionLogEntries?$filter=Cube eq '${CUBE}' and TimeStamp ge ${since}&$orderby=TimeStamp desc&$top=30`,
      );
      expect(Array.isArray(rows)).toBe(true);
    });

    // The masking keys on names: everything under Access/Authentication is
    // masked, IntegratedSecurityMode included, although it is not a secret.
    it("masks the Authentication settings wholesale", async () => {
      const r = await h.ok("tm1_rest_read", {
        path: "ActiveConfiguration/Access/Authentication/IntegratedSecurityMode/$value",
      });
      expect(r.json.text ?? r.json.data).toBe("***");
    });

    it("compiles a process through the read tool", async () => {
      const [proc] = await restGet<Array<{ Name: string }>>(
        h,
        "Processes?$select=Name&$filter=not startswith(Name,'}')&$top=1",
      );
      const r = await h.ok("tm1_rest_read", {
        path: `${seg("Processes", proc.Name)}/tm1.Compile`,
      });
      expect(r.isError).toBe(false);
    });
  });

  describe("writes", () => {
    it("adds an element attribute and patches an element", async () => {
      const hier = `${seg("Dimensions", DIM)}/${seg("Hierarchies", DIM)}`;
      await restWrite(h, "POST", `${hier}/ElementAttributes`, {
        Name: "Caption",
        Type: "Alias",
      });
      const attrs = await names(h, `${hier}/ElementAttributes`);
      expect(attrs).toContain("Caption");
      await restWrite(h, "PATCH", `${hier}/Elements('A')`, { Name: "A" });
    });

    it("adds and deletes a second hierarchy", async () => {
      const dim = seg("Dimensions", DIM);
      await restWrite(h, "POST", `${dim}/Hierarchies`, { Name: ALT });
      expect(await names(h, `${dim}/Hierarchies`)).toContain(ALT);
      await restWrite(h, "DELETE", `${dim}/${seg("Hierarchies", ALT)}`);
      expect(await names(h, `${dim}/Hierarchies`)).not.toContain(ALT);
    });

    // Storage order and display order are separate: tm1.ReorderDimensions
    // changes only the first, and answers the memory change in percent.
    it("reorders storage dimensions and reads the order back", async () => {
      const cube = seg("Cubes", CUBE);
      const storage = async () =>
        (
          await restGet<Array<{ Name: string }>>(
            h,
            `${cube}/tm1.DimensionsStorageOrder()?$select=Name`,
          )
        ).map((d) => d.Name);
      const reorder = (dims: string[]) =>
        restWrite(h, "POST", `${cube}/tm1.ReorderDimensions`, {
          "Dimensions@odata.bind": dims.map((d) => seg("Dimensions", d)),
        });
      expect(await storage()).toEqual([DIM, DIM2]);
      const r = await reorder([DIM2, DIM]);
      expect(typeof r.json.data.value).toBe("number");
      expect(await storage()).toEqual([DIM2, DIM]);
      // Display order leads with Sandboxes when sandboxing is on; storage
      // order never lists it.
      const display = await names(h, `${cube}/Dimensions`);
      expect(display.filter((d) => d !== "Sandboxes")).toEqual([DIM, DIM2]);
      await reorder([DIM, DIM2]);
      expect(await storage()).toEqual([DIM, DIM2]);
    });

    it("answers an error envelope when the thread to cancel does not exist", async (ctx) => {
      if (h.client.version === 12) ctx.skip("v12 has Jobs, not Threads");
      // Never targets a real thread; 999999999 is effectively unassignable.
      const r = await h.call("tm1_rest_write", {
        method: "POST",
        path: "Threads(999999999)/tm1.CancelOperation",
      });
      expect(r.isError).toBe(true);
      expect(r.json.code).toBe("NOT_FOUND");
    });
  });
});
