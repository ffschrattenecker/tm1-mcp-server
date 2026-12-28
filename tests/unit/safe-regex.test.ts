import { describe, it, expect } from "vitest";
import { compileUserRegex } from "../../src/lib/safe-regex.js";
import { TM1Error, TM1ErrorCode } from "../../src/types.js";

describe("compileUserRegex", () => {
  it("compiles a safe pattern and applies flags", () => {
    const re = compileUserRegex("^cube_[0-9]+$", "i", "nameRegex");
    expect(re).toBeInstanceOf(RegExp);
    expect(re.flags).toBe("i");
    expect(re.test("CUBE_42")).toBe(true);
    expect(re.test("nope")).toBe(false);
  });

  it("rejects catastrophic-backtracking patterns (ReDoS) as VALIDATION_ERROR", () => {
    try {
      compileUserRegex("(a+)+$", undefined, "pattern");
      throw new Error("expected compileUserRegex to throw");
    } catch (e) {
      expect(e).toBeInstanceOf(TM1Error);
      expect((e as TM1Error).code).toBe(TM1ErrorCode.VALIDATION_ERROR);
      expect((e as TM1Error).message).toMatch(/backtracking|ReDoS/i);
    }
  });

  // safe-regex only measures star height and passed these; ^(\w|\w)*!$ ran
  // 23.5 s on 30 characters and blocked the event loop.
  it.each([
    "^(\\w|\\w)*!$",
    "^(a|a)*$",
    "(a|ab)+c",
    "(?:x|y){2,}z",
    "a/(b|c)*",
  ])("rejects repeated alternation %s", (pattern) => {
    expect(() => compileUserRegex(pattern)).toThrow(/ReDoS/);
  });

  it.each([
    "(?:\\w\\w?)+;",
    "(?:\\w\\w?){1,40};",
    "(?<a>x)\\k<a>+",
    "(?<a>x)(?:\\k<a>)+",
  ])("rejects nested variable quantifier or named backref %s", (pattern) => {
    expect(() => compileUserRegex(pattern)).toThrow(/ReDoS/);
  });

  // Each part is harmless; a row of them ran for a minute on 50 characters.
  it.each([
    "a{0,5}".repeat(10) + "c",
    "a?".repeat(20) + "c",
    "(a?a?a?a?)(a?a?a?a?)(a?a?)c",
    "(a|a)".repeat(20) + "c",
    "(a|a){10}(a|a){10}c",
    "(\\w+)(\\w+)(\\w+)!",
    "((\\w+)(\\w+))(\\w+)!",
    "(\\w+)-(\\w+)-(\\w+)-(\\w+)!",
  ])("rejects a row of optional or overlapping parts %s", (pattern) => {
    expect(() => compileUserRegex(pattern)).toThrow(/ReDoS/);
  });

  it.each([
    "(\\w+)\\s*=",
    "(\\d+)-(\\d+)-(\\d+)",
    "ODBC(Open|Output|Close)(Ex)?",
    "^(Load|Init|Run|Exec)_(Sales|Plan|Actual)_(Daily|Monthly)$",
    "password|pwd|passwd|secret|token|key",
    "^(Load|Init)_.*$",
    "(a|b)?c",
    "(a|b){1,3}",
    "[ab]+",
    "a\\/b",
    "(\\w+)?x",
    "colou?r",
    "-?\\d+(\\.\\d+)?",
    "\\bCell(Put|Get)[NS]\\s*\\(",
  ])("still accepts %s", (pattern) => {
    expect(compileUserRegex(pattern, "i")).toBeInstanceOf(RegExp);
  });

  it("rejects unparseable patterns as VALIDATION_ERROR", () => {
    try {
      compileUserRegex("([unbalanced", undefined, "nameRegex");
      throw new Error("expected compileUserRegex to throw");
    } catch (e) {
      expect(e).toBeInstanceOf(TM1Error);
      expect((e as TM1Error).code).toBe(TM1ErrorCode.VALIDATION_ERROR);
    }
  });
});
