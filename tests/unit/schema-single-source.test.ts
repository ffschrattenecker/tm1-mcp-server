// Guard against layering violations in src/schemas/: canonical wire schemas
// must stay below the layers that consume them (src/types.ts, src/tm1-client/,
// src/tools/).
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = join(process.cwd(), "src");

describe("schema layering", () => {
  it("src/schemas stays below both consumers", () => {
    const dir = join(SRC, "schemas");
    const offenders: string[] = [];
    for (const file of readdirSync(dir)) {
      const src = readFileSync(join(dir, file), "utf8");
      if (/from "\.\.\/(tools|tm1-client|types)/.test(src))
        offenders.push(file);
    }
    expect(
      offenders,
      "src/schemas/ must not import from the layers that consume it",
    ).toEqual([]);
  });
});
