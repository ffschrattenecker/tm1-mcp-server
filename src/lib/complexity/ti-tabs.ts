/** Parsing and walking the four code tabs of a TI process. */
import { parseTiCode } from "../callgraph/tiParser.js";
import type { TiStatement } from "../callgraph/types.js";
import { normalizeTiSource } from "../ti-lex.js";

export type TiTab = "prolog" | "metadata" | "data" | "epilog";

export interface StatementVisit {
  stmt: TiStatement;
  /** Number of enclosing while loops. */
  loopDepth: number;
  /** Number of enclosing if / elseif / else bodies. */
  ifDepth: number;
}

/**
 * Yields every statement in pre-order, descending into if/elseif/else and
 * while bodies.
 */
export function* walkStatements(
  stmts: TiStatement[],
  loopDepth = 0,
  ifDepth = 0,
): Generator<StatementVisit> {
  for (const stmt of stmts) {
    yield { stmt, loopDepth, ifDepth };
    if (stmt.type === "if") {
      yield* walkStatements(stmt.thenBody, loopDepth, ifDepth + 1);
      for (const c of stmt.elseIfClauses) {
        yield* walkStatements(c.body, loopDepth, ifDepth + 1);
      }
      yield* walkStatements(stmt.elseBody, loopDepth, ifDepth + 1);
    } else if (stmt.type === "while") {
      yield* walkStatements(stmt.body, loopDepth + 1, ifDepth);
    }
  }
}

export interface ProcessCodeInput {
  prolog: string;
  metadata: string;
  data: string;
  epilog: string;
}

/**
 * Parses one tab for the linter. Bedrock packs many statements onto one line
 * and the parser is line-oriented, so they are split first.
 * Returns null when the tab does not parse.
 */
export function parseTab(
  src: string,
): { ast: TiStatement[]; lineOrigin: number[] } | null {
  const { text, lineOrigin } = normalizeTiSource(src);
  const parsed = parseTiCode(text);
  return parsed.ok ? { ast: parsed.ast, lineOrigin } : null;
}
