import { describe, it, expect, vi, afterEach } from "vitest";
import { ServerService } from "../../src/tm1-client/services/server-service.js";
import type { TM1HttpClient } from "../../src/tm1-client/http.js";
import type { TM1Client } from "../../src/tm1-client.js";
import { TM1Error, TM1ErrorCode } from "../../src/types.js";
import { registerQueryLogs } from "../../src/tools/operations/query-logs.js";
import { captureParsedTool } from "../helpers/client-harness.js";

const since = "2026-01-01T00:00:00Z";

function wire(answer: () => Promise<unknown>) {
  const request = vi.fn((_method: string, _path: string) => answer());
  const server = new ServerService({
    request,
    version: 11,
  } as unknown as TM1HttpClient);
  const query = captureParsedTool<{ content: Array<{ text: string }> }>(
    registerQueryLogs,
    { version: 11, server } as unknown as TM1Client,
  );
  return { query, path: () => decodeURIComponent(request.mock.calls[0][1]) };
}

afterEach(() => vi.restoreAllMocks());

describe("tm1_query_logs requests", () => {
  it.each([
    ["ERROR", "Error"],
    ["WARN", "Warning"],
  ])("filters level %s by its typed enum value", async (level, value) => {
    const w = wire(async () => ({ value: [] }));
    await w.query({ logType: "message", since, level });
    expect(w.path()).toContain(`Level eq tm1.LogLevel'${value}'`);
  });

  it("reads the transaction log oldest first without a sort or count", async () => {
    const w = wire(async () => ({ value: [{ Cube: "A" }, { Cube: "B" }] }));
    const res = await w.query({
      logType: "transaction",
      since,
      order: "asc",
      limit: 2,
    });
    expect(w.path()).not.toMatch(/\$orderby|\$count/);
    expect(JSON.parse(res.content[0].text)).toMatchObject({
      total: null,
      has_more: true,
      next_offset: 2,
    });
  });

  it("points a newest-first timeout to order='asc'", async () => {
    const timeout = async () => {
      throw new TM1Error({
        code: TM1ErrorCode.LOCK_TIMEOUT,
        message: "timed out",
        hint: "Query timed out.",
      });
    };
    const args = { logType: "transaction", since };
    await expect(wire(timeout).query(args)).rejects.toMatchObject({
      hint: expect.stringMatching(/^Query timed out\. .*order='asc'/),
    });
    await expect(
      wire(timeout).query({ ...args, order: "asc" }),
    ).rejects.toMatchObject({ hint: "Query timed out." });
  });
});
