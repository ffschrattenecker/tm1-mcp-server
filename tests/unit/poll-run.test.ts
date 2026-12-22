import { describe, it, expect } from "vitest";
import { ProcessService } from "../../src/tm1-client/services/process-service.js";
import type { TM1HttpClient } from "../../src/tm1-client/http.js";
import { lostTrack } from "../../src/tm1-client/http-errors.js";
import { TM1Error, TM1ErrorCode } from "../../src/types.js";

const poll = (answer: () => unknown) =>
  new ProcessService({
    pollAsyncOnce: async () => answer(),
  } as unknown as TM1HttpClient).pollRun("id");
const completed = (result: unknown) => () => ({ status: "completed", result });
const failing = (err: Error) => () => {
  throw err;
};

describe("ProcessService.pollRun", () => {
  it("tells a process from a chore by the response body", async () => {
    expect(
      await poll(completed({ ProcessExecuteStatusCode: "Aborted" })),
    ).toMatchObject({ state: "process", result: { outcome: "rolled_back" } });
    expect(
      await poll(
        completed({ ChoreExecuteStatusCode: "CompletedSuccessfully" }),
      ),
    ).toMatchObject({ state: "chore", result: { success: true } });
    expect(await poll(completed(undefined))).toMatchObject({
      state: "chore",
      result: { statusUnavailable: true },
    });
  });

  // Both measured on 11.8: the first poll after a cancel, and any later one.
  it("recognises a cancelled run", async () => {
    const first = new TM1Error({
      code: TM1ErrorCode.TM1_ERROR,
      message: "TM1UserException: Cancel",
      httpStatus: 500,
    });
    expect(await poll(failing(first))).toEqual({ state: "cancelled" });
    const later = lostTrack("p", "HTTP 410", { httpStatus: 410 });
    expect(await poll(failing(later))).toEqual({ state: "cancelled" });
  });

  it("tells an unknown id from a run that failed to start", async () => {
    const gone = lostTrack("p", "HTTP 404", { httpStatus: 404 });
    expect(await poll(failing(gone))).toEqual({ state: "unknown" });
    const missing = new TM1Error({
      code: TM1ErrorCode.NOT_FOUND,
      message: "'P' can not be found",
      httpStatus: 404,
    });
    await expect(poll(failing(missing))).rejects.toBe(missing);
  });
});
