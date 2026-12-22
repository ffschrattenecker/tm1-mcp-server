// A run that outlasts the wait: execute hands out a runId, tm1_run_status
// picks the run up.
import { describe, it, expect } from "vitest";
import type { TM1Client } from "../../src/tm1-client.js";
import { TM1Error, TM1ErrorCode } from "../../src/types.js";
import { registerExecuteProcess } from "../../src/tools/ti-development/execute-process.js";
import { registerExecuteChore } from "../../src/tools/scheduling/execute-chore.js";
import { registerRunStatus } from "../../src/tools/operations/run-status.js";
import type { ToolRegistrar } from "../../src/tools/define-tool.js";
import { captureTool } from "../helpers/client-harness.js";

const stillRunning = () =>
  Promise.reject(
    new TM1Error({
      code: TM1ErrorCode.LOCK_TIMEOUT,
      message: "still running",
      runId: "abc-1",
    }),
  );
const done = {
  state: "process",
  result: {
    success: true,
    outcome: "succeeded",
    processErrorStatus: "CompletedSuccessfully",
  },
};

function fakeClient(polls: unknown[]) {
  const thread = (id: string, over: object) => ({
    id,
    kind: "thread",
    user: "u",
    state: "Run",
    operation: "",
    ...over,
  });
  return {
    version: 12,
    processes: { execute: stillRunning, pollRun: async () => polls.shift() },
    chores: { execute: stillRunning },
    server: {
      getActivitySnapshot: async () => ({
        activities: [
          thread("1", {
            operation: "POST /api/v1/Processes('O''K')/tm1.ExecuteWithReturn",
            state: "Wait",
            waitSeconds: 3,
          }),
          thread("2", {
            user: "blocker",
            locks: { read: 0, intentWrite: 0, write: 1 },
          }),
          thread("3", {}),
        ],
      }),
    },
  } as unknown as TM1Client;
}
const run = async (
  register: ToolRegistrar,
  client: TM1Client,
  args: Record<string, unknown>,
) => {
  const res = await captureTool(register, client).cb(args, {});
  return { ...JSON.parse(res.content[0].text), isError: res.isError };
};

describe("runs that outlast the wait", () => {
  it("returns a runId and names the lock holder", async () => {
    const out = await run(registerExecuteProcess, fakeClient([]), {
      processName: "O'K",
    });
    expect(out).toMatchObject({
      status: "running",
      runId: "abc-1",
      processName: "O'K",
      waitingForLock: true,
      lockHolders: [{ id: "2", user: "blocker" }],
    });
    expect(out.isError).toBeUndefined();
    expect(out.hint).toContain("tm1_run_status(runId='abc-1')");
  });

  it("does the same for a chore", async () => {
    const out = await run(registerExecuteChore, fakeClient([]), {
      choreName: "C",
    });
    expect(out).toMatchObject({ status: "running", choreName: "C" });
  });

  it("waits for the outcome and can repeat it, though TM1 gives it once", async () => {
    const client = fakeClient([{ state: "working" }, done]);
    await run(registerExecuteProcess, client, { processName: "P" });
    const args = { runId: "abc-1", waitMs: 5000 };
    for (let i = 0; i < 2; i++) {
      expect(await run(registerRunStatus, client, args)).toMatchObject({
        success: true,
        outcome: "succeeded",
      });
    }
  });

  it("answers for a run this server did not start", async () => {
    const out = await run(
      registerRunStatus,
      fakeClient([{ state: "working" }]),
      { runId: "other", waitMs: 0 },
    );
    expect(out).toMatchObject({ status: "running", runId: "other" });
  });

  it.each([
    ["cancelled", "was cancelled"],
    ["unknown", "already read"],
  ])("reports a %s run as such", async (state, text) => {
    await expect(
      run(registerRunStatus, fakeClient([{ state }]), {
        runId: "x",
        waitMs: 0,
      }),
    ).rejects.toThrow(text);
  });
});
