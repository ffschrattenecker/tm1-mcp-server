import { describe, it, expect, vi, afterEach } from "vitest";
import { ServerService } from "../../src/tm1-client/services/server-service.js";
import type { TM1HttpClient } from "../../src/tm1-client/http.js";
import type { TM1Client } from "../../src/tm1-client.js";
import { registerGetServerState } from "../../src/tools/operations/get-server-state.js";
import { captureTool } from "../helpers/client-harness.js";

describe("ServerService.countCollection", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("queries $top=0&$count=true and returns numeric @odata.count", async () => {
    const request = vi.fn().mockResolvedValue({ "@odata.count": 42 });
    const service = new ServerService({ request } as unknown as TM1HttpClient);

    const count = await service.countCollection("Cubes");
    expect(count).toBe(42);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith(
      "GET",
      "/api/v1/Cubes?$select=Name&$top=0&$count=true",
    );
  });

  it("falls back to GET $select=Name when @odata.count is omitted (never returns 0 from $top=0)", async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({ value: [] })
      .mockResolvedValueOnce({
        value: [{ Name: "Sales" }, { Name: "Product" }, { Name: "Region" }],
      });
    const service = new ServerService({ request } as unknown as TM1HttpClient);

    const count = await service.countCollection("Dimensions");
    expect(count).toBe(3);
    expect(request).toHaveBeenNthCalledWith(
      1,
      "GET",
      "/api/v1/Dimensions?$select=Name&$top=0&$count=true",
    );
    expect(request).toHaveBeenNthCalledWith(
      2,
      "GET",
      "/api/v1/Dimensions?$select=Name",
    );
  });
});

describe("tm1_get_server_state", () => {
  function makeClient(overrides: {
    getInfo?: () => Promise<unknown>;
    countCollection?: (c: string) => Promise<number>;
  }): TM1Client {
    return {
      isConnected: () => true,
      server: {
        getInfo:
          overrides.getInfo ??
          vi.fn().mockResolvedValue({
            serverName: "TM1Demo",
            productVersion: "11.8.0",
            dataDirectory: "/data",
            timeZoneId: "UTC",
            extra: {},
          }),
        countCollection:
          overrides.countCollection ??
          vi.fn(async (c: string) => {
            const map: Record<string, number> = {
              Cubes: 5,
              Dimensions: 12,
              Processes: 8,
              Chores: 2,
              Users: 4,
            };
            return map[c] ?? 0;
          }),
      },
    } as unknown as TM1Client;
  }

  it("uses server.countCollection for all 5 buckets and returns counts", async () => {
    const countCollection = vi.fn(async (c: string) => {
      const map: Record<string, number> = {
        Cubes: 3,
        Dimensions: 7,
        Processes: 4,
        Chores: 1,
        Users: 2,
      };
      return map[c] ?? 0;
    });
    const client = makeClient({ countCollection });
    const tool = captureTool(registerGetServerState, client);

    const res = await tool.cb({ format: "json" }, {});
    const body = JSON.parse(res.content[0].text);

    expect(countCollection).toHaveBeenCalledWith("Cubes");
    expect(countCollection).toHaveBeenCalledWith("Dimensions");
    expect(countCollection).toHaveBeenCalledWith("Processes");
    expect(countCollection).toHaveBeenCalledWith("Chores");
    expect(countCollection).toHaveBeenCalledWith("Users");
    expect(body.counts).toEqual({
      cubes: { count: 3 },
      dimensions: { count: 7 },
      processes: { count: 4 },
      chores: { count: 1 },
      clients: { count: 2 },
    });
    expect(body.securityWarnings).toBeUndefined();
  });

  it("reports per-bucket errors and emits securityWarnings for filtered or denied buckets", async () => {
    const client = makeClient({
      countCollection: vi.fn(async (c: string) => {
        if (c === "Cubes") return 0;
        if (c === "Dimensions") return 10;
        if (c === "Processes") return 0;
        if (c === "Chores") return 1;
        throw new Error("Permission denied");
      }),
    });
    const tool = captureTool(registerGetServerState, client);

    const res = await tool.cb({ format: "json" }, {});
    const body = JSON.parse(res.content[0].text);

    expect(body.counts).toEqual({
      cubes: { count: 0 },
      dimensions: { count: 10 },
      processes: { count: 0 },
      chores: { count: 1 },
      clients: { count: null, error: "Permission denied" },
    });
    expect(body.securityWarnings).toHaveLength(3);
    expect(body.securityWarnings[0]).toMatch(
      /0 cubes visible despite 10 dimensions/,
    );
    expect(body.securityWarnings[1]).toMatch(
      /0 processes visible despite 10 dimensions/,
    );
    expect(body.securityWarnings[2]).toMatch(
      /Client list failed \(Permission denied\)/,
    );
  });
});
