import { describe, it, expect } from "vitest";
import { matchesElementViolationFilter } from "../helpers/element-violation-filter.js";
import { registerAuditNaming } from "../../src/tools/analysis/audit-naming.js";
import { ElementService } from "../../src/tm1-client/services/element-service.js";
import { captureParsedTool } from "../helpers/client-harness.js";

// audit-naming now scans element names via ElementService.scanElementNames.
// Wrapping the mock's request() in a REAL ElementService keeps the paging /
// $count-probe / truncation logic genuinely exercised by these tests rather
// than reimplemented in the mock.
function elementServiceFrom(
  request: (method: string, path: string) => Promise<unknown>,
): ElementService {
  type Ctor = ConstructorParameters<typeof ElementService>;
  // CellService is a required constructor dependency that scanElementNames
  // never reaches. Leaving it unset keeps the runtime identical to what this
  // test always did and makes the test blow up loudly if that path changes.
  const cells = undefined as unknown as Ctor[1];
  const batch = undefined as unknown as Ctor[2];
  return new ElementService({ request } as unknown as Ctor[0], cells, batch);
}

interface AuditNamingClientStubArgs {
  productVersion: string;
  cubes?: Array<{ name: string }>;
  dimensions?: Array<{ name: string; hierarchies: string[] }>;
  processes?: Array<{ name: string }>;
  chores?: Array<{ name: string }>;
  variables?: Record<string, Array<{ name: string }>>;
  /** Element names per "DimName/HierName" key. Mock honors $top/$skip/$count=true. */
  elementsByHier?: Record<string, Array<string>>;
  views?: Record<string, Array<{ name: string }>>;
  subsets?: Record<string, Array<{ name: string }>>;
}

const ELEMENTS_RE =
  /\/api\/v1\/Dimensions\('([^']+)'\)\/Hierarchies\('([^']+)'\)\/Elements\?(.*)$/;

function makeAuditNamingClientStub(args: AuditNamingClientStubArgs) {
  const request = async (_method: string, path: string) => {
    const m = ELEMENTS_RE.exec(path);
    if (!m) throw new Error(`unexpected path: ${path}`);
    const dim = decodeURIComponent(m[1]);
    const hier = decodeURIComponent(m[2]);
    const names = args.elementsByHier?.[`${dim}/${hier}`] ?? [];
    const qs = new URLSearchParams(m[3]);
    const top = Number(qs.get("$top") ?? names.length);
    const skip = Number(qs.get("$skip") ?? 0);
    const wantCount = qs.get("$count") === "true";
    // The audit asks the server to do the narrowing, so the fake has to narrow
    // too — otherwise the paging and the counts under test would be measured
    // against a response shape no server produces. Same predicate the builder
    // emits; its agreement with checkName is pinned in
    // naming-odata-filter.test.ts, and with TM1 in the live suite.
    const sentFilter = qs.get("$filter");
    const matching = sentFilter
      ? names.filter((n) => matchesElementViolationFilter(n))
      : names;
    const value = matching.slice(skip, skip + top).map((Name) => ({ Name }));
    return wantCount ? { "@odata.count": matching.length, value } : { value };
  };
  return {
    server: { getInfo: async () => ({ productVersion: args.productVersion }) },
    cubes: { list: async () => args.cubes ?? [] },
    dimensions: { list: async () => args.dimensions ?? [] },
    processes: {
      list: async () => args.processes ?? [],
      getVariables: async (p: string) => args.variables?.[p] ?? [],
      getAllVariables: async (includeControl = false) => {
        const m = new Map<string, Array<{ name: string }>>();
        for (const [p, vars] of Object.entries(args.variables ?? {})) {
          if (!includeControl && p.startsWith("}")) continue;
          m.set(p, vars);
        }
        return m;
      },
    },
    chores: { list: async () => args.chores ?? [] },
    views: {
      list: async (cube: string) => args.views?.[cube] ?? [],
      listAllNames: async () => {
        const m = new Map<string, string[]>();
        for (const [cube, vs] of Object.entries(args.views ?? {})) {
          m.set(
            cube,
            vs.map((v) => v.name),
          );
        }
        return m;
      },
    },
    subsets: {
      list: async (dim: string, hier: string) =>
        args.subsets?.[`${dim}/${hier}`] ?? [],
      listAllNames: async () => {
        const m = new Map<string, string[]>();
        for (const [key, ss] of Object.entries(args.subsets ?? {})) {
          const [d, h] = key.split("/");
          m.set(
            `${d}|${h}`,
            ss.map((s) => s.name),
          );
        }
        return m;
      },
    },
    request,
    elements: elementServiceFrom(request),
  } as unknown as Parameters<typeof registerAuditNaming>[1];
}

interface FindingGroup {
  objectKind: string;
  parent?: string;
  dimension?: string;
  hierarchy?: string;
  ruleBreakdown: Record<string, number>;
  sampleNames: string[];
  totalCount: number;
}

interface AuditNamingResult {
  status: string;
  detectedMajor: number;
  invalidCount: number;
  truncated: boolean;
  findings?: Array<{
    objectKind: string;
    objectName: string;
    violations: Array<{ rule: string }>;
  }>;
  findingsByGroup?: FindingGroup[];
  scanned: Record<string, number>;
  summary: { byKind: Record<string, number>; byRule: Record<string, number> };
  elementsTruncated: Array<{
    dimension: string;
    hierarchy: string;
    elementCount: number;
    scannedCount: number;
  }>;
  totalElementsInScope: number;
}

/** Run tm1_audit_naming against a stub and parse its JSON result. */
async function audit(
  tm1: Parameters<typeof registerAuditNaming>[1],
  args: Record<string, unknown> = {},
): Promise<AuditNamingResult> {
  const call = captureParsedTool(registerAuditNaming, tm1);
  const raw = (await call(args)) as { content: Array<{ text: string }> };
  return JSON.parse(raw.content[0].text);
}

describe("tm1_audit_naming tool", () => {
  it("returns pass when all objects are clean", async () => {
    const out = await audit(
      makeAuditNamingClientStub({
        productVersion: "11.8.01100",
        cubes: [{ name: "Sales" }, { name: "Forecast" }],
        dimensions: [{ name: "Product", hierarchies: ["Product"] }],
        processes: [{ name: "Load_Actuals" }],
        chores: [{ name: "Nightly" }],
      }),
    );
    expect(out.status).toBe("pass");
    expect(out.invalidCount).toBe(0);
  });

  it("flags reserved char in cube name and control prefix", async () => {
    const out = await audit(
      makeAuditNamingClientStub({
        productVersion: "11.8.01100",
        cubes: [{ name: "Bad;Cube" }, { name: "}Hidden" }],
      }),
      { includeControl: true },
    );
    expect(out.status).toBe("fail");
    expect(out.invalidCount).toBe(2);
    const rules = (out.findings ?? []).flatMap((f) =>
      f.violations.map((v) => v.rule),
    );
    expect(rules).toContain("server_reserved_char");
    expect(rules).toContain("leading_control_prefix");
  });

  it("excludes control objects by default and includes them on opt-in", async () => {
    const tm1 = makeAuditNamingClientStub({
      productVersion: "11.8.01100",
      cubes: [{ name: "}Stats" }, { name: "Sales" }],
    });
    const defaultOut = await audit(tm1);
    expect(defaultOut.scanned.cubes).toBe(1);
    expect(defaultOut.invalidCount).toBe(0);

    const withControl = await audit(tm1, { includeControl: true });
    expect(withControl.scanned.cubes).toBe(2);
    expect(withControl.invalidCount).toBe(1);
  });

  it("reads element names through the $skip paging, not a single page", async () => {
    // Zod schema clamps elementsPageSize to min(1000), so verify multi-page
    // $skip behaviour against a dimension whose count exceeds one page.
    // Every name violates a rule (leading '+'), so the filtered result set is
    // itself multi-page — paging now happens over the OFFENDERS, and a
    // dimension of clean names would never reach a second page.
    const total = 2500;
    const names = Array.from({ length: total }, (_, i) => `+e${i}`);
    let requestCount = 0;
    const request = async (_method: string, path: string) => {
      requestCount++;
      const m = ELEMENTS_RE.exec(path);
      if (!m) throw new Error(`unexpected path: ${path}`);
      const qs = new URLSearchParams(m[3]);
      const top = Number(qs.get("$top") ?? names.length);
      const skip = Number(qs.get("$skip") ?? 0);
      // $skip without $orderby walks TM1's internal order, which shifts on
      // every create or delete.
      if (skip > 0) expect(qs.get("$orderby")).toBe("Name");
      const wantCount = qs.get("$count") === "true";
      const matching = qs.get("$filter")
        ? names.filter((n) => matchesElementViolationFilter(n))
        : names;
      const value = matching.slice(skip, skip + top).map((Name) => ({ Name }));
      return wantCount ? { "@odata.count": matching.length, value } : { value };
    };
    const tm1 = {
      server: { getInfo: async () => ({ productVersion: "11.8.01100" }) },
      cubes: { list: async () => [] },
      dimensions: {
        list: async () => [{ name: "Big", hierarchies: ["Big"] }],
      },
      processes: { list: async () => [], getVariables: async () => [] },
      chores: { list: async () => [] },
      views: { list: async () => [] },
      subsets: { list: async () => [] },
      request,
      elements: elementServiceFrom(request),
    } as unknown as Parameters<typeof registerAuditNaming>[1];
    const out = await audit(tm1, {
      scope: ["elements"],
      elementsPageSize: 1000,
      maxElementsPerDim: 1000000,
    });
    expect(out.scanned.elements).toBe(total);
    expect(out.invalidCount).toBe(total);
    // probe (skip=0, count=true) + skip=1000 + skip=2000, then one unfiltered
    // $top=0 probe for the hierarchy size, which the filtered count cannot
    // supply. Four requests — and 145 bytes for the fourth.
    expect(requestCount).toBe(4);
  });

  it("reports scanned.dimensions when only hierarchies are in scope", async () => {
    const out = await audit(
      makeAuditNamingClientStub({
        productVersion: "11.8.01100",
        dimensions: [
          { name: "Product", hierarchies: ["Product", "ByBrand"] },
          { name: "Time", hierarchies: ["Time"] },
        ],
      }),
      { scope: ["hierarchies"] },
    );
    expect(out.scanned.hierarchies).toBe(3);
    expect(out.scanned.dimensions).toBe(2);
  });

  it("truncates dimension above maxElementsPerDim and reports it transparently", async () => {
    const big = Array.from({ length: 10 }, (_, i) => `+e${i}`);
    const small = ["+bad1", "+bad2"];
    const out = await audit(
      makeAuditNamingClientStub({
        productVersion: "11.8.01100",
        dimensions: [
          { name: "Huge", hierarchies: ["Huge"] },
          { name: "Small", hierarchies: ["Small"] },
        ],
        elementsByHier: { "Huge/Huge": big, "Small/Small": small },
      }),
      { scope: ["elements"], maxElementsPerDim: 5 },
    );
    // The cap now bounds REPORTED violations, not elements examined: "Huge"
    // has ten offenders and only five come back, while both hierarchies are
    // still checked in full (10 + 2).
    expect(out.scanned.elements).toBe(12);
    expect(out.totalElementsInScope).toBe(12);
    expect(out.invalidCount).toBe(5 + 2);
    expect(out.elementsTruncated).toEqual([
      {
        dimension: "Huge",
        hierarchy: "Huge",
        elementCount: 10,
        scannedCount: 10,
      },
    ]);
  });

  it("flags invalid process variable identifiers", async () => {
    const out = await audit(
      makeAuditNamingClientStub({
        productVersion: "11.8.01100",
        processes: [{ name: "Load" }],
        variables: {
          Load: [{ name: "1bad" }, { name: "v-dash" }, { name: "vOK" }],
        },
      }),
      { scope: ["processVariables"] },
    );
    expect(out.scanned.processVariables).toBe(3);
    expect(out.invalidCount).toBe(2);
    const rules = (out.findings ?? []).flatMap((f) =>
      f.violations.map((v) => v.rule),
    );
    expect(rules).toContain("process_var_leading_non_letter");
    expect(rules).toContain("process_var_invalid_char");
  });

  it("respects maxFindings cap and reports truncation", async () => {
    const out = await audit(
      makeAuditNamingClientStub({
        productVersion: "11.8.01100",
        cubes: Array.from({ length: 5 }, (_, i) => ({ name: `Bad;${i}` })),
      }),
      { maxFindings: 2 },
    );
    expect(out.invalidCount).toBe(5);
    expect(out.findings?.length).toBe(2);
    expect(out.truncated).toBe(true);
  });

  it("scope subset of kinds skips unrelated calls", async () => {
    const out = await audit(
      makeAuditNamingClientStub({
        productVersion: "11.8.01100",
        cubes: [{ name: "Bad;Cube" }],
        processes: [{ name: "Bad;Proc" }],
      }),
      { scope: ["cubes"] },
    );
    expect(out.scanned.cubes).toBe(1);
    expect(out.scanned.processes).toBe(0);
    expect(out.invalidCount).toBe(1);
  });

  describe("summary mode", () => {
    it("summary=true swaps findings[] for findingsByGroup[], samples three names, and omits truncation", async () => {
      const out = await audit(
        makeAuditNamingClientStub({
          productVersion: "11.8.01100",
          dimensions: [{ name: "Produkt", hierarchies: ["Produkt"] }],
          elementsByHier: {
            "Produkt/Produkt": ["Bad;1", "Bad;2", "Bad;3", "Bad;4"],
          },
        }),
        { scope: ["elements"], summary: true, maxFindings: 2 },
      );
      expect(out.invalidCount).toBe(4);
      expect(out.findings).toBeUndefined();
      expect(out.truncated).toBe(false);
      expect(out.findingsByGroup!.length).toBe(1);
      const g = out.findingsByGroup![0];
      expect(g.objectKind).toBe("element");
      expect(g.dimension).toBe("Produkt");
      expect(g.hierarchy).toBe("Produkt");
      expect(g.totalCount).toBe(4);
      expect(g.ruleBreakdown).toEqual({ server_reserved_char: 4 });
      expect(g.sampleNames).toEqual(["Bad;1", "Bad;2", "Bad;3"]);
    });

    it("summary aggregates rule counts per (objectKind, parent) group", async () => {
      const out = await audit(
        makeAuditNamingClientStub({
          productVersion: "11.8.01100",
          dimensions: [
            { name: "DimA", hierarchies: ["DimA"] },
            { name: "DimB", hierarchies: ["DimB"] },
          ],
          elementsByHier: {
            "DimA/DimA": ["Bad;1", "Bad;2", "+leading"],
            "DimB/DimB": ["Bad;3"],
          },
        }),
        { scope: ["elements"], summary: true },
      );
      expect(out.findingsByGroup!.length).toBe(2);
      const dimA = out.findingsByGroup!.find((g) => g.dimension === "DimA")!;
      const dimB = out.findingsByGroup!.find((g) => g.dimension === "DimB")!;
      expect(dimA.totalCount).toBe(3);
      expect(dimA.ruleBreakdown.server_reserved_char).toBe(2);
      expect(dimA.ruleBreakdown.element_leading_arithmetic).toBe(1);
      expect(dimB.totalCount).toBe(1);
      expect(dimB.ruleBreakdown.server_reserved_char).toBe(1);
    });

    it("summary groups non-element kinds under objectKind without parent", async () => {
      const out = await audit(
        makeAuditNamingClientStub({
          productVersion: "11.8.01100",
          cubes: [{ name: "Bad;X" }, { name: "Bad;Y" }],
          processes: [{ name: "Bad;Proc" }],
        }),
        { scope: ["cubes", "processes"], summary: true },
      );
      const cubeGroup = out.findingsByGroup!.find(
        (g) => g.objectKind === "cube",
      )!;
      const procGroup = out.findingsByGroup!.find(
        (g) => g.objectKind === "process",
      )!;
      expect(cubeGroup.totalCount).toBe(2);
      expect(cubeGroup.parent).toBeUndefined();
      expect(cubeGroup.dimension).toBeUndefined();
      expect(cubeGroup.sampleNames).toEqual(["Bad;X", "Bad;Y"]);
      expect(procGroup.totalCount).toBe(1);
    });

    it("skips processes.list when only processVariables is requested", async () => {
      let listCalled = false;
      const stub = makeAuditNamingClientStub({
        productVersion: "11.8.01100",
        variables: {
          Load_Sales: [{ name: "pYear" }, { name: "1BadVar" }],
        },
      });
      (
        stub as unknown as { processes: { list: () => Promise<unknown> } }
      ).processes.list = async () => {
        listCalled = true;
        return [];
      };
      const out = await audit(stub, { scope: ["processVariables"] });
      expect(listCalled).toBe(false);
      expect(out.scanned.processVariables).toBe(2);
      expect(out.invalidCount).toBe(1);
    });
  });
});
