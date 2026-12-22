import { describe, it, expect } from "vitest";
import { resolveParamAliases } from "../../src/tools/param-aliases.js";
import {
  strictInputSchema,
  validateStrictInput,
} from "../../src/tools/with-annotations.js";
import { z } from "zod";

const accepts = (...keys: string[]) => new Set(keys);

describe("resolveParamAliases", () => {
  it("renames a guess that can mean only one accepted parameter", () => {
    expect(
      resolveParamAliases({ name: "P" }, accepts("processName", "limit")),
    ).toEqual({ processName: "P" });
    expect(
      resolveParamAliases({ query: "x" }, accepts("searchTerm", "cubeName")),
    ).toEqual({ searchTerm: "x" });
    expect(
      resolveParamAliases({ cube_name: "C" }, accepts("cubeName")),
    ).toEqual({ cubeName: "C" });
  });

  it("leaves an ambiguous, unknown or doubly given name alone", () => {
    const ambiguous = { name: "X" };
    expect(
      resolveParamAliases(ambiguous, accepts("cubeName", "viewName")),
    ).toBe(ambiguous);
    const unknown = { query: "$select=Name", path: "Cubes" };
    expect(resolveParamAliases(unknown, accepts("path", "maxChars"))).toBe(
      unknown,
    );
    const both = { name: "A", processName: "B" };
    expect(resolveParamAliases(both, accepts("processName"))).toBe(both);
    const twice = { name: "A", process: "B" };
    expect(resolveParamAliases(twice, accepts("processName"))).toBe(twice);
    const proto = { constructor: 1 };
    expect(resolveParamAliases(proto, accepts("processName"))).toBe(proto);
  });

  it("applies before validation, which still rejects the rest", async () => {
    const schema = strictInputSchema({ processName: z.string() });
    expect(await validateStrictInput(schema, { name: "P" })).toEqual({
      ok: true,
      value: { processName: "P" },
    });
    expect(
      await validateStrictInput(schema, { name: "P", nope: 1 }),
    ).toMatchObject({ ok: false, message: expect.stringContaining("nope") });
  });
});
