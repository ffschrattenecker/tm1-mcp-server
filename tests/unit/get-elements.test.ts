import { describe, it, expect, vi } from "vitest";
import { ElementService } from "../../src/tm1-client/services/element-service.js";
import type { TM1HttpClient } from "../../src/tm1-client/http.js";
import type { TM1Client } from "../../src/tm1-client.js";
import { registerGetElements } from "../../src/tools/metadata/get-elements.js";
import { captureParsedTool } from "../helpers/client-harness.js";

const TOTAL = {
  Name: "Total",
  Type: 3,
  Level: 1,
  Parents: [],
  Edges: [
    { ComponentName: "A", Weight: 1 },
    { ComponentName: "B", Weight: -1 },
    { ComponentName: "C", Weight: 1 },
  ],
  Attributes: { Caption: "Total", Text: "Sum", Code: "T" },
};

function wire(value: unknown[] = [TOTAL], count?: number) {
  const paths: string[] = [];
  const request = vi.fn(async (_method: string, path: string) => {
    paths.push(decodeURIComponent(path));
    if (path.includes("/ElementAttributes")) {
      return { value: ["Text", "Code"].map((Name) => ({ Name, Type: 2 })) };
    }
    return { value, ...(count === undefined ? {} : { "@odata.count": count }) };
  });
  const elements = new ElementService(
    { request, version: 11 } as unknown as TM1HttpClient,
    undefined as never,
    undefined as never,
  );
  const call = captureParsedTool<{ content: Array<{ text: string }> }>(
    registerGetElements,
    { version: 11, elements } as unknown as TM1Client,
  );
  return {
    paths,
    raw: (args: object) => call({ dimensionName: "D", ...args }),
    get: async (args: object) =>
      JSON.parse((await call({ dimensionName: "D", ...args })).content[0].text),
  };
}

describe("tm1_get_elements", () => {
  it("returns structure and attributes, naming only unusual weights", async () => {
    const { items } = await wire().get({ names: ["Total"] });
    expect(items).toEqual([
      {
        name: "Total",
        type: "Consolidated",
        level: 1,
        parents: [],
        children: ["A", "B", "C"],
        weights: { B: -1 },
        attributes: { Text: "Sum", Code: "T" },
      },
    ]);
  });

  it("marks a cut child list", async () => {
    const w = wire();
    const { items } = await w.get({ names: ["Total"], maxChildren: 2 });
    expect(w.paths[0]).toContain("$top=3");
    expect(items[0]).toMatchObject({
      children: ["A", "B"],
      moreChildren: true,
    });
  });

  it("matches names without case and spaces, keeps their order, reports the missing", async () => {
    const leaf = { Name: "It's A", Type: 1, Level: 0 };
    const w = wire([TOTAL, leaf]);
    const res = await w.get({ names: ["it'sa", "Nope", "TOTAL"] });
    expect(w.paths[0]).toContain("eq 'it''sa' or");
    expect(res.items.map((e: { name: string }) => e.name)).toEqual([
      "It's A",
      "Total",
    ]);
    expect(res.notFound).toEqual(["Nope"]);
  });

  it("filters by type code, level and parent, and pages", async () => {
    const w = wire([TOTAL], 7);
    const res = await w.get({
      type: "Consolidated",
      level: 1,
      parent: "All",
      limit: 1,
      offset: 2,
      include: [],
    });
    expect(w.paths).toEqual([
      "/api/v1/Dimensions('D')/Hierarchies('D')/Elements('All')/Components?$select=Name,Type,Level&$filter=Type eq 3 and Level eq 1&$top=1&$skip=2&$count=true",
    ]);
    expect(res).toMatchObject({ total: 7, has_more: true, next_offset: 3 });
    expect(res.items).toEqual([
      { name: "Total", type: "Consolidated", level: 1 },
    ]);
  });

  it("returns only the attributes asked for and refuses unknown ones", async () => {
    const { items } = await wire().get({ attributes: ["code"] });
    expect(items[0].attributes).toEqual({ Code: "T" });
    await expect(wire().raw({ attributes: ["Txt"] })).rejects.toMatchObject({
      message: expect.stringContaining("no attribute 'Txt'"),
      hint: "Its attributes: Text, Code.",
    });
  });

  it("refuses names together with a filter", async () => {
    await expect(wire().raw({ names: ["A"], type: "Numeric" })).rejects.toThrow(
      /cannot be combined/,
    );
  });
});
