// A new process is created by one POST carrying every field, so TM1 has to
// accept the full body on create for each shape the install tools send: a
// .pro with an ASCII source and variables, a git import (code as one `Code`
// #region blob), and a plain upsert with code and parameters.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import {
  dropIfExists,
  getHarness,
  LIVE_ENABLED,
  SANDBOX,
  seg,
  type LiveHarness,
} from "./harness.js";
import { serializeToPro } from "../../src/lib/pro-format.js";

const FROM_PRO = `${SANDBOX}_CREATE_PRO`;
const FROM_GIT = `${SANDBOX}_CREATE_GIT`;
const FROM_UPSERT = `${SANDBOX}_CREATE_UPSERT`;
const ALL = [FROM_PRO, FROM_GIT, FROM_UPSERT];

// Never read: the file does not exist, and TM1 stores the definition unchecked.
const ASCII_SOURCE = {
  type: "ASCII" as const,
  dataSourceNameForServer: `${SANDBOX}_nonexistent.csv`,
  dataSourceNameForClient: `${SANDBOX}_nonexistent.csv`,
  asciiDelimiterType: "Character",
  asciiDelimiterChar: ";",
  asciiQuoteCharacter: '"',
  asciiHeaderRecords: 1,
  asciiDecimalSeparator: ".",
  asciiThousandSeparator: ",",
};
const VARIABLES = [
  { name: "vsRegion", type: "String" as const, position: 1 },
  { name: "vnValue", type: "Numeric" as const, position: 2 },
];

async function dropAll(h: LiveHarness): Promise<void> {
  for (const name of ALL) {
    try {
      await dropIfExists(h, seg("Processes", name));
    } catch {
      /* idempotent teardown */
    }
  }
}

describe.skipIf(!LIVE_ENABLED)("live: new process in a single POST", () => {
  let h: LiveHarness;
  beforeAll(async () => {
    h = await getHarness();
    await dropAll(h);
  });
  afterAll(async () => {
    await dropAll(h);
  });

  it(".pro import with an ASCII source and variables", async () => {
    const content = serializeToPro({
      name: FROM_PRO,
      prolog: "nX = 1;",
      data: "nY = vnValue;",
      variables: VARIABLES,
      dataSource: ASCII_SOURCE,
    });
    const r = await h.ok("tm1_import_process", {
      format: "pro",
      content,
      mode: "create",
      preflight: false,
    });
    expect(r.json).toMatchObject({ processName: FROM_PRO, action: "created" });

    const got = await h.ok("tm1_get_process", { processName: FROM_PRO });
    expect(got.json.prolog).toContain("nX = 1;");
    expect(got.json.data).toContain("nY = vnValue;");
    expect(got.json.variables).toMatchObject([
      { name: "vsRegion", type: "String", position: 1 },
      { name: "vnValue", type: "Numeric", position: 2 },
    ]);
    expect(got.json.dataSource).toMatchObject({
      type: "ASCII",
      dataSourceNameForServer: ASCII_SOURCE.dataSourceNameForServer,
      asciiDelimiterChar: ";",
      asciiHeaderRecords: 1,
    });
  });

  it("git import sends the code as one Code blob", async () => {
    const r = await h.ok("tm1_import_process", {
      format: "git",
      jsonContent: JSON.stringify({
        name: FROM_GIT,
        hasSecurityAccess: true,
        parameters: [{ name: "pRegion", type: "String", value: "East" }],
        variables: VARIABLES,
        dataSource: ASCII_SOURCE,
      }),
      tiContent:
        "#region Prolog\r\nsP = pRegion;\r\n#endregion\r\n#region Epilog\r\nsE = 'e';\r\n#endregion\r\n",
      mode: "create",
      preflight: false,
    });
    expect(r.json).toMatchObject({ processName: FROM_GIT, action: "created" });

    const got = await h.ok("tm1_get_process", { processName: FROM_GIT });
    expect(got.json.prolog).toContain("sP = pRegion;");
    expect(got.json.epilog).toContain("sE = 'e';");
    expect(got.json.metadata).toBe("");
    expect(got.json.parameters).toMatchObject([
      { name: "pRegion", type: "String", defaultValue: "East" },
    ]);
    expect(got.json.variables).toHaveLength(2);
    expect(got.json.dataSource).toMatchObject({
      type: "ASCII",
      asciiDelimiterChar: ";",
    });
    const meta = await h.client.processes.getDeployMeta(FROM_GIT);
    expect(meta.hasSecurityAccess).toBe(true);
  });

  it("upsert with code and parameters", async () => {
    const r = await h.ok("tm1_upsert_process", {
      processName: FROM_UPSERT,
      prolog: "nBar = pAmount + 1;",
      epilog: "sDone = 'x';",
      parameters: [
        { name: "pAmount", type: "Numeric", defaultValue: 5, prompt: "Amount" },
      ],
      mode: "create",
    });
    expect(r.json).toMatchObject({
      processName: FROM_UPSERT,
      action: "created",
      appliedSteps: ["createProcess"],
    });

    const got = await h.ok("tm1_get_process", { processName: FROM_UPSERT });
    expect(got.json.prolog).toBe("nBar = pAmount + 1;");
    expect(got.json.epilog).toBe("sDone = 'x';");
    expect(got.json.parameters).toMatchObject([
      { name: "pAmount", type: "Numeric", prompt: "Amount" },
    ]);
    expect(got.json.dataSource).toMatchObject({ type: "None" });
  });
});
