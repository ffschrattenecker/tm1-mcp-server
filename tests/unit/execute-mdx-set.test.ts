import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { FnSpy } from "../helpers/spy-types.js";
import type { TM1Client } from "../../src/tm1-client.js";
import { makeTestConfig } from "../helpers/tm1-config.js";
import {
  captureParsedTool,
  mockResponse,
  stubbedClient,
} from "../helpers/client-harness.js";
import { UNBOUNDED_MAX_ITEMS } from "../../src/tools/pagination.js";
import { registerExecuteMdxSet } from "../../src/tools/celldata/execute-mdx-set.js";

describe("request shape: CellService.executeMdxSet()", () => {
  let fetchSpy: FnSpy;
  let client: TM1Client;

  beforeEach(() => {
    fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    client = stubbedClient(makeTestConfig({ requestTimeoutMs: 5000 }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("sends POST /ExecuteMDXSetExpression with Cardinality, Tuples $top/$skip, UniqueName, Element info, and no cellset DELETE", async () => {
    fetchSpy.mockResolvedValueOnce(
      mockResponse({
        Cardinality: 12,
        Tuples: [
          {
            Ordinal: 2,
            Members: [
              {
                Name: "Jan",
                UniqueName: "[Time].[Time].[Jan]",
                Element: { Type: "Numeric", Level: 0 },
              },
            ],
          },
        ],
      }),
    );

    const res = await client.cells.executeMdxSet(
      "{TM1FILTERBYLEVEL({TM1SUBSETALL([Time].[Time])}, 0)}",
      { top: 5, skip: 2 },
    );

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [rawUrl, opts] = fetchSpy.mock.calls[0] as [
      string,
      { method: string; body: string },
    ];
    const url = decodeURIComponent(rawUrl);
    expect(opts.method).toBe("POST");
    expect(url).toContain("/api/v1/ExecuteMDXSetExpression?");
    expect(url).toContain("$select=Cardinality");
    expect(url).toContain("$top=5");
    expect(url).toContain("$skip=2");
    expect(url).toContain(
      "Members($select=Name,UniqueName;$expand=Element($select=Type,Level))",
    );
    expect(JSON.parse(opts.body)).toEqual({
      MDX: "{TM1FILTERBYLEVEL({TM1SUBSETALL([Time].[Time])}, 0)}",
    });

    expect(res).toEqual({
      cardinality: 12,
      tuples: [
        {
          ordinal: 2,
          members: [
            {
              name: "Jan",
              uniqueName: "[Time].[Time].[Jan]",
              type: "Numeric",
              level: 0,
            },
          ],
        },
      ],
    });
  });

  it("supports includeElementInfo=false and includeAttributes=true", async () => {
    fetchSpy.mockResolvedValueOnce(
      mockResponse({
        Cardinality: 1,
        Tuples: [
          {
            Ordinal: 0,
            Members: [
              {
                Name: "EU",
                UniqueName: "[Region].[Region].[EU]",
                Attributes: { Caption: "Europe" },
              },
            ],
          },
        ],
      }),
    );

    const res = await client.cells.executeMdxSet("{[Region].[EU]}", {
      includeElementInfo: false,
      includeAttributes: true,
    });

    const url = decodeURIComponent(String(fetchSpy.mock.calls[0][0]));
    expect(url).toContain("Members($select=Name,UniqueName,Attributes)");
    expect(url).not.toContain("$expand=Element");
    expect(res.tuples[0]?.members[0]).toEqual({
      name: "EU",
      uniqueName: "[Region].[Region].[EU]",
      attributes: { Caption: "Europe" },
    });
  });
});

describe("tm1_execute_mdx_set tool", () => {
  // The tool, on a client whose executeMdxSet answers `result`.
  const toolWith = (result: unknown) =>
    captureParsedTool(registerExecuteMdxSet, {
      cells: { executeMdxSet: vi.fn().mockResolvedValue(result) },
    } as unknown as TM1Client);

  it("paginates multi-member crossjoin tuples", async () => {
    const call = toolWith({
      cardinality: 4,
      tuples: [
        {
          ordinal: 0,
          members: [
            { name: "Jan", type: "Numeric", level: 0 },
            { name: "Actual", type: "Numeric", level: 0 },
          ],
        },
        {
          ordinal: 1,
          members: [
            { name: "Feb", type: "Numeric", level: 0 },
            { name: "Actual", type: "Numeric", level: 0 },
          ],
        },
      ],
    });
    const res = (await call({
      mdx: "CROSSJOIN({[Time].[Jan],[Time].[Feb]}, {[Version].[Actual]})",
      limit: 2,
      offset: 0,
    })) as { content: Array<{ text: string }> };

    const payload = JSON.parse(res.content[0].text);
    expect(payload).toMatchObject({
      total: 4,
      count: 2,
      offset: 0,
      has_more: true,
      next_offset: 2,
    });
  });

  it.each([
    {
      name: "a middle page",
      args: { limit: 2, offset: 1 },
      count: 2,
      sent: { top: 2, skip: 1 },
      page: { offset: 1, has_more: true, next_offset: 3 },
    },
    {
      name: "a last page that ends on the total",
      args: { limit: 2, offset: 2 },
      count: 2,
      sent: { top: 2, skip: 2 },
      page: { offset: 2, has_more: false, next_offset: null },
    },
    {
      name: "limit 0, which reads everything and ignores the offset",
      args: { limit: 0, offset: 3 },
      count: 4,
      sent: { top: UNBOUNDED_MAX_ITEMS, skip: 0 },
      page: { offset: 0, has_more: false, next_offset: null },
    },
  ])("pages through 4 tuples: $name", async ({ args, count, sent, page }) => {
    const executeMdxSet = vi.fn().mockResolvedValue({
      cardinality: 4,
      tuples: Array.from({ length: count }, (_, i) => ({
        ordinal: page.offset + i,
        members: [{ name: `M${page.offset + i}` }],
      })),
    });
    const call = captureParsedTool(registerExecuteMdxSet, {
      cells: { executeMdxSet },
    } as unknown as TM1Client);
    const res = (await call({ mdx: "{[Time].Members}", ...args })) as {
      content: Array<{ text: string }>;
    };

    expect(executeMdxSet).toHaveBeenCalledWith(
      "{[Time].Members}",
      expect.objectContaining(sent),
    );
    expect(JSON.parse(res.content[0].text)).toMatchObject({
      total: 4,
      count,
      ...page,
    });
  });

  it("renders markdown table when format='markdown'", async () => {
    const call = toolWith({
      cardinality: 1,
      tuples: [
        {
          ordinal: 0,
          members: [
            {
              name: "Jan",
              uniqueName: "[Time].[Time].[Jan]",
              type: "Numeric",
              level: 0,
            },
          ],
        },
      ],
    });
    const res = (await call({
      mdx: "{[Time].[Jan]}",
      format: "markdown",
    })) as { content: Array<{ text: string }> };

    expect(res.content[0].text).toContain("## MDX set expression");
    expect(res.content[0].text).toContain(
      "| 0 | Jan | [Time].[Time].[Jan] | Numeric | 0 |",
    );
  });
});
