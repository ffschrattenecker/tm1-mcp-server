// tm1_import_process picks its mode from the inputs. A directory together with
// a single-file source used to fall silently into bundle mode.
import { describe, it, expect } from "vitest";
import type { TM1Client } from "../../src/tm1-client.js";
import { registerImportProcess } from "../../src/tools/ti-development/import-process.js";
import { captureParsedTool } from "../helpers/client-harness.js";

describe("tm1_import_process mode selection", () => {
  it.each([
    ["filePath", { filePath: "C:/x/Load.pro" }],
    ["content", { content: '602,"Load"' }],
  ])("rejects directory with %s before any TM1 call", async (_l, source) => {
    const calls: string[] = [];
    const processes = new Proxy(
      {},
      { get: (_t, k) => () => calls.push(String(k)) },
    );
    const call = captureParsedTool(registerImportProcess, {
      processes,
    } as unknown as TM1Client);
    await expect(call({ directory: "C:/x", ...source })).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
    });
    expect(calls).toEqual([]);
  });
});
