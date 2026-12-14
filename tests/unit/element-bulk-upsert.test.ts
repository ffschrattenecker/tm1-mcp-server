import { describe, it, expect } from "vitest";
import { TM1Error, TM1ErrorCode } from "../../src/types.js";
import type { TM1HttpClient } from "../../src/tm1-client/http.js";
import type { CellService } from "../../src/tm1-client/services/cell-service.js";
import { BatchService } from "../../src/tm1-client/services/batch-service.js";
import { ElementService } from "../../src/tm1-client/services/element-service.js";

interface StubServerState {
  elements?: Array<{ Name: string; Type: string | number }>;
  edges?: Array<{ ParentName: string; ComponentName: string }>;
  parentsByElem?: Record<string, Array<{ Name: string }>>;
  componentsByElem?: Record<string, Array<{ Name: string }>>;
  failReadTypes?: Error;
  failSubGet?: Record<string, { status: number; message: string }>;
  failSubPatch?: Record<string, { status: number; message: string }>;
}

function makeHarness(state: StubServerState = {}) {
  const httpCalls: Array<{ method: string; path: string; body?: unknown }> = [];
  const batchCalls: Array<
    Array<{ id: string; method: string; url: string; body?: unknown }>
  > = [];

  const http = {
    async request<T>(method: string, path: string, body?: unknown): Promise<T> {
      httpCalls.push({ method, path, body });
      if (method === "POST" && path === "/api/v1/$batch") {
        const reqs = (
          body as {
            requests: Array<{
              id: string;
              method: string;
              url: string;
              body?: unknown;
            }>;
          }
        ).requests;
        batchCalls.push(reqs);
        return {
          responses: reqs.map((r) => {
            if (r.method === "GET") {
              const fail = state.failSubGet?.[r.url];
              if (fail) {
                return {
                  id: r.id,
                  status: fail.status,
                  body: { error: { message: fail.message } },
                };
              }
              const elemMatch = /Elements\('([^']+)'\)/.exec(r.url);
              const name = elemMatch
                ? decodeURIComponent(elemMatch[1]).replace(/''/g, "'")
                : "";
              if (r.url.includes("/Components?$select=Name")) {
                return {
                  id: r.id,
                  status: 200,
                  body: { value: state.componentsByElem?.[name] ?? [] },
                };
              }
              return {
                id: r.id,
                status: 200,
                body: {
                  Name: name,
                  Parents: state.parentsByElem?.[name] ?? [],
                  Components: state.componentsByElem?.[name] ?? [],
                },
              };
            }
            if (r.method === "PATCH") {
              const fail = state.failSubPatch?.[r.url];
              if (fail) {
                return {
                  id: r.id,
                  status: fail.status,
                  body: { error: { message: fail.message } },
                };
              }
              return { id: r.id, status: 200, body: {} };
            }
            if (r.method === "DELETE") {
              const fail = state.failSubPatch?.[r.url];
              if (fail) {
                return {
                  id: r.id,
                  status: fail.status,
                  body: { error: { message: fail.message } },
                };
              }
              return { id: r.id, status: 204, body: undefined };
            }
            return { id: r.id, status: 200, body: {} };
          }),
        } as T;
      }

      if (method === "GET" && path.includes("/Elements?$select=Name,Type")) {
        if (state.failReadTypes) throw state.failReadTypes;
        return { value: state.elements ?? [] } as T;
      }

      if (
        method === "GET" &&
        path.includes("/Edges?$select=ParentName,ComponentName")
      ) {
        return { value: state.edges ?? [] } as T;
      }

      if (method === "POST" && path.endsWith("/Elements")) {
        return { value: body } as T;
      }

      throw new Error(`Unexpected HTTP call: ${method} ${path}`);
    },
  } as unknown as TM1HttpClient;

  const batch = new BatchService(http);
  const cells = undefined as unknown as CellService;
  const svc = new ElementService(http, cells, batch);
  return { svc, httpCalls, batchCalls };
}

describe("ElementService.bulkUpsert", () => {
  it("fails closed when upfront readTypes fails", async () => {
    const { svc, batchCalls } = makeHarness({
      failReadTypes: new TM1Error({
        code: TM1ErrorCode.PERMISSION_DENIED,
        message: "no read rights",
        httpStatus: 403,
      }),
    });
    await expect(
      svc.bulkUpsert("Region", "Region", [{ name: "North", type: "Numeric" }]),
    ).rejects.toThrow("no read rights");
    expect(batchCalls).toHaveLength(0);
  });

  it("creates missing elements in one atomic POST JSON array, then patches Components and non-1 Edges", async () => {
    const { svc, httpCalls, batchCalls } = makeHarness({
      elements: [{ Name: "Existing", Type: "Numeric" }],
    });
    const res = await svc.bulkUpsert("Region", "Region", [
      { name: "Existing", type: "Numeric" },
      { name: "East", type: "Numeric" },
      { name: "West", type: "Numeric" },
      {
        name: "Total",
        type: "Consolidated",
        components: [
          { name: "East", weight: 1 },
          { name: "West", weight: -1 },
        ],
      },
    ]);

    expect(res).toEqual({ typeChanges: [] });
    const posts = httpCalls.filter(
      (c) => c.method === "POST" && c.path.endsWith("/Elements"),
    );
    expect(posts).toHaveLength(1);
    expect(posts[0].body).toEqual([
      { Name: "East", Type: "Numeric" },
      { Name: "West", Type: "Numeric" },
      { Name: "Total", Type: "Consolidated" },
    ]);

    // Batch 1: Components PATCH; Batch 2: non-1 Edge weight PATCH.
    expect(batchCalls).toHaveLength(2);
    expect(batchCalls[0][0].method).toBe("PATCH");
    expect(batchCalls[0][0].url).toContain("Elements('Total')");
    expect(batchCalls[1]).toHaveLength(1);
    expect(batchCalls[1][0].url).toContain(
      "Edges(ParentName='Total',ComponentName='West')",
    );
    expect(batchCalls[1][0].body).toEqual({ Weight: -1 });
  });

  it("deduplicates repeated names by tm1NameKey using firsts order, lastOf type, and skips components if final type is a leaf", async () => {
    const { svc, httpCalls, batchCalls } = makeHarness();
    await svc.bulkUpsert("Product", "Product", [
      {
        name: "Widget",
        type: "Consolidated",
        components: [{ name: "PartA", weight: 1 }],
      },
      { name: "PartA", type: "Numeric" },
      { name: "widget", type: "Numeric" },
    ]);

    const posts = httpCalls.filter(
      (c) => c.method === "POST" && c.path.endsWith("/Elements"),
    );
    expect(posts).toHaveLength(1);
    // First-seen order: Widget, PartA; final type for Widget is Numeric.
    expect(posts[0].body).toEqual([
      { Name: "widget", Type: "Numeric" },
      { Name: "PartA", Type: "Numeric" },
    ]);
    // No Components PATCH because final type of Widget is Numeric.
    expect(batchCalls).toHaveLength(0);
  });

  it("refuses missing children and String children upfront before any write", async () => {
    const { svc, httpCalls } = makeHarness({
      elements: [{ Name: "Comment", Type: "String" }],
    });

    await expect(
      svc.bulkUpsert("Account", "Account", [
        {
          name: "Total",
          type: "Consolidated",
          components: [{ name: "MissingLeaf", weight: 1 }],
        },
      ]),
    ).rejects.toThrow(/missing child 'MissingLeaf'/);

    await expect(
      svc.bulkUpsert("Account", "Account", [
        {
          name: "Total",
          type: "Consolidated",
          components: [{ name: "Comment", weight: 1 }],
        },
      ]),
    ).rejects.toThrow(/String child 'Comment'/);

    const writes = httpCalls.filter((c) => c.method !== "GET");
    expect(writes).toHaveLength(0);
  });

  it("detects direct, indirect, and server-edge cycles without fetching /Edges unnecessarily", async () => {
    // 1. Direct cycle without server edges fetch
    const h1 = makeHarness();
    await expect(
      h1.svc.bulkUpsert("Time", "Time", [
        {
          name: "A",
          type: "Consolidated",
          components: [{ name: "A", weight: 1 }],
        },
      ]),
    ).rejects.toThrow(/Cycle detected/);
    expect(h1.httpCalls.some((c) => c.path.includes("/Edges"))).toBe(false);

    // 2. Indirect cycle in batch
    await expect(
      h1.svc.bulkUpsert("Time", "Time", [
        {
          name: "A",
          type: "Consolidated",
          components: [{ name: "B", weight: 1 }],
        },
        {
          name: "B",
          type: "Consolidated",
          components: [{ name: "A", weight: 1 }],
        },
      ]),
    ).rejects.toThrow(/Cycle detected.*A -> B -> A/);

    // 3. Cycle through existing server /Edges when an existing consolidation child keeps its children
    const h3 = makeHarness({
      elements: [
        { Name: "Parent", Type: "Consolidated" },
        { Name: "Child", Type: "Consolidated" },
      ],
      edges: [{ ParentName: "Child", ComponentName: "Parent" }],
    });
    await expect(
      h3.svc.bulkUpsert("Time", "Time", [
        {
          name: "Parent",
          type: "Consolidated",
          components: [{ name: "Child", weight: 1 }],
        },
      ]),
    ).rejects.toThrow(/Cycle detected/);
    expect(h3.httpCalls.some((c) => c.path.includes("/Edges"))).toBe(true);
  });

  it("refuses String under consolidation and structure loss unless allowStructureLoss=true", async () => {
    const h1 = makeHarness({
      elements: [{ Name: "Leaf", Type: "Numeric" }],
      parentsByElem: { Leaf: [{ Name: "Total" }] },
    });
    await expect(
      h1.svc.bulkUpsert("Currency", "Currency", [
        { name: "Leaf", type: "String" },
      ]),
    ).rejects.toThrow(/has parent consolidation/);

    const h2 = makeHarness({
      elements: [{ Name: "Group", Type: "Consolidated" }],
      componentsByElem: { Group: [{ Name: "A" }] },
    });
    await expect(
      h2.svc.bulkUpsert("Currency", "Currency", [
        { name: "Group", type: "Numeric" },
      ]),
    ).rejects.toThrow(/allowStructureLoss=true/);

    const ok = await h2.svc.bulkUpsert(
      "Currency",
      "Currency",
      [{ name: "Group", type: "Numeric" }],
      { allowStructureLoss: true },
    );
    expect(ok.typeChanges).toEqual([
      { name: "Group", from: "Consolidated", to: "Numeric" },
    ]);
  });

  it("fails closed if Parents/Components probe fails during checkTypeChanges", async () => {
    const { svc } = makeHarness({
      elements: [{ Name: "Group", Type: "Consolidated" }],
      failSubGet: {
        "Dimensions('Region')/Hierarchies('Region')/Elements('Group')?$select=Name&$expand=Parents($select=Name),Components($select=Name)":
          { status: 403, message: "denied" },
      },
    });
    await expect(
      svc.bulkUpsert("Region", "Region", [{ name: "Group", type: "Numeric" }]),
    ).rejects.toThrow(/denied/);
  });

  it("returns unified dryRun plan without writing", async () => {
    const { svc, httpCalls } = makeHarness({
      elements: [
        { Name: "Total", Type: "Consolidated" },
        { Name: "A", Type: "Numeric" },
      ],
      componentsByElem: { Total: [{ Name: "A" }, { Name: "B" }] },
    });
    const res = await svc.bulkUpsert(
      "Region",
      "Region",
      [
        { name: "C", type: "Numeric" },
        {
          name: "Total",
          type: "Consolidated",
          components: [
            { name: "A", weight: 1 },
            { name: "C", weight: 1 },
          ],
        },
      ],
      { dryRun: true },
    );
    expect(res).toEqual({
      typeChanges: [],
      plan: {
        create: ["C"],
        update: ["Total"],
        typeChanges: [],
        childrenReplaced: [
          { parent: "Total", existing: ["A", "B"], dropped: ["B"] },
        ],
      },
    });
    expect(
      httpCalls.filter(
        (c) => c.method === "POST" && c.path !== "/api/v1/$batch",
      ),
    ).toHaveLength(0);
  });
});

describe("ElementService.deleteMany", () => {
  it("reports per-element success and failure via $batch", async () => {
    const { svc } = makeHarness({
      failSubPatch: {
        "Dimensions('Region')/Hierarchies('Region')/Elements('Missing')": {
          status: 404,
          message: "not found",
        },
      },
    });
    const res = await svc.deleteMany("Region", "Region", ["East", "Missing"]);
    expect(res).toHaveLength(2);
    expect(res[0]).toEqual({ elementName: "East", deleted: true });
    expect(res[1]).toMatchObject({
      elementName: "Missing",
      deleted: false,
      error: { code: TM1ErrorCode.NOT_FOUND },
    });
  });
});
