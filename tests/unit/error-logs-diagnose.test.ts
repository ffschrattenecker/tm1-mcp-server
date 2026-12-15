// mode='diagnose' selects files through ServerService.listErrorLogFiles, so it
// sees every naming the server filter knows (the v12 `_<proc>.jsonl` one was
// missed by a local copy of that filter), and logsFound counts all matches,
// not just the maxLogs it returns.
import { describe, it, expect } from "vitest";
import { ServerService } from "../../src/tm1-client/services/server-service.js";
import type { TM1HttpClient } from "../../src/tm1-client/http.js";
import type { TM1Client } from "../../src/tm1-client.js";
import { registerErrorLogs } from "../../src/tools/operations/error-logs.js";
import { captureParsedTool } from "../helpers/client-harness.js";

const FILES = [
  "ProcessLog_20261201120000_1_Load.Sales.jsonl",
  "TM1ProcessError_20261130120000_2_Load.Sales.log",
  "TM1ProcessError_20261129120000_3_Load.Sales_ab12cd34.log",
  "TM1ProcessError_20261130120005_5_Child.log",
  "TM1ProcessError_20261128120000_4_Other.log",
];

function run(args: Record<string, unknown>) {
  const http = {
    request: async () => ({ value: FILES.map((Filename) => ({ Filename })) }),
    requestRaw: async (_m: string, path: string) => `content of ${path}`,
  } as unknown as TM1HttpClient;
  const call = captureParsedTool<{ content: Array<{ text: string }> }>(
    registerErrorLogs,
    { server: new ServerService(http) } as unknown as TM1Client,
  );
  return call(args).then((r) => JSON.parse(r.content[0]!.text));
}

describe("tm1_error_logs mode=diagnose", () => {
  it("matches the v12 .jsonl log", async () => {
    const out = await run({ processName: "Load.Sales", includeRelated: false });
    expect(out.logs.map((l: { filename: string }) => l.filename)).toContain(
      "ProcessLog_20261201120000_1_Load.Sales.jsonl",
    );
  });

  it("counts all matches in logsFound, not just the maxLogs returned", async () => {
    const out = await run({
      processName: "Load.Sales",
      maxLogs: 1,
      includeRelated: false,
    });
    expect(out.logsFound).toBe(3);
    expect(out.logsReturned).toBe(1);
  });

  it("still finds cascade siblings from other processes", async () => {
    const out = await run({ processName: "Load.Sales", maxLogs: 1 });
    expect(out.logs[0].related.files).toEqual([
      expect.objectContaining({
        filename: "TM1ProcessError_20261130120005_5_Child.log",
        deltaSec: 5,
      }),
    ]);
  });
});
