// Live checks for the element-literal reference check (tm1_check_process_code
// with checkRefs) against TM1 behaviour that the check exists for:
// - a cell call with the wrong element count compiles, then aborts the run;
// - an attribute write on an element inserted earlier in the same Prolog fails
//   until the tab commits, and passes once the element is inserted directly.
// The resolution rules and the missing-element report are covered by unit tests.
//
// Every object is SANDBOX-prefixed and removed in afterAll (sweepSandbox in
// global-setup is the safety net).
//
// Opt-in: requires TM1_BASE_URL + TM1_USER (see harness.ts). Skips otherwise.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import {
  createCube,
  createDimension,
  dropIfExists,
  getHarness,
  LIVE_ENABLED,
  restWrite,
  SANDBOX,
  seg,
  type LiveHarness,
} from "./harness.js";

const CUBE = `${SANDBOX}_ER_CUBE`;
const REGION = `${SANDBOX}_ER_REGION`;
const MEAS = `${SANDBOX}_ER_MEAS`;
const RUN_PROC = `${SANDBOX}_ER_RUN`;

describe.skipIf(!LIVE_ENABLED)("live: element reference check", () => {
  let h: LiveHarness;

  const cleanup = async () => {
    await dropIfExists(h, seg("Processes", RUN_PROC));
    await dropIfExists(h, seg("Cubes", CUBE));
    await dropIfExists(h, seg("Dimensions", REGION));
    await dropIfExists(h, seg("Dimensions", MEAS));
  };

  beforeAll(async () => {
    h = await getHarness();
    await cleanup();
    await createDimension(h, REGION, ["North America"]);
    await createDimension(h, MEAS, ["Amount"]);
    await restWrite(
      h,
      "POST",
      `${seg("Dimensions", REGION)}/${seg("Hierarchies", REGION)}/ElementAttributes`,
      { Name: "Code", Type: "Alias" },
    );
    await h.ok("tm1_update_element_attribute_value", {
      dimensionName: REGION,
      elementName: "North America",
      attributeName: "Code",
      value: "NA",
    });
    await createCube(h, CUBE, [REGION, MEAS]);
  });

  afterAll(cleanup);

  // Installs RUN_PROC and runs it: what TM1 itself does.
  const runUnchecked = async (prolog: string) => {
    await h.ok("tm1_upsert_process", {
      processName: RUN_PROC,
      prolog,
    });
    return h.call("tm1_execute_process", {
      processName: RUN_PROC,
    });
  };

  it("flags a cell call with the wrong element count, which TM1 compiles and then aborts on", async () => {
    const code = `x = CellGetN('${CUBE}', 'NA');`;
    const r = await h.ok("tm1_check_process_code", {
      checkRefs: true,
      prolog: code,
    });
    expect(r.json.refs.issues).toMatchObject([
      { kind: "elementCount", name: CUBE, expected: 2, got: 1 },
    ]);

    const run = await runUnchecked(code);
    expect(run.json).toMatchObject({ processErrorStatus: "Aborted" });
    expect(JSON.stringify(run.json)).toMatch(
      /Wrong Number of Dimension Elements/,
    );
  });

  it("flags an attribute write on an element the same Prolog inserts, which fails until the tab commits", async () => {
    const code = [
      `DimensionElementInsert('${REGION}', '', 'Oceania', 'N');`,
      `AttrPutS('OC', '${REGION}', 'Oceania', 'Code');`,
    ].join("\n");
    const r = await h.ok("tm1_check_process_code", {
      checkRefs: true,
      prolog: code,
    });
    expect(r.json.refs.issues).toMatchObject([
      { kind: "uncommittedElement", name: "Oceania", dimension: REGION },
    ]);

    const run = await runUnchecked(code);
    expect(run.json).toMatchObject({ processErrorStatus: "HasMinorErrors" });
    expect(JSON.stringify(run.json)).toMatch(/Oceania.*not found/);

    const direct = await runUnchecked(
      [
        `DimensionElementInsertDirect('${REGION}', '', 'Antarctica', 'N');`,
        `AttrPutS('AN', '${REGION}', 'Antarctica', 'Code');`,
      ].join("\n"),
    );
    expect(direct.json).toMatchObject({
      processErrorStatus: "CompletedSuccessfully",
    });
  });
});
