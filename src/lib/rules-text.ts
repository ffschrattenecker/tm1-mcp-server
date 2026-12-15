import { TM1Error, TM1ErrorCode } from "../types.js";
import {
  callArgs,
  isCommentLine,
  neutralizeLine,
  quotedLiteral,
  stripLineComment,
} from "./ti-lex.js";

// ─── Rule Structure & Directives ─────────────────────────────────────────────

interface ParsedRulesLine {
  lineIndex: number;
  raw: string;
  trimmed: string;
  isComment: boolean;
  isBlank: boolean;
  isSkipcheck: boolean;
  isFeedersMarker: boolean;
  section: "rules" | "feeders";
}

export interface RulesAst {
  lines: ParsedRulesLine[];
  hasSkipcheck: boolean;
  hasFeedstrings: boolean;
}

export type RulesDirective =
  "SKIPCHECK" | "FEEDERS" | "FEEDSTRINGS" | "UNDEFVALS";

const DIRECTIVE_RE =
  /^\s*(SKIPCHECK|FEEDERS|FEEDSTRINGS|UNDEFVALS)\s*;?\s*(?:#.*)?$/i;

/**
 * The directive a rules line consists of, or null. Case-insensitive; the `;`
 * and a trailing `# comment` are optional. A commented-out directive is null.
 */
export function directiveOf(line: string): RulesDirective | null {
  const m = DIRECTIVE_RE.exec(line);
  return m ? (m[1]!.toUpperCase() as RulesDirective) : null;
}

/** True when some line of `text` is the given directive. */
export function hasDirective(text: string, directive: RulesDirective): boolean {
  return splitLines(text).some((line) => directiveOf(line) === directive);
}

/** Lightweight check for a SKIPCHECK directive outside comments. */
export function hasSkipcheck(text: string): boolean {
  return hasDirective(text, "SKIPCHECK");
}

export function parseRules(text: string): RulesAst {
  const rawLines = text.split("\n");
  let hasSkipcheckDirective = false;
  let hasFeedstrings = false;
  let inFeeders = false;

  const lines: ParsedRulesLine[] = rawLines.map((raw, lineIndex) => {
    const trimmed = raw.replace(/\r$/, "").trim();
    const isComment = isCommentLine(trimmed);
    const isBlank = trimmed === "";
    const directive = directiveOf(trimmed);
    const isSkipcheck = directive === "SKIPCHECK";
    const isFeedstrings = directive === "FEEDSTRINGS";
    const isFeedersMarker = directive === "FEEDERS";

    if (isSkipcheck) {
      hasSkipcheckDirective = true;
    }
    if (isFeedstrings) {
      hasFeedstrings = true;
    }
    // Capture section BEFORE the marker flips state: the `FEEDERS;` marker
    // line itself belongs to the rules section it closes.
    const section: "rules" | "feeders" = inFeeders ? "feeders" : "rules";
    if (isFeedersMarker) {
      inFeeders = true;
    }

    return {
      lineIndex,
      raw,
      trimmed,
      isComment,
      isBlank,
      isSkipcheck,
      isFeedersMarker,
      section,
    };
  });

  return {
    lines,
    hasSkipcheck: hasSkipcheckDirective,
    hasFeedstrings,
  };
}

// ─── Outline & Line Slicing ──────────────────────────────────────────────────

/** Upper bound on outline entries; a rule file of 5000 one-line comments must not become a 5000-entry outline. */
export const OUTLINE_MAX_ENTRIES = 200;
const OUTLINE_TEXT_MAX = 100;

export interface OutlineEntry {
  /** 1-based line number. */
  line: number;
  text: string;
}

// A comment line that carries no words: `####`, `# =====`, `#-----`.
const DECORATION = /^\s*#[\s#=\-*~_+.]*$/;

export function splitLines(text: string): string[] {
  return text.split(/\r?\n/);
}

/**
 * Section markers: the rule directives (SKIPCHECK, FEEDERS, FEEDSTRINGS,
 * UNDEFVALS) and the first worded line of every comment block.
 */
export function outlineRules(text: string): {
  outline: OutlineEntry[];
  truncated: boolean;
} {
  const lines = splitLines(text);
  const outline: OutlineEntry[] = [];
  let inBlock = false;
  let blockLabelled = false;
  let truncated = false;
  const push = (i: number) => {
    if (outline.length >= OUTLINE_MAX_ENTRIES) {
      truncated = true;
      return;
    }
    const t = lines[i]!.trim();
    outline.push({
      line: i + 1,
      text:
        t.length > OUTLINE_TEXT_MAX ? `${t.slice(0, OUTLINE_TEXT_MAX)}…` : t,
    });
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const isComment = isCommentLine(line);
    if (!isComment) {
      inBlock = false;
      if (directiveOf(line)) push(i);
      continue;
    }
    if (!inBlock) {
      inBlock = true;
      blockLabelled = false;
    }
    if (!blockLabelled && !DECORATION.test(line)) {
      push(i);
      blockLabelled = true;
    }
  }
  return { outline, truncated };
}

/**
 * Lines `from`..`to` (1-based, inclusive), clamped to the text. Returns the
 * slice verbatim — no line-number prefixes — so it can be quoted back into a
 * `find` string for a rules patch.
 */
export function sliceLines(
  text: string,
  from: number,
  to: number,
): { text: string; from: number; to: number } {
  const lines = splitLines(text);
  const start = Math.max(1, Math.min(from, lines.length));
  const end = Math.max(start, Math.min(to, lines.length));
  return { text: lines.slice(start - 1, end).join("\n"), from: start, to: end };
}

// ─── Find/Replace Patching ───────────────────────────────────────────────────

export interface RulesEdit {
  find: string;
  replace: string;
}

function lineOf(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}

export function applyRulesPatch(current: string, edits: RulesEdit[]): string {
  const crlf = current.includes("\r\n");
  let text = current.replace(/\r\n/g, "\n");
  edits.forEach((edit, i) => {
    const find = edit.find.replace(/\r\n/g, "\n");
    if (find === "") {
      throw new TM1Error({
        code: TM1ErrorCode.VALIDATION_ERROR,
        message: `edits[${i}].find is empty.`,
      });
    }
    const at: number[] = [];
    for (let p = text.indexOf(find); p !== -1; p = text.indexOf(find, p + 1))
      at.push(p);
    if (at.length !== 1) {
      const where =
        at.length > 1
          ? ` at lines ${at
              .slice(0, 10)
              .map((p) => lineOf(text, p))
              .join(", ")}${at.length > 10 ? ", …" : ""}`
          : "";
      throw new TM1Error({
        code: TM1ErrorCode.VALIDATION_ERROR,
        message: `edits[${i}].find matches ${at.length} times${where}; it must match exactly once. Nothing was written.`,
        hint:
          at.length === 0
            ? "Re-read the current text with tm1_get_cube_rules (lineRange) and quote it verbatim — earlier edits in the same call apply first."
            : "Extend find with neighbouring lines until it is unique.",
        details: JSON.stringify({ edit: i, matches: at.length }),
      });
    }
    const p = at[0]!;
    text =
      text.slice(0, p) +
      edit.replace.replace(/\r\n/g, "\n") +
      text.slice(p + find.length);
  });
  return crlf ? text.replace(/\n/g, "\r\n") : text;
}

// ─── DB() Call Scanning ──────────────────────────────────────────────────────

/** One DB( call in rules or feeder text. */
export interface DbCall {
  /** The cube name when the first argument is a string literal, else null. */
  cube: string | null;
  /** Arguments after the cube: literal values, null for a non-literal argument. */
  elements: Array<string | null>;
  /** 1-based line of the `DB(` token. */
  line: number;
  /** Offset of the `DB(` token in the text. */
  index: number;
}

/**
 * Every DB( call in `rulesText`, including ones whose arguments run over
 * several lines. DB( inside string literals and comments is not a call.
 * Calls whose argument list is unterminated are skipped.
 */
export function findDbCalls(rulesText: string): DbCall[] {
  const lines = rulesText.replace(/\r\n/g, "\n").split("\n");
  // Strings blanked and comments cut, offsets unchanged: DB( is searched here.
  const neutral = lines.map(neutralizeLine);
  // The same lines with only the comment cut, for reading the arguments.
  const code = lines.map(stripLineComment).join("\n");
  const searched = neutral.join("\n");
  const calls: DbCall[] = [];
  const re = /\bDB\s*\(/gi;
  let line = 1;
  let counted = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(searched)) !== null) {
    const args = callArgs(code, m.index + m[0].length - 1);
    if (args === null) continue;
    for (let i = counted; i < m.index; i++) {
      if (searched[i] === "\n") line++;
    }
    counted = m.index;
    calls.push({
      cube: quotedLiteral(args[0] ?? "") || null,
      elements: args.slice(1).map((a) => quotedLiteral(a)),
      line,
      index: m.index,
    });
  }
  return calls;
}
