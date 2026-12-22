// An Execute action answers HTTP 200 for an aborted run too.
import { describe, it, expect } from "vitest";
import type { TM1Client } from "../../src/tm1-client.js";
import { registerRestWrite } from "../../src/tools/rest/rest-write.js";
import { captureTool } from "../helpers/client-harness.js";

const write = async (json: unknown) => {
  const client = {
    version: 11,
    rest: { send: async () => ({ kind: "json", json }) },
    server: { getErrorLogContent: async () => "Error: line (1)" },
  } as unknown as TM1Client;
  const res = await captureTool(registerRestWrite, client).cb(
    { method: "POST", path: "ExecuteProcessWithReturn", body: {} },
    {},
  );
  return { ...JSON.parse(res.content[0].text), isError: res.isError };
};

describe("tm1_rest_write on Execute actions", () => {
  it("fails with the run and attaches its error log", async () => {
    expect(
      await write({
        ProcessExecuteStatusCode: "Aborted",
        ErrorLogFile: { Filename: "x.log" },
      }),
    ).toMatchObject({
      success: false,
      isError: true,
      outcome: "rolled_back",
      errorLog: { content: "Error: line (1)" },
    });
    expect(
      await write({ ChoreExecuteStatusCode: "CompletedWithMessages" }),
    ).toMatchObject({ success: false, outcome: "completed_with_errors" });
  });

  it("succeeds for a clean run and for anything that is no run", async () => {
    const clean = await write({
      ProcessExecuteStatusCode: "CompletedSuccessfully",
    });
    expect(clean).toMatchObject({ success: true, outcome: "succeeded" });
    expect(clean.isError).toBeUndefined();
    const plain = await write({ Name: "D" });
    expect(plain.success).toBe(true);
    expect(plain).not.toHaveProperty("outcome");
  });
});
