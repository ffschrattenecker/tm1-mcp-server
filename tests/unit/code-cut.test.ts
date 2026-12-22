import { describe, it, expect } from "vitest";
import { CUT_MARK, cutCode } from "../../src/lib/code-cut.js";
import type { TM1Client } from "../../src/tm1-client.js";
import { registerGetProcess } from "../../src/tools/ti-development/get-process.js";
import { registerUpsertProcess } from "../../src/tools/ti-development/upsert-process.js";
import { captureTool } from "../helpers/client-harness.js";

const lines = (n: number) =>
  Array.from({ length: n }, (_, i) => `nVal = ${i + 1};`).join("\r\n");
const payload = {
  name: "P",
  prolog: lines(500),
  metadata: "",
  data: lines(3),
  epilog: "# end",
};

describe("cutCode", () => {
  it("returns a payload that fits unchanged", () => {
    expect(cutCode(payload, 100_000)).toBe(payload);
  });

  it("cuts the large tab only, and says where to go on", () => {
    const out = cutCode(payload, 3000);
    expect(JSON.stringify(out).length).toBeLessThanOrEqual(3000);
    expect(out.data).toBe(payload.data);
    const [cut] = out.codeCut as Array<{ shown: number[]; to: number }>;
    expect(cut).toMatchObject({ tab: "prolog", to: 500 });
    const last = cut.shown[1];
    expect(last).toBeGreaterThan(50);
    expect(out.prolog).toContain(`nVal = ${last};\n${CUT_MARK}${last + 1}-500`);
    expect(out.hint).toContain(`lineRange=[${last + 1}, 500]`);
  });

  it("leaves the payload to the size guard when code is not the problem", () => {
    const big = { ...payload, parameters: "x".repeat(5000) };
    expect(cutCode(big, 3000)).toBe(big);
  });
});

describe("tabs and lineRange on tm1_get_process", () => {
  const client = {
    processes: { getCode: async () => ({ ...payload }) },
  } as unknown as TM1Client;
  const only = {
    processName: "P",
    includeParameters: false,
    includeVariables: false,
    includeDataSource: false,
    includeSecurityAccess: false,
  };
  const { cb } = captureTool(registerGetProcess, client);

  it("returns the slice of the one tab", async () => {
    const res = await cb(
      { ...only, tabs: ["prolog"], lineRange: [499, 900] },
      {},
    );
    expect(JSON.parse(res.content[0].text)).toMatchObject({
      prolog: "nVal = 499;\nnVal = 500;",
      lineCount: 500,
      lineRange: [499, 500],
    });
    expect(res.content[0].text).not.toContain("epilog");
  });

  it("rejects a lineRange without exactly one tab", async () => {
    await expect(cb({ ...only, lineRange: [1, 2] }, {})).rejects.toThrow(
      "exactly one tab",
    );
  });

  it("refuses to write a cut tab back", async () => {
    const upsert = captureTool(registerUpsertProcess, client);
    await expect(
      upsert.cb(
        { processName: "P", prolog: `x;\n${CUT_MARK}2-9 left out]` },
        {},
      ),
    ).rejects.toThrow("would delete them");
  });
});
