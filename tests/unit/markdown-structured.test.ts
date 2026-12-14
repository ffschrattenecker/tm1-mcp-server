// format:"markdown" has to survive clients that discard `content` when
// `structuredContent` is present, AND clients that only read `content`.
// The helpers ship the rendered markdown in BOTH `content[0].text` and
// `structuredContent: { markdown }`.
import { describe, it, expect } from "vitest";
import { McpServer, InMemoryTransport } from "@modelcontextprotocol/server";
import { Client } from "@modelcontextprotocol/client";
import {
  FORMAT_SCHEMA,
  pageResponse,
  payloadResponse,
  wrappedPageResponse,
} from "../../src/tools/format.js";
import { withAnnotations } from "../../src/tools/with-annotations.js";
import { defineTool } from "../../src/tools/define-tool.js";
import { READ_ONLY } from "../../src/tools/annotations.js";
import { mockLogger } from "../helpers/client-harness.js";

// A paged, markdown-capable fixture tool, so the end-to-end cases do not
// depend on which real tools happen to return a page.
const PAGE_TOOL = "tm1_fixture_page";
defineTool({
  name: PAGE_TOOL,
  description: "fixture",
  annotations: READ_ONLY,
  input: { ...FORMAT_SCHEMA },
  handler: () => ({ content: [{ type: "text" as const, text: "{}" }] }),
});

const PAGE = {
  total: 1,
  count: 1,
  offset: 0,
  has_more: false,
  next_offset: null,
  items: [{ name: "Sales", dimensions: ["Time", "Region"] }],
};

const RENDER = {
  title: "Cubes",
  columns: [
    { header: "Name", get: (r: { name: string }) => r.name },
    {
      header: "Dims",
      get: (r: { dimensions: string[] }) => r.dimensions.length,
    },
  ],
};

describe("response helpers in markdown mode", () => {
  it("pageResponse puts the rendered table in structuredContent", () => {
    const res = pageResponse(PAGE, "markdown", RENDER);
    const text = res.content[0]?.text ?? "";
    expect(text).toContain("| Name |");
    expect(res.structuredContent).toEqual({ markdown: text });
  });

  it("wrappedPageResponse ships the table, not the wrapper object", () => {
    const res = wrappedPageResponse(
      { path: "/x", ...PAGE },
      PAGE,
      "markdown",
      RENDER,
    );
    const text = res.content[0]?.text ?? "";
    expect(res.structuredContent).toEqual({ markdown: text });
  });

  it("payloadResponse ships the table, not the payload", () => {
    const res = payloadResponse({ a: 1 }, "markdown", () => "## Title");
    expect(res.structuredContent).toEqual({ markdown: "## Title" });
  });

  it("leaves the JSON path untouched", () => {
    const res = pageResponse(PAGE, "json", RENDER);
    expect(res.structuredContent).toBeUndefined();
    expect(JSON.parse(res.content[0]?.text ?? "{}")).toEqual(PAGE);
  });
});

describe("end-to-end over the SDK", () => {
  async function callTool(result: unknown) {
    const server = new McpServer({ name: "t", version: "0.0.0" });
    const wrapped = withAnnotations(server, mockLogger, "readwrite");
    (wrapped.registerTool as (...a: unknown[]) => unknown)(
      PAGE_TOOL,
      { description: "fixture", inputSchema: {} },
      () => result,
    );
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "c", version: "0.0.0" });
    await Promise.all([client.connect(ct), server.connect(st)]);
    const res = await client.callTool({
      name: PAGE_TOOL,
      arguments: {},
    });
    await client.close();
    await server.close();
    return res as {
      content?: Array<{ text?: string }>;
      structuredContent?: Record<string, unknown>;
      isError?: boolean;
    };
  }

  it("a markdown result preserves both content and structuredContent", async () => {
    const md = pageResponse(PAGE, "markdown", RENDER);
    const res = await callTool(md);
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent?.markdown).toContain("| Name |");
    // Kiro reads content, Claude Code reads structuredContent — both get it.
    expect(res.content?.[0]?.text).toContain("| Name |");
  });

  it("a valid JSON result attaches structuredContent", async () => {
    const res = await callTool(pageResponse(PAGE, "json", RENDER));
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent?.total).toBe(1);
  });
});
