import { afterEach, expect, it, vi } from "vitest";
import type { TM1Error } from "../../src/types.js";
import { makeTestConfig } from "../helpers/tm1-config.js";
import {
  mockLogger,
  mockResponse,
  stubbedClient,
} from "../helpers/client-harness.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

it("keeps request headers echoed in a JSON error out of the log and the error", async () => {
  const echo = {
    reason: "bad gateway",
    headers: { cookie: "TM1SessionId=s3ss10n", authorization: "Basic cHc=" },
  };
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(mockResponse(echo, 500)));

  const err = await stubbedClient(makeTestConfig(), "s3ss10n")
    .cubes.list()
    .then(
      () => undefined,
      (e: unknown) => e as TM1Error,
    );

  const seen = JSON.stringify([
    err?.message,
    err?.details,
    vi.mocked(mockLogger.error).mock.calls,
  ]);
  expect(seen).toContain("bad gateway");
  expect(mockLogger.error).toHaveBeenCalled();
  expect(seen).not.toContain("s3ss10n");
  expect(seen).not.toContain("cHc=");
});
