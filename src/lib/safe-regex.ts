import { TM1Error, TM1ErrorCode } from "../types.js";

const MAX_PATTERN_LENGTH = 500;
const MAX_ALTERNATION_BOUND = 10;
const MAX_SEQUENTIAL_VARIABLE_QUANTIFIERS = 2;
// The same, counting the ones inside groups too: (\w+)(\w+)(\w+)(\w+).
const MAX_TOTAL_VARIABLE_QUANTIFIERS = 3;
// Touching each other across group borders: (\w+)\s*= is fine, (\w+)(\w+)(\w+) not.
const MAX_TOUCHING_VARIABLE_QUANTIFIERS = 2;
// Ways to match through small choices, multiplied up: a{0,5} is 6, a? is 2,
// (a|a) is 2. Each one alone is harmless; ten in a row are millions.
const MAX_CHOICES = 256;

interface QuantifierInfo {
  minRepeat: number;
  maxRepeat: number; // Infinity for unbounded (*, +, {m,})
  variable: boolean; // true when min !== max (e.g. *, +, ?, {m,}, {m,n} m<n)
  unbounded: boolean;
}

interface BranchSummary {
  hasQuantifierGt1: boolean;
  hasUnbounded: boolean;
  hasBackref: boolean;
  sequentialVarCount: number;
  totalVarCount: number;
  choices: number;
  /** First character when it is a plain literal, else undefined. */
  firstLiteral: string | undefined;
  /** Variable quantifiers in a row at the start, and up to the current atom. */
  leadingRun: number;
  run: number;
  /** Only variable quantifiers so far. */
  solid: boolean;
}

/**
 * Static ReDoS safety analyzer for user-supplied regex patterns.
 *
 * Zero dependencies: walks the regex syntax once in linear time to reject
 * exponential and polynomial backtracking patterns before `new RegExp()` runs.
 */
function isUnsafePattern(pattern: string): boolean {
  const UNSAFE = {
    unsafe: true,
    hasQuantifierGt1: true,
    hasUnbounded: true,
    hasBackref: true,
    hasAlternation: true,
    totalVarCount: Infinity,
    choices: Infinity,
    leadingRun: Infinity,
    run: Infinity,
    solid: true,
  };
  let i = 0;
  const len = pattern.length;

  function readQuantifier(): QuantifierInfo | null {
    if (i >= len) return null;
    const ch = pattern[i]!;
    let info: QuantifierInfo | null = null;
    if (ch === "*") {
      i++;
      info = {
        minRepeat: 0,
        maxRepeat: Infinity,
        variable: true,
        unbounded: true,
      };
    } else if (ch === "+") {
      i++;
      info = {
        minRepeat: 1,
        maxRepeat: Infinity,
        variable: true,
        unbounded: true,
      };
    } else if (ch === "?") {
      i++;
      info = { minRepeat: 0, maxRepeat: 1, variable: true, unbounded: false };
    } else if (ch === "{") {
      const m = /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(i));
      if (m) {
        i += m[0].length;
        const min = Number(m[1]);
        if (m[2] === undefined) {
          info = {
            minRepeat: min,
            maxRepeat: min,
            variable: false,
            unbounded: false,
          };
        } else if (m[2] === "") {
          info = {
            minRepeat: min,
            maxRepeat: Infinity,
            variable: true,
            unbounded: true,
          };
        } else {
          const max = Number(m[2]);
          info = {
            minRepeat: min,
            maxRepeat: max,
            variable: min !== max,
            unbounded: false,
          };
        }
      }
    }
    if (info && i < len && (pattern[i] === "?" || pattern[i] === "+")) {
      i++; // lazy / possessive modifier
    }
    return info;
  }

  function skipCharClass(): void {
    i++; // consume '['
    if (i < len && pattern[i] === "^") i++;
    if (i < len && pattern[i] === "]") i++;
    while (i < len) {
      const ch = pattern[i]!;
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === "]") {
        i++;
        return;
      }
      i++;
    }
  }

  function parseGroup(isTopLevel: boolean): {
    unsafe: boolean;
    hasQuantifierGt1: boolean;
    hasUnbounded: boolean;
    hasBackref: boolean;
    hasAlternation: boolean;
    totalVarCount: number;
    choices: number;
    leadingRun: number;
    run: number;
    solid: boolean;
  } {
    let isLookaround = false;
    if (!isTopLevel) {
      // Check group header: (?:, (?=, (?!, (?<=, (?<!, (?<name>
      if (pattern[i] === "?") {
        if (
          pattern.startsWith("?=", i) ||
          pattern.startsWith("?!", i) ||
          pattern.startsWith("?<=", i) ||
          pattern.startsWith("?<!", i)
        ) {
          isLookaround = true;
          i += pattern[i + 1] === "<" ? 3 : 2;
        } else if (pattern.startsWith("?:", i)) {
          i += 2;
        } else if (pattern.startsWith("?<", i)) {
          const close = pattern.indexOf(">", i + 2);
          if (close !== -1) i = close + 1;
        }
      }
    }

    // A branch that starts with a plain character can be told apart by it.
    const firstLiteral = (): string | undefined =>
      /^\w(?![?*{])/.exec(pattern.slice(i, i + 2))?.[0].toLowerCase();
    const newBranch = (): BranchSummary => ({
      hasQuantifierGt1: false,
      hasUnbounded: false,
      hasBackref: false,
      sequentialVarCount: 0,
      totalVarCount: 0,
      choices: 1,
      firstLiteral: firstLiteral(),
      leadingRun: 0,
      run: 0,
      solid: true,
    });

    let branchCount = 1;
    let branch = newBranch();
    const branchChoices: number[] = [];
    const branchStarts = new Set<string | undefined>();
    let groupVarCount = 0;
    let groupLeadingRun = 0;
    let groupRun = 0;
    let groupSolid = false;
    let prevWasVarQuant = false;
    let groupHasQGt1 = false;
    let groupHasUnbounded = false;
    let groupHasBackref = false;

    const flushBranch = () => {
      if (branch.hasQuantifierGt1) groupHasQGt1 = true;
      if (branch.hasUnbounded) groupHasUnbounded = true;
      if (branch.hasBackref) groupHasBackref = true;
      branchChoices.push(branch.choices);
      branchStarts.add(branch.firstLiteral);
      groupVarCount = Math.max(groupVarCount, branch.totalVarCount);
      groupLeadingRun = Math.max(groupLeadingRun, branch.leadingRun);
      groupRun = Math.max(groupRun, branch.run);
      if (branch.solid && branch.run > 0) groupSolid = true;
      branch = newBranch();
      prevWasVarQuant = false;
    };

    while (i < len) {
      const ch = pattern[i]!;
      if (!isTopLevel && ch === ")") {
        i++;
        break;
      }
      if (ch === "|") {
        i++;
        branchCount++;
        flushBranch();
        continue;
      }

      let atomHasQGt1 = false;
      let atomHasUnbounded = false;
      let atomHasBackref = false;
      let atomHasAlt = false;
      let atomChoices = 1;
      let atomRun = { leadingRun: 0, run: 0, solid: false };

      if (ch === "(") {
        i++;
        const inner = parseGroup(false);
        if (inner.unsafe) return UNSAFE;
        atomHasQGt1 = inner.hasQuantifierGt1;
        atomHasUnbounded = inner.hasUnbounded;
        atomHasBackref = inner.hasBackref;
        atomHasAlt = inner.hasAlternation;
        atomChoices = inner.choices;
        atomRun = inner;
        branch.totalVarCount += inner.totalVarCount;
      } else if (ch === "[") {
        skipCharClass();
      } else if (ch === "\\") {
        i++;
        if (i < len) {
          if (pattern[i]! >= "1" && pattern[i]! <= "9") {
            atomHasBackref = true;
          } else if (pattern[i] === "k" && pattern[i + 1] === "<") {
            atomHasBackref = true;
            const close = pattern.indexOf(">", i);
            if (close !== -1) i = close;
          }
          i++;
        }
      } else {
        i++;
      }

      const q = readQuantifier();
      if (q) {
        if (!q.unbounded) {
          atomChoices **= q.maxRepeat;
          if (q.maxRepeat <= 5) atomChoices *= q.maxRepeat - q.minRepeat + 1;
        }
        if (q.maxRepeat > 1) {
          if (atomHasQGt1) return UNSAFE;
          if (atomHasBackref) return UNSAFE;
          if (
            atomHasAlt &&
            (q.unbounded || q.maxRepeat > MAX_ALTERNATION_BOUND)
          ) {
            return UNSAFE;
          }
          branch.hasQuantifierGt1 = true;
        }
        // A variable quantifier inside a repeated group is ambiguous too: (?:\w\w?)+
        if (q.variable) branch.hasQuantifierGt1 = true;
        if (q.unbounded) {
          branch.hasUnbounded = true;
        }
        if (q.variable && (q.unbounded || q.maxRepeat > 5)) {
          if (prevWasVarQuant) {
            return UNSAFE;
          }
          branch.sequentialVarCount++;
          branch.totalVarCount++;
          atomRun = { leadingRun: 1, run: 1, solid: true };
          if (branch.sequentialVarCount > MAX_SEQUENTIAL_VARIABLE_QUANTIFIERS) {
            return UNSAFE;
          }
          prevWasVarQuant = true;
        } else {
          prevWasVarQuant = false;
        }
      } else {
        prevWasVarQuant = false;
      }

      const touching = branch.run + atomRun.leadingRun;
      if (branch.solid) branch.leadingRun = touching;
      branch.run = atomRun.solid ? touching : atomRun.run;
      branch.solid &&= atomRun.solid;
      branch.choices *= atomChoices;
      if (
        touching > MAX_TOUCHING_VARIABLE_QUANTIFIERS ||
        branch.choices > MAX_CHOICES ||
        branch.totalVarCount > MAX_TOTAL_VARIABLE_QUANTIFIERS
      ) {
        return UNSAFE;
      }
      if (atomHasQGt1) branch.hasQuantifierGt1 = true;
      if (atomHasUnbounded) branch.hasUnbounded = true;
      if (atomHasBackref) branch.hasBackref = true;
    }

    flushBranch();

    if (isLookaround && (groupHasUnbounded || groupHasQGt1)) {
      return UNSAFE;
    }

    const distinct =
      branchStarts.size === branchCount && !branchStarts.has(undefined);
    return {
      unsafe: false,
      hasQuantifierGt1: groupHasQGt1,
      hasUnbounded: groupHasUnbounded,
      hasBackref: groupHasBackref,
      hasAlternation: branchCount > 1,
      totalVarCount: groupVarCount,
      leadingRun: groupLeadingRun,
      run: groupRun,
      solid: groupSolid,
      choices: distinct
        ? Math.max(...branchChoices)
        : branchChoices.reduce((a, b) => a + b, 0),
    };
  }

  return parseGroup(true).unsafe;
}

/**
 * Compile a user-supplied regex behind a ReDoS guard.
 *
 * Every `new RegExp(<user/LLM input>)` site must route through this helper.
 * Invalid or unsafe patterns throw VALIDATION_ERROR.
 */
export function compileUserRegex(
  pattern: string,
  flags?: string,
  label = "regex",
): RegExp {
  if (pattern.length > MAX_PATTERN_LENGTH) {
    throw new TM1Error({
      code: TM1ErrorCode.VALIDATION_ERROR,
      message: `${label} rejected: pattern exceeds maximum length of ${MAX_PATTERN_LENGTH} characters.`,
      hint: "Simplify the regex pattern.",
    });
  }
  let compiled: RegExp;
  try {
    compiled = new RegExp(pattern, flags);
  } catch (e) {
    throw new TM1Error({
      code: TM1ErrorCode.VALIDATION_ERROR,
      message: `Invalid ${label}: ${(e as Error).message}`,
      details: pattern,
      hint: "Pattern must be a valid JavaScript regex. Escape backslashes and balance brackets/parens.",
    });
  }
  if (isUnsafePattern(pattern)) {
    throw new TM1Error({
      code: TM1ErrorCode.VALIDATION_ERROR,
      message: `${label} rejected: pattern risks catastrophic backtracking (ReDoS).`,
      details: pattern,
      hint: "Avoid nested quantifiers like (a+)+, repeated alternations like (a|b)*, sequential .* chains, many optional or overlapping parts in a row like a?a?a? or (a|ab)(a|ab), and lookaround quantifiers.",
    });
  }
  return compiled;
}
