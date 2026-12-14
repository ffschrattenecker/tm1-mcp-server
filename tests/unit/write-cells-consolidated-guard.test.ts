// tm1_write_cells refuses a consolidated coordinate before it sends anything.
//
// The reason it pre-checks rather than letting TM1 answer: a chunk holding one
// non-writable cell is refused WHOLE (see cell-service.ts), so a single
// consolidated coordinate silently costs every writable cell that travelled
// with it. The guard turns that into one validation error naming the offender.
import { describe, it, expect, vi } from "vitest";
import { z, type ZodRawShape } from "zod";
import { registerWriteCells } from "../../src/tools/celldata/write-cells.js";
import { tm1NameKey } from "../../src/lib/tm1-name.js";
import { ElementService } from "../../src/tm1-client/services/element-service.js";
import { TM1Error, TM1ErrorCode } from "../../src/types.js";
import type { TM1Client } from "../../src/tm1-client.js";

type ToolHandler = (args: Record<string, unknown>) => Promise<unknown>;

function makeFakeServer() {
  let captured: ToolHandler | null = null;
  let parser: z.ZodObject<ZodRawShape> | null = null;
  const server = {
    registerTool: (
      _name: string,
      cfg: { inputSchema: ZodRawShape },
      handler: ToolHandler,
    ) => {
      parser = z.object(cfg.inputSchema);
      captured = handler;
    },
  };
  return {
    server: server as unknown as Parameters<typeof registerWriteCells>[0],
    getHandler: (): ToolHandler => {
      if (!captured || !parser) throw new Error("handler not registered");
      const p = parser;
      const h = captured;
      // Parse through the registered schema rather than passing the object
      // straight in, so the handler sees exactly what the SDK would hand it.
      return (args) => h(p.parse(args));
    },
  };
}

const ELEMENTS_RE =
  /\/api\/v1\/Dimensions\('([^']+)'\)\/Hierarchies\('([^']+)'\)\/Elements\?(.*)$/;

/**
 * @param consolidated element names that answer `Type eq 3`, per "Dim/Hier".
 */
function makeClient(
  consolidated: Record<string, string[]>,
  cubeDims: string[] = ["Region", "Month"],
) {
  const probed: string[] = [];
  const request = async (_method: string, path: string) => {
    const m = ELEMENTS_RE.exec(path);
    if (!m) throw new Error(`unexpected path ${path}`);
    const [, dim, hier, query] = m;
    probed.push(`${dim}/${hier}`);
    const filter = decodeURIComponent(
      /\$filter=([^&]*)/.exec(query)?.[1] ?? "",
    );
    expect(filter.startsWith("Type eq 3 and (")).toBe(true);
    const asked = [
      ...filter.matchAll(
        /replace\(tolower\(Name\),' ',''\) eq '((?:[^']|'')*)'/g,
      ),
    ].map((x) => x[1].replace(/''/g, "'"));
    const known = (consolidated[`${dim}/${hier}`] ?? []).map((n) => ({
      name: n,
      key: tm1NameKey(n),
    }));
    return {
      value: known
        .filter((k) => asked.includes(k.key))
        .map((k) => ({ Name: k.name })),
    };
  };
  type Ctor = ConstructorParameters<typeof ElementService>;
  const elements = new ElementService(
    { request } as unknown as Ctor[0],
    undefined as unknown as Ctor[1],
    undefined as unknown as Ctor[2],
  );
  const writeCells = vi.fn(async () => undefined);
  return {
    probed,
    writeCells,
    client: {
      elements,
      cells: { writeCells },
      cubes: { getDimensionNames: async () => cubeDims },
    } as unknown as TM1Client,
  };
}

function handlerFor(client: TM1Client): ToolHandler {
  const fake = makeFakeServer();
  registerWriteCells(fake.server, client);
  return fake.getHandler();
}

const CELL = (elements: string[]) => ({ elements, value: 42 });

describe("tm1_write_cells consolidated guard", () => {
  it("refuses the call and sends nothing when a coordinate is consolidated", async () => {
    const { client, writeCells } = makeClient({ "Region/Region": ["Europe"] });
    await expect(
      handlerFor(client)({
        cubeName: "Sales",
        dimensions: ["Region", "Month"],
        cells: [CELL(["Europe", "Jan"]), CELL(["Berlin", "Jan"])],
        confirm: "Sales",
      }),
    ).rejects.toThrow(/Region:Europe/);
    expect(writeCells).not.toHaveBeenCalled();
  });

  it("writes when every coordinate is a leaf", async () => {
    const { client, writeCells } = makeClient({});
    await handlerFor(client)({
      cubeName: "Sales",
      dimensions: ["Region", "Month"],
      cells: [CELL(["Berlin", "Jan"])],
      confirm: "Sales",
    });
    expect(writeCells).toHaveBeenCalledTimes(1);
  });

  it("probes the named hierarchy for a qualified [Dim].[Hier].[Elem] member", async () => {
    const { client, probed } = makeClient({});
    await handlerFor(client)({
      cubeName: "Sales",
      dimensions: ["Region", "Month"],
      cells: [CELL(["[Region].[Alt].[Europe]", "Jan"])],
      confirm: "Sales",
    });
    expect(probed).toContain("Region/Alt");
    expect(probed).not.toContain("Region/Region");
  });

  it("catches a consolidation behind a two-part [Dim].[Elem] member", async () => {
    // The writer passes this form through as a default-hierarchy reference, so
    // the guard has to read it the same way instead of probing the whole
    // bracketed string as an element name.
    const { client, writeCells } = makeClient({ "Region/Region": ["Europe"] });
    await expect(
      handlerFor(client)({
        cubeName: "Sales",
        dimensions: ["Region", "Month"],
        cells: [CELL(["[Region].[Europe]", "Jan"])],
        confirm: "Sales",
      }),
    ).rejects.toThrow(/Region:Europe/);
    expect(writeCells).not.toHaveBeenCalled();
  });

  it("catches a consolidation whose name carries an escaped ]]", async () => {
    const { client, writeCells } = makeClient({ "Region/Region": ["A]B"] });
    await expect(
      handlerFor(client)({
        cubeName: "Sales",
        dimensions: ["Region", "Month"],
        cells: [CELL(["[Region].[Region].[A]]B]", "Jan"])],
        confirm: "Sales",
      }),
    ).rejects.toThrow(/Region:A]B/);
    expect(writeCells).not.toHaveBeenCalled();
  });

  it("sends nothing when the pre-check itself fails", async () => {
    // An unanswered probe is not proof the coordinates are leaves.
    const writeCells = vi.fn(async () => undefined);
    const elements = {
      consolidatedAmong: async () => {
        throw new TM1Error({
          code: TM1ErrorCode.TM1_ERROR,
          message: "boom",
          httpStatus: 400,
        });
      },
    };
    const client = {
      elements,
      cells: { writeCells },
      cubes: { getDimensionNames: async () => ["Region", "Month"] },
    } as unknown as TM1Client;
    await expect(
      handlerFor(client)({
        cubeName: "Sales",
        dimensions: ["Region", "Month"],
        cells: [CELL(["Berlin", "Jan"])],
        confirm: "Sales",
      }),
    ).rejects.toThrow(/Nothing was sent/);
    expect(writeCells).not.toHaveBeenCalled();
  });

  it("catches a consolidation despite case and space differences", async () => {
    const { client, writeCells } = makeClient({
      "Region/Region": ["North America"],
    });
    await expect(
      handlerFor(client)({
        cubeName: "Sales",
        dimensions: ["Region", "Month"],
        cells: [CELL(["northamerica", "Jan"])],
      }),
    ).rejects.toThrow(/Region:North America/);
    expect(writeCells).not.toHaveBeenCalled();
  });

  it("preserves hierarchy order for consolidated hits and first error when probing in parallel", async () => {
    const elements = {
      consolidatedAmong: async (dim: string) => {
        if (dim === "Product") {
          await new Promise((r) => setTimeout(r, 15));
          return ["AllProducts"];
        }
        if (dim === "Region") {
          await new Promise((r) => setTimeout(r, 1));
          return ["Europe"];
        }
        return [];
      },
    };
    const client = {
      elements,
      cells: { writeCells: vi.fn(async () => undefined) },
      cubes: { getDimensionNames: async () => ["Product", "Region", "Time"] },
    } as unknown as TM1Client;

    await expect(
      handlerFor(client)({
        cubeName: "Sales",
        dimensions: ["Product", "Region", "Time"],
        cells: [CELL(["AllProducts", "Europe", "Jan"])],
      }),
    ).rejects.toThrow(/Product:AllProducts, Region:Europe/);

    const errElements = {
      consolidatedAmong: async (dim: string) => {
        if (dim === "Product") {
          await new Promise((r) => setTimeout(r, 15));
          throw new Error("first-in-order");
        }
        throw new Error("second-in-order");
      },
    };
    const errClient = {
      elements: errElements,
      cells: { writeCells: vi.fn(async () => undefined) },
      cubes: { getDimensionNames: async () => ["Product", "Region"] },
    } as unknown as TM1Client;

    await expect(
      handlerFor(errClient)({
        cubeName: "Sales",
        dimensions: ["Product", "Region"],
        cells: [CELL(["A", "B"])],
      }),
    ).rejects.toThrow(/first-in-order/);
  });
});
