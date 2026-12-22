import { describe, it, expect } from "vitest";
import { parsePath, planRead, planWrite } from "../../src/tools/rest/guard.js";
import { TM1Error, TM1ErrorCode } from "../../src/types.js";

function expectError(fn: () => unknown, code: TM1ErrorCode): TM1Error {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(TM1Error);
    const e = err as TM1Error;
    expect(e.code).toBe(code);
    return e;
  }
  throw new Error("Expected TM1Error, but call succeeded");
}

describe("parsePath", () => {
  it("normalizes leading slash and splits OData segments with quoted keys", () => {
    const p = parsePath(
      "/Dimensions('a/b')/Hierarchies('H''1')/Elements?$top=5",
    );
    expect(p.send).toBe(
      "Dimensions('a/b')/Hierarchies('H''1')/Elements?$top=5",
    );
    expect(p.segments).toEqual([
      { name: "dimensions", op: "dimensions", key: "a/b" },
      { name: "hierarchies", op: "hierarchies", key: "H'1" },
      { name: "elements", op: "elements" },
    ]);
    expect(p.query).toBe("$top=5");
  });

  it.each(["api/v1/Cubes", "/api/v1/Cubes"])("drops the prefix of %s", (p) => {
    expect(parsePath(p).send).toBe("Cubes");
  });

  it.each([
    "/api/v1//other-host/Cubes",
    "",
    "   ",
    "Cubes#frag",
    "https://other-host/api/v1/Cubes",
    "//other-host/Cubes",
    "Cubes\\Sales",
    "Cubes/../Users",
    "Cubes/%2e%2e/Users",
    "Cubes('%2527')",
    "Cubes('unclosed)",
    "Cubes//Sales",
    "Cubes\u0000",
  ])("rejects invalid path: %j", (raw) => {
    expectError(() => parsePath(raw), TM1ErrorCode.VALIDATION_ERROR);
  });
});

describe("planRead", () => {
  it("plans GET for arbitrary OData paths and flags code/secret masking", () => {
    expect(planRead("Cubes?$select=Name")).toEqual({
      method: "GET",
      path: "Cubes?$select=Name",
    });
    expect(planRead("Processes('P')/PrologProcedure/$value")).toEqual({
      method: "GET",
      path: "Processes('P')/PrologProcedure/$value",
      maskCode: true,
    });
    expect(planRead("Processes('P')/DataSource/password")).toEqual({
      method: "GET",
      path: "Processes('P')/DataSource/password",
      maskCode: true,
      maskSecret: true,
    });
    expect(planRead("Cubes('Sales')/tm1.DimensionsStorageOrder()")).toEqual({
      method: "GET",
      path: "Cubes('Sales')/tm1.DimensionsStorageOrder()",
    });
  });

  it("uses POST for Processes('P')/tm1.Compile and rejects query options", () => {
    expect(planRead("Processes('P')/tm1.Compile")).toEqual({
      method: "POST",
      path: "Processes('P')/tm1.Compile",
    });
    expectError(
      () => planRead("Processes('P')/tm1.Compile?$select=Name"),
      TM1ErrorCode.VALIDATION_ERROR,
    );
  });

  it("refuses mutating actions and $batch on tm1_rest_read", () => {
    expectError(
      () => planRead("Cubes('C')/tm1.Unload"),
      TM1ErrorCode.UNSUPPORTED_OPERATION,
    );
    expectError(() => planRead("$batch"), TM1ErrorCode.UNSUPPORTED_OPERATION);
  });
});

describe("planWrite", () => {
  it("allows POST/PATCH/PUT/DELETE to any valid relative path", () => {
    expect(
      planWrite("POST", "Processes('P')/tm1.ExecuteWithReturn", {}),
    ).toEqual({
      method: "POST",
      path: "Processes('P')/tm1.ExecuteWithReturn",
      body: {},
    });
    expect(
      planWrite("PATCH", "Cubes('Sales')", '{"Rules":"SKIPCHECK;"}'),
    ).toEqual({
      method: "PATCH",
      path: "Cubes('Sales')",
      body: { Rules: "SKIPCHECK;" },
    });
    expect(planWrite("DELETE", "Dimensions('D')")).toEqual({
      method: "DELETE",
      path: "Dimensions('D')",
    });
  });

  it("rejects body on DELETE and invalid JSON strings", () => {
    expectError(
      () => planWrite("DELETE", "Cubes('C')", { x: 1 }),
      TM1ErrorCode.VALIDATION_ERROR,
    );
    expectError(
      () => planWrite("POST", "Dimensions", "{not-json"),
      TM1ErrorCode.VALIDATION_ERROR,
    );
  });
});
