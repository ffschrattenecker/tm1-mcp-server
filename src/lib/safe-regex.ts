import { TM1Error, TM1ErrorCode } from "../types.js";

const MAX_PATTERN_LENGTH = 500;
const MAX_ALTERNATION_BOUND = 10;
const MAX_SEQUENTIAL_VARIABLE_QUANTIFIERS = 2;

interface QuantifierInfo {
  maxRepeat: number; // Infinity for unbounded (*, +, {m,})
  variable: boolean; // true when min !== max (e.g. *, +, ?, {m,}, {m,n} m<n)
  unbounded: boolean;
}

interface BranchSummary {
  hasQuantifierGt1: boolean;
  hasUnbounded: boolean;
  hasBackref: boolean;
  sequentialVarCount: number;
}

/**
 * Static ReDoS safety analyzer for user-supplied regex patterns.
 *
 * Zero dependencies: walks the regex syntax once in linear time to reject
 * exponential and polynomial backtracking patterns before `new RegExp()` runs.
 */
function isUnsafePattern(pattern: string): boolean {
  let i = 0;
  const len = pattern.length;

  function readQuantifier(): QuantifierInfo | null {
    if (i >= len) return null;
    const ch = pattern[i]!;
    let info: QuantifierInfo | null = null;
    if (ch === "*") {
      i++;
      info = { maxRepeat: Infinity, variable: true, unbounded: true };
    } else if (ch === "+") {
      i++;
      info = { maxRepeat: Infinity, variable: true, unbounded: true };
    } else if (ch === "?") {
      i++;
      info = { maxRepeat: 1, variable: true, unbounded: false };
    } else if (ch === "{") {
      const m = /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(i));
      if (m) {
        i += m[0].length;
        const min = Number(m[1]);
        if (m[2] === undefined) {
          info = { maxRepeat: min, variable: false, unbounded: false };
        } else if (m[2] === "") {
          info = { maxRepeat: Infinity, variable: true, unbounded: true };
        } else {
          const max = Number(m[2]);
          info = {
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

    let branchCount = 1;
    let branch: BranchSummary = {
      hasQuantifierGt1: false,
      hasUnbounded: false,
      hasBackref: false,
      sequentialVarCount: 0,
    };
    let prevWasVarQuant = false;
    let groupHasQGt1 = false;
    let groupHasUnbounded = false;
    let groupHasBackref = false;

    const flushBranch = () => {
      if (branch.hasQuantifierGt1) groupHasQGt1 = true;
      if (branch.hasUnbounded) groupHasUnbounded = true;
      if (branch.hasBackref) groupHasBackref = true;
      branch = {
        hasQuantifierGt1: false,
        hasUnbounded: false,
        hasBackref: false,
        sequentialVarCount: 0,
      };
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

      if (ch === "(") {
        i++;
        const inner = parseGroup(false);
        if (inner.unsafe) return { ...inner, hasAlternation: branchCount > 1 };
        atomHasQGt1 = inner.hasQuantifierGt1;
        atomHasUnbounded = inner.hasUnbounded;
        atomHasBackref = inner.hasBackref;
        atomHasAlt = inner.hasAlternation;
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
        if (q.maxRepeat > 1) {
          if (atomHasQGt1)
            return {
              unsafe: true,
              hasQuantifierGt1: true,
              hasUnbounded: true,
              hasBackref: atomHasBackref,
              hasAlternation: branchCount > 1,
            };
          if (atomHasBackref)
            return {
              unsafe: true,
              hasQuantifierGt1: true,
              hasUnbounded: q.unbounded,
              hasBackref: true,
              hasAlternation: branchCount > 1,
            };
          if (
            atomHasAlt &&
            (q.unbounded || q.maxRepeat > MAX_ALTERNATION_BOUND)
          ) {
            return {
              unsafe: true,
              hasQuantifierGt1: true,
              hasUnbounded: q.unbounded,
              hasBackref: atomHasBackref,
              hasAlternation: true,
            };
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
            return {
              unsafe: true,
              hasQuantifierGt1: true,
              hasUnbounded: true,
              hasBackref: atomHasBackref,
              hasAlternation: branchCount > 1,
            };
          }
          branch.sequentialVarCount++;
          if (branch.sequentialVarCount > MAX_SEQUENTIAL_VARIABLE_QUANTIFIERS) {
            return {
              unsafe: true,
              hasQuantifierGt1: true,
              hasUnbounded: true,
              hasBackref: atomHasBackref,
              hasAlternation: branchCount > 1,
            };
          }
          prevWasVarQuant = true;
        } else {
          prevWasVarQuant = false;
        }
      } else {
        prevWasVarQuant = false;
      }

      if (atomHasQGt1) branch.hasQuantifierGt1 = true;
      if (atomHasUnbounded) branch.hasUnbounded = true;
      if (atomHasBackref) branch.hasBackref = true;
    }

    flushBranch();

    if (isLookaround && (groupHasUnbounded || groupHasQGt1)) {
      return {
        unsafe: true,
        hasQuantifierGt1: groupHasQGt1,
        hasUnbounded: groupHasUnbounded,
        hasBackref: groupHasBackref,
        hasAlternation: branchCount > 1,
      };
    }

    return {
      unsafe: false,
      hasQuantifierGt1: groupHasQGt1,
      hasUnbounded: groupHasUnbounded,
      hasBackref: groupHasBackref,
      hasAlternation: branchCount > 1,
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
      hint: "Avoid nested quantifiers like (a+)+, repeated alternations like (a|b)*, sequential .* chains, and lookaround quantifiers.",
    });
  }
  return compiled;
}
