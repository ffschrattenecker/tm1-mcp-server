import { describe, it, expect, vi } from "vitest";
import type { TM1Client } from "../../src/tm1-client.js";
import { TM1Error, TM1ErrorCode } from "../../src/types.js";
import { registerExecuteMdx } from "../../src/tools/celldata/execute-mdx.js";
import { captureParsedTool } from "../helpers/client-harness.js";

const refused = (message: string, httpStatus = 400) =>
  new TM1Error({ code: TM1ErrorCode.TM1_ERROR, message, httpStatus });

/** `members` holds the existing `[Dim].[Hier].[Member]` references. */
function hintFor(
  mdx: string,
  message: string,
  opts: { members?: string[]; similar?: string[]; status?: number } = {},
) {
  const client = {
    cells: {
      executeMdx: () => Promise.reject(refused(message, opts.status)),
      executeMdxSet: async (set: string) => {
        if (opts.members?.includes(set.slice(1, -1))) return { tuples: [] };
        throw refused('"x" : member not found (rte 81)');
      },
    },
    elements: {
      searchElements: vi.fn(async () => ({
        total: 0,
        elements: (opts.similar ?? []).map((name) => ({ name })),
      })),
    },
    rest: {
      get: async () => ({ kind: "json", json: { value: [{ Name: "Total" }] } }),
    },
    cubes: { getDimensionNames: async () => ["Period", "Region"] },
  } as unknown as TM1Client;
  return captureParsedTool(
    registerExecuteMdx,
    client,
  )({ mdx }).then(
    () => "",
    (e: TM1Error) => e.hint,
  );
}

const ALL = '"All" : member not found (rte 433)';

describe("tm1_execute_mdx hints", () => {
  it("names the one dimension that lacks the member, and its top elements", async () => {
    const hint = await hintFor(
      "SELECT {[Period].[2025]} ON 0 FROM [Sales] WHERE ([Region].[All],[Product].[Product].[all])",
      ALL,
      { members: ["[Region].[Region].[All]"] },
    );
    expect(hint).toContain("'All' does not exist in dimension 'Product'.");
    expect(hint).toContain("Its top elements: Total.");
    expect(hint).not.toContain("'Region'");
  });

  it("prefers similar names, and names an alternate hierarchy", async () => {
    expect(
      await hintFor("SELECT {[Region].[Alt].[All]} ON 0 FROM [Sales]", ALL, {
        similar: ["All Regions"],
      }),
    ).toMatch(/hierarchy 'Region:Alt'\. Similar: All Regions\./);
  });

  it("ignores string literals and keeps the general hint without a reference", async () => {
    expect(
      await hintFor(
        'SELECT {FILTER([Region].Members, x = "[Region].[All]")} ON 0 FROM [Sales]',
        ALL,
      ),
    ).toMatch(/^MDX execution failed/);
  });

  it.each([
    '"Version_1" : object not found (rte 77)',
    "'Version': Dimension not in cube (rte 29)",
  ])("lists the cube's dimensions for %s", async (message) => {
    expect(
      await hintFor("SELECT {[Version].[A]} ON 0 FROM [Sales]", message),
    ).toContain("Cube 'Sales' has the dimensions Period, Region.");
  });

  it("says that ABS does not exist, only where it caused the error", async () => {
    const mdx = "SELECT {FILTER(x, ABS([Region].[A]) > 5)} ON 0 FROM [Sales]";
    const at = (n: number) =>
      `Syntax error at or near: 'x', character position ${n}`;
    expect(await hintFor(mdx, at(mdx.indexOf("[Region]")))).toMatch(/no ABS/);
    expect(await hintFor(mdx, at(8))).toMatch(/^MDX execution failed/);
  });

  it("does no lookups for other failures", async () => {
    expect(
      await hintFor("SELECT {[Region].[All]} ON 0 FROM [Sales]", ALL, {
        status: 500,
      }),
    ).toMatch(/^MDX execution failed/);
  });
});
