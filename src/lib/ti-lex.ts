// Low-level TI text lexing shared by the callgraph, rules, complexity and
// compat scanners: string literals, paren matching, separator splitting.
//
// TI facts this relies on:
//   - strings are single-quoted only; '' inside a string is an escaped quote;
//   - TI has no double-quoted strings, so " is an ordinary character;
//   - a string does not span lines: an unterminated one ends at end-of-line,
//     so it cannot swallow the rest of the text.

/**
 * A TI variable name as TM1 accepts it (`v.A`, `v$A`, `v%A`, ``v`A``).
 * Function names stay `\w`-only; this is for variables.
 */
export const TI_VAR = "[A-Za-z_][\\w.$%`]*";

/** Caps the argument walk of callArgs so an unterminated call cannot scan a whole tab. */
const ARG_SCAN_MAX_CHARS = 2000;

/** Index of the last character of the string literal whose opening quote is at `open`. */
function stringEnd(text: string, open: number): number {
  for (let j = open + 1; j < text.length; j++) {
    const c = text[j];
    if (c === "\n") return j - 1;
    if (c === "'") {
      if (text[j + 1] === "'") {
        j++;
        continue;
      }
      return j;
    }
  }
  return text.length - 1;
}

/**
 * Index of the ')' closing the '(' at `openIdx`, or -1 when unbalanced.
 * Parens inside string literals are ignored. `limit` (exclusive) bounds the scan.
 */
export function matchParen(
  text: string,
  openIdx: number,
  limit = text.length,
): number {
  let depth = 0;
  for (let i = openIdx; i < limit; i++) {
    const c = text[i];
    if (c === "'") {
      i = stringEnd(text, i);
    } else if (c === "(") {
      depth++;
    } else if (c === ")" && --depth === 0) {
      return i;
    }
  }
  return -1;
}

/**
 * Splits `text` at each `sep` outside string literals and at nesting depth 0.
 * `delims` picks the nesting pair: "()" for parens, "{}" for braces.
 * Pieces are returned raw (untrimmed); a trailing separator adds no piece.
 */
function splitRaw(text: string, sep: string, delims: "()" | "{}"): string[] {
  const [open, close] = delims;
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "'") {
      i = stringEnd(text, i);
    } else if (c === open) {
      depth++;
    } else if (c === close) {
      depth--;
    } else if (c === sep && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

/**
 * Splits `text` at each top-level `sep` (outside string literals and nesting).
 * Pieces are trimmed; empty interior pieces are kept, a trailing empty piece is
 * dropped, and blank text yields no pieces.
 */
export function splitTopLevel(
  text: string,
  sep: string,
  delims: "()" | "{}" = "()",
): string[] {
  const parts = splitRaw(text, sep, delims).map((p) => p.trim());
  if (parts[parts.length - 1] === "") parts.pop();
  return parts;
}

/**
 * Raw texts of the arguments of the call whose '(' is at `openIdx`, or null
 * when the call is unterminated within ARG_SCAN_MAX_CHARS.
 */
export function callArgs(text: string, openIdx: number): string[] | null {
  const limit = Math.min(text.length, openIdx + 1 + ARG_SCAN_MAX_CHARS);
  const close = matchParen(text, openIdx, limit);
  if (close === -1) return null;
  return splitRaw(text.slice(openIdx + 1, close), ",", "()");
}

/**
 * The value of an argument that is exactly one TI string literal, with '' read
 * as '; null for anything else.
 */
export function quotedLiteral(argText: string): string | null {
  const m = /^\s*'((?:[^']|'')*)'\s*$/.exec(argText);
  return m ? m[1]!.replace(/''/g, "'") : null;
}

/**
 * Column of the first `#` outside single-quoted string literals, or -1 if none.
 * Respects `''` escaped quotes and stops strings at `\n` like `stringEnd()`.
 */
export function commentColumn(line: string): number {
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === "'") {
      i = stringEnd(line, i);
    } else if (c === "#") {
      return i;
    }
  }
  return -1;
}

/** True when the line is a full-line `#` comment (optional leading whitespace). */
export function isCommentLine(line: string): boolean {
  return line.trimStart().startsWith("#");
}

/** Strips any trailing `#` comment outside single-quoted string literals. */
export function stripLineComment(line: string): string {
  const col = commentColumn(line);
  return col === -1 ? line : line.slice(0, col);
}

/**
 * Replaces single-quoted string literals with same-length spaces and strips
 * any trailing `#` comment outside strings, keeping code offsets unchanged.
 */
export function neutralizeLine(line: string): string {
  let out = "";
  let pos = 0;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === "'") {
      const end = stringEnd(line, i);
      out += line.slice(pos, i) + " ".repeat(end - i + 1);
      i = end;
      pos = end + 1;
    } else if (c === "#") {
      out += line.slice(pos, i);
      return out;
    }
  }
  return out + line.slice(pos);
}

/** A section header line in a TI tab: `572,` / `573,n` / `574,n` / `575,n`. */
export const SECTION_MARKER_RE = /^57[2345],\d*$/;

const ASSIGNMENT_RHS_TOKEN = `(?:[^'#;\\s]|'[^']*')+`;

/** `var = expression` with an optional trailing `;` and comment. */
export const ASSIGNMENT_RE = new RegExp(
  `^\\s*(${TI_VAR})\\s*=\\s*(${ASSIGNMENT_RHS_TOKEN}(?:\\s+${ASSIGNMENT_RHS_TOKEN})*)\\s*(?:;\\s*)?(?:#.*)?$`,
);

/** Trims `s` and cuts it so that the result, ellipsis included, is at most `max` characters. */
export function truncateSnippet(s: string, max: number): string {
  const t = s.trim();
  return t.length > max ? t.slice(0, max - 1) + "…" : t;
}

/**
 * Start index of each standalone `keyword` (case-insensitive, not part of a
 * longer word) outside string literals. `keyword` is given in upper case.
 */
export function keywordPositions(text: string, keyword: string): number[] {
  const found: number[] = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "'") {
      i = stringEnd(text, i);
      continue;
    }
    const end = i + keyword.length;
    if (text.slice(i, end).toUpperCase() !== keyword) continue;
    if (/\w/.test(text[i - 1] ?? "") || /\w/.test(text[end] ?? "")) continue;
    found.push(i);
  }
  return found;
}

/**
 * Joins a statement spread over several lines onto its first line; the lines
 * it absorbed become empty, so the line count (and every line number) is kept.
 * A statement continues while parens are open or the line ends in an operator
 * that still needs its right-hand side.
 */
export function joinContinuationLines(lines: string[]): string[] {
  const result = [...lines];
  let depth = 0;
  let pendingIdx = -1;
  let parts: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    if (trimmed === "" || isCommentLine(trimmed)) {
      if (pendingIdx !== -1) result[i] = "";
      continue;
    }
    if (pendingIdx === -1) pendingIdx = i;
    else result[i] = "";
    // A trailing comment would swallow the joined lines after it.
    const code = stripLineComment(trimmed).trim();
    parts.push(code);

    for (const ch of neutralizeLine(code)) {
      if (ch === "(") depth++;
      else if (ch === ")") depth = Math.max(0, depth - 1);
    }
    // A trailing `=` (not `==`, `<=`, `>=`, `<>`, `!=`) or concat/arithmetic/
    // logical operator needs a right-hand side on the next line.
    const endsWithContinuingOp =
      /(?:^|[^=<>!])=\s*$/.test(code) || /[|+*/&,]\s*$/.test(code);

    if (depth === 0 && !endsWithContinuingOp) {
      result[pendingIdx] = parts.length === 1 ? trimmed : parts.join(" ");
      pendingIdx = -1;
      parts = [];
    }
  }

  if (pendingIdx !== -1) result[pendingIdx] = parts.join(" ");
  return result;
}

/**
 * Puts each TI statement on its own line: multi-line statements are joined
 * (joinContinuationLines), then lines packing several statements
 * (`IF(x); y = 1; ENDIF;`) are split after each `;`. `lineOrigin[i]` is the
 * 1-based source line that `lines[i]` came from.
 */
export function normalizeTiSource(src: string): {
  text: string;
  lines: string[];
  lineOrigin: number[];
} {
  const joined = joinContinuationLines(src.split(/\r?\n/)).join("\n");
  const { text, lineOrigin } = splitMultiStatementLines(joined);
  return { text, lines: text.split("\n"), lineOrigin };
}

/**
 * Splits lines after each `;` outside string literals and `#` comments.
 * `lineOrigin[i]` is the 1-based source line of output line `i + 1`.
 */
function splitMultiStatementLines(src: string): {
  text: string;
  lineOrigin: number[];
} {
  let out = "";
  const lineOrigin = [1];
  let srcLine = 1;
  const copy = (c: string) => {
    out += c;
    if (c === "\n") {
      srcLine++;
      lineOrigin.push(srcLine);
    }
  };
  let inString = false;
  let inLineComment = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    if (inLineComment) {
      copy(c);
      if (c === "\n") inLineComment = false;
      continue;
    }
    if (inString) {
      copy(c);
      if (c === "\n") {
        inString = false; // a literal never spans lines
      } else if (c === "'") {
        if (src[i + 1] === "'") {
          copy("'");
          i++;
        } else {
          inString = false;
        }
      }
      continue;
    }
    if (c === "'") {
      inString = true;
      copy(c);
      continue;
    }
    if (c === "#") {
      inLineComment = true;
      copy(c);
      continue;
    }
    if (c === ";") {
      copy(c);
      const next = src[i + 1];
      if (next !== undefined && next !== "\n" && next !== "\r") {
        out += "\n";
        lineOrigin.push(srcLine);
      }
      continue;
    }
    copy(c);
  }
  return { text: out, lineOrigin };
}
