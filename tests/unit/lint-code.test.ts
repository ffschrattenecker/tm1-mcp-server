import { describe, it, expect } from "vitest";
import { lintCode } from "../../src/tools/ti-development/preflight.js";

const rules = (prolog: string) =>
  lintCode("Daily_Load", { prolog }).findings.map((f) => f.rule);

describe("lintCode", () => {
  it("flags an unguarded clear as an error", () => {
    expect(
      lintCode("Daily_Load", { prolog: "CubeClearData('Sales');" }).findings,
    ).toMatchObject([
      {
        tab: "prolog",
        line: 1,
        rule: "destructive-unguarded",
        severity: "error",
      },
    ]);
  });

  it("flags a process call inside a loop, also when packed on one line", () => {
    expect(rules("WHILE(i<3);ExecuteProcess('P');i=i+1;END;")).toContain(
      "exec-in-loop",
    );
  });

  it("flags a cell read only from 12 dimensions up", () => {
    const get = (n: number) =>
      `x=CellGetN('C',${Array.from({ length: n }, () => "'e'").join(",")});`;
    expect(rules(get(12))).toContain("cellget-perf");
    expect(rules(get(11))).not.toContain("cellget-perf");
  });

  it("reports nothing on clean code and names a tab it cannot parse", () => {
    expect(rules("x=1;\nIF(x=1);\ny=x;\nENDIF;")).toEqual([]);
    expect(lintCode("P", { data: "IF(x=1);" }).unparsedTabs).toEqual(["data"]);
  });
});
