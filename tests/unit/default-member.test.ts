import { describe, it, expect, vi } from "vitest";
import { inferredDefaultMember } from "../../src/lib/default-member.js";
import { DimensionService } from "../../src/tm1-client/services/dimension-service.js";
import type { TM1HttpClient } from "../../src/tm1-client/http.js";
import { TM1Error, TM1ErrorCode } from "../../src/types.js";

describe("inferredDefaultMember", () => {
  it("classifies single_root with medium confidence", () => {
    const res = inferredDefaultMember({
      dimension: "Region",
      hierarchy: "Region",
      resolved: { name: "Total Region", level: 2 },
      roots: [{ name: "Total Region", level: 2 }],
      rootCount: 1,
    });
    expect(res.source).toBe("single_root");
    expect(res.confidence).toBe("medium");
    expect(res.alternatives).toBeUndefined();
    expect(res.warning).toContain("unique parentless root");
  });

  it("classifies flat hierarchy as index_1 with low confidence", () => {
    const res = inferredDefaultMember({
      dimension: "Currency",
      hierarchy: "Currency",
      resolved: { name: "USD", level: 0 },
      roots: [
        { name: "USD", level: 0 },
        { name: "EUR", level: 0 },
      ],
      rootCount: 2,
    });
    expect(res.source).toBe("index_1");
    expect(res.confidence).toBe("low");
    expect(res.alternatives?.indexOne).toBe("USD");
  });

  it("classifies stray-leaf alongside consolidation as first_root with low confidence", () => {
    const res = inferredDefaultMember({
      dimension: "Product",
      hierarchy: "Product",
      resolved: { name: "All Products", level: 2 },
      roots: [
        { name: "All Products", level: 2 },
        { name: "Unassigned", level: 0 },
      ],
      rootCount: 2,
    });
    expect(res.source).toBe("first_root");
    expect(res.confidence).toBe("low");
    expect(res.warning).toContain("stray leaf");
  });

  it("classifies multiple consolidated roots as first_root with medium confidence", () => {
    const res = inferredDefaultMember({
      dimension: "Account",
      hierarchy: "Account",
      resolved: { name: "Net Income", level: 3 },
      roots: [
        { name: "Net Income", level: 3 },
        { name: "Balance Sheet", level: 3 },
      ],
      rootCount: 2,
    });
    expect(res.source).toBe("first_root");
    expect(res.confidence).toBe("medium");
    expect(res.alternatives?.roots).toHaveLength(2);
  });

  it("adds stale-stored and truncation warnings when applicable", () => {
    const res = inferredDefaultMember({
      dimension: "Time",
      hierarchy: "Time",
      resolved: { name: "All Years", level: 2 },
      stored: "DeletedYear",
      roots: [{ name: "All Years", level: 2 }],
      rootCount: 75,
    });
    expect(res.warning).toContain("DeletedYear");
    expect(res.warning).toContain("Showing 1 of 75 parentless roots");
  });
});

describe("DimensionService.resolveDefaultMember", () => {
  it("returns defined/high on v12 when stored DefaultMemberName matches resolved", async () => {
    const request = vi.fn(async (_method: string, path: string) => {
      if (path.includes("/DefaultMember?")) {
        return { Name: "Total Region", Element: { Level: 2 } };
      }
      if (path.includes("$select=DefaultMemberName")) {
        return { DefaultMemberName: "totalregion" };
      }
      throw new Error(`unexpected ${path}`);
    });
    const svc = new DimensionService({
      version: 12,
      request,
    } as unknown as TM1HttpClient);
    const res = await svc.resolveDefaultMember("Region");
    expect(res).toEqual({
      dimension: "Region",
      hierarchy: "Region",
      resolved: { name: "Total Region", level: 2 },
      source: "defined",
      confidence: "high",
    });
  });

  it("checks }HierarchyProperties MDX on v11 and frees the cellset in finally", async () => {
    const calls: string[] = [];
    const request = vi.fn(async (method: string, path: string) => {
      calls.push(`${method} ${path}`);
      if (path.includes("/DefaultMember?")) {
        return { Name: "Total Product", Element: { Level: 1 } };
      }
      if (path.startsWith("/api/v1/ExecuteMDX")) {
        return { ID: "cs-1", Cells: [{ Value: "Total Product" }] };
      }
      if (method === "DELETE" && path.includes("Cellsets('cs-1')")) {
        return undefined;
      }
      throw new Error(`unexpected ${method} ${path}`);
    });
    const svc = new DimensionService({
      version: 11,
      request,
    } as unknown as TM1HttpClient);
    const res = await svc.resolveDefaultMember("Product");
    expect(res.source).toBe("defined");
    expect(res.confidence).toBe("high");
    expect(
      calls.some((c) => c.startsWith("DELETE /api/v1/Cellsets('cs-1')")),
    ).toBe(true);
  });

  it("falls back to inferredDefaultMember when stored default is empty", async () => {
    const request = vi.fn(async (_method: string, path: string) => {
      if (path.includes("/DefaultMember?")) {
        return { Name: "All Accounts", Element: { Level: 2 } };
      }
      if (path.includes("$select=DefaultMemberName")) {
        return { DefaultMemberName: "" };
      }
      if (path.includes("not Parents/any()")) {
        return {
          "@odata.count": 1,
          value: [{ Name: "All Accounts", Level: 2 }],
        };
      }
      throw new Error(`unexpected ${path}`);
    });
    const svc = new DimensionService({
      version: 12,
      request,
    } as unknown as TM1HttpClient);
    const res = await svc.resolveDefaultMember("Account");
    expect(res.source).toBe("single_root");
    expect(res.confidence).toBe("medium");
  });

  it("rethrows systemic errors during stored-default lookup", async () => {
    const request = vi.fn(async (_method: string, path: string) => {
      if (path.includes("/DefaultMember?")) {
        return { Name: "Total", Element: { Level: 1 } };
      }
      throw new TM1Error({
        code: TM1ErrorCode.AUTH_FAILED,
        message: "expired",
      });
    });
    const svc = new DimensionService({
      version: 12,
      request,
    } as unknown as TM1HttpClient);
    await expect(svc.resolveDefaultMember("Region")).rejects.toThrow("expired");
  });

  it("keeps 404/204 Tier 2/3 fallback when DefaultMember endpoint returns 404", async () => {
    const request = vi.fn(async (_method: string, path: string) => {
      if (path.includes("/DefaultMember?")) {
        throw new TM1Error({
          code: TM1ErrorCode.NOT_FOUND,
          message: "not found",
          httpStatus: 404,
        });
      }
      if (path.includes("$expand=Parents")) {
        return {
          value: [{ Name: "Jan", Level: 0, Parents: [] }],
        };
      }
      throw new Error(`unexpected ${path}`);
    });
    const svc = new DimensionService({
      version: 12,
      request,
    } as unknown as TM1HttpClient);
    const res = await svc.resolveDefaultMember("Time");
    expect(res.source).toBe("single_root");
    expect(res.resolved).toEqual({ name: "Jan", level: 0 });
  });
});
