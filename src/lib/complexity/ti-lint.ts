/**
 * Semantic TI rules: code that compiles but does not run the way it reads.
 * Rule ideas from deutschebahn/linti (Apache-2.0), reimplemented on this
 * server's parser. Each finding is a TI fact, not a naming or style preference.
 */
import type { TiStatement } from "../callgraph/types.js";
import type { Finding } from "./antipatterns.js";
import { walkStatements, type TiTab } from "./process-metrics.js";
import { SECRET_NAME_RE } from "../mask-secrets.js";
import { commentColumn, isCommentLine, quotedLiteral } from "../ti-lex.js";

interface Ctx {
  process: string;
  tab: TiTab;
  /** Maps a parsed-text line back to the line the author wrote. */
  line: (parsedLine: number) => number;
  findings: Finding[];
}

function push(ctx: Ctx, f: Omit<Finding, "process" | "tab">): void {
  ctx.findings.push({ process: ctx.process, tab: ctx.tab, ...f });
}

function callSnippet(s: { name: string; args: string[] }): string {
  return s.args.length ? `${s.name}(${s.args.join(", ")})` : s.name;
}

// ---- section-placement ----

function sectionPlacement(ast: TiStatement[], ctx: Ctx): void {
  for (const { stmt: s, ifDepth } of walkStatements(ast)) {
    if (s.type !== "functionCall") continue;
    const p = FUNCTION_SECTIONS.get(s.name.toLowerCase());
    if (!p || !p.badIn.includes(ctx.tab)) continue;
    const perRecordTab = ctx.tab === "metadata" || ctx.tab === "data";
    if (p.perRecord && perRecordTab && ifDepth > 0) continue;
    push(ctx, {
      line: ctx.line(s.line),
      rule: "section-placement",
      severity: p.severity,
      snippet: callSnippet(s),
      hint: `${s.name} in the ${ctx.tab} tab: it ${p.reason}`,
    });
  }
}

// ---- unreachable-code ----

/** Statements after which nothing else in the same block runs. Lowercased. */
const TERMINATORS = new Set([
  "processquit",
  "processerror",
  "processbreak",
  "processabort",
  "itemskip",
  "itemreject",
]);

function unreachable(stmts: TiStatement[], ctx: Ctx): void {
  for (let i = 0; i < stmts.length; i++) {
    const s = stmts[i]!;
    if (s.type === "if") {
      unreachable(s.thenBody, ctx);
      for (const c of s.elseIfClauses) unreachable(c.body, ctx);
      unreachable(s.elseBody, ctx);
    } else if (s.type === "while") {
      unreachable(s.body, ctx);
    } else if (
      s.type === "functionCall" &&
      TERMINATORS.has(s.name.toLowerCase()) &&
      i + 1 < stmts.length
    ) {
      push(ctx, {
        line: ctx.line(stmts[i + 1]!.line),
        rule: "unreachable-code",
        severity: "warn",
        snippet: callSnippet(s),
        hint: `Code after ${s.name} in the same block never runs. Remove it, or put it before ${s.name}.`,
      });
      return;
    }
  }
}

// ---- datasource-after-prolog ----

// The ASCII delimiter/quote/separator variables are absent on purpose: they
// also format ASCIIOutput/TextOutput, so setting them later is an idiom.
const DATASOURCE_VARS = new Set([
  "datasourcetype",
  "datasourcenameforserver",
  "datasourcenameforclient",
  "datasourceasciiheaderrecords",
  "datasourcecubeview",
  "datasourcedimensionsubset",
  "datasourcequery",
  "datasourceusername",
  "datasourcepassword",
]);

function datasourceAfterProlog(ast: TiStatement[], ctx: Ctx): void {
  if (ctx.tab === "prolog") return;
  for (const { stmt: s } of walkStatements(ast)) {
    if (s.type !== "assignment") continue;
    if (!DATASOURCE_VARS.has(s.variable.toLowerCase())) continue;
    push(ctx, {
      line: ctx.line(s.line),
      rule: "datasource-after-prolog",
      severity: "warn",
      snippet: `${s.variable} = ${s.expression}`,
      hint: `TM1 opens the datasource when the Prolog ends, so setting ${s.variable} in the ${ctx.tab} tab does not change what this run reads. Set it in the Prolog.`,
    });
  }
}

// ---- hardcoded-credential ----

/** Function → index of its password argument. Lowercased. */
const PASSWORD_ARG = new Map([
  ["odbcopen", 2],
  ["odbcopenex", 2],
]);

// Narrower than mask-secrets' isSecretName (no `auth`, `key`): a wrong mask
// costs nothing, a wrong warning teaches the reader to skip the list.

function hardcodedSecret(ast: TiStatement[], ctx: Ctx): void {
  for (const { stmt: s } of walkStatements(ast)) {
    if (s.type === "functionCall") {
      const idx = PASSWORD_ARG.get(s.name.toLowerCase());
      const arg = idx === undefined ? undefined : s.args[idx];
      if (arg !== undefined && quotedLiteral(arg)) {
        push(ctx, {
          line: ctx.line(s.line),
          rule: "hardcoded-credential",
          severity: "warn",
          snippet: `${s.name}(…, '***')`,
          hint: `${s.name} gets its password as a literal, so the credential is stored in the process code and in every export. Read it from a parameter or a secured cube instead.`,
        });
      }
    } else if (
      s.type === "assignment" &&
      SECRET_NAME_RE.test(s.variable) &&
      quotedLiteral(s.expression.trim())
    ) {
      push(ctx, {
        line: ctx.line(s.line),
        rule: "hardcoded-credential",
        severity: "warn",
        snippet: `${s.variable} = '***'`,
        hint: `'${s.variable}' is set from a literal, so the credential is stored in the process code and in every export. Read it from a parameter or a secured cube instead.`,
      });
    }
  }
}

// ---- trailing-comment ----

/**
 * Column of a `#` that follows code on the same line, or -1. TI comments must
 * start the line: `x = 1; # note` does not compile, and the compiler's message
 * (`Syntax error on or before …`) does not say why.
 */
function trailingCommentAt(line: string): number {
  if (isCommentLine(line)) return -1;
  return commentColumn(line);
}

/** Runs on the raw text, so it also covers a tab the parser rejects. */
export function trailingComments(
  process: string,
  tab: TiTab,
  src: string,
): Finding[] {
  const out: Finding[] = [];
  src.split(/\r?\n/).forEach((text, i) => {
    const col = trailingCommentAt(text);
    if (col < 0) return;
    out.push({
      process,
      tab,
      line: i + 1,
      rule: "trailing-comment",
      severity: "error",
      snippet: text.trim(),
      hint: "TI comments must start the line; a # after code is a syntax error. Move the comment to its own line.",
    });
  });
  return out;
}

/** All AST-based semantic rules for one parsed tab. */
export function semanticFindings(
  ast: TiStatement[],
  ctx: Omit<Ctx, "findings">,
): Finding[] {
  const c: Ctx = { ...ctx, findings: [] };
  sectionPlacement(ast, c);
  unreachable(ast, c);
  datasourceAfterProlog(ast, c);
  hardcodedSecret(ast, c);
  return c.findings;
}

// ─── Function Section Placement Table ────────────────────────────────────────

/**
 * Which TI procedure a function may, or should, run in.
 *
 * Section restrictions come from IBM's per-function references, as surveyed by
 * deutschebahn/linti (docs/function-placement.md, Apache-2.0). IBM's general
 * guidance allows any function in any procedure; a function reference that
 * restricts it wins. Functions whose references are silent or contradictory
 * (ExecuteProcess, ItemReject, DimensionElementDelete, …) are deliberately
 * absent, as are the *Direct edits, which are valid everywhere.
 */

export interface Placement {
  /** Procedures the function should not appear in. */
  badIn: ReadonlyArray<TiTab>;
  /** error = IBM documents the restriction; warn = it runs, but not as intended. */
  severity: "error" | "warn";
  /**
   * The cost is repetition: Metadata and Data run once per source record.
   * A call inside an If there is usually a deliberate one-off, so it is not reported.
   */
  perRecord?: boolean;
  reason: string;
}

const ONCE: Omit<Placement, "reason"> = {
  badIn: ["metadata", "data"],
  severity: "warn",
  perRecord: true,
};

const ONCE_REASON =
  "is a once-per-process operation, but Metadata and Data run once per source record. Move it to the Prolog or Epilog.";

const entries: Array<[string[], Placement]> = [
  [
    ["DimensionElementInsert", "HierarchyElementInsert"],
    {
      badIn: ["data", "epilog"],
      severity: "error",
      reason:
        "is restricted by IBM to the Prolog and Metadata. Insert in Metadata, or use the *Direct variant in Data.",
    },
  ],
  [
    ["DimensionElementComponentAdd", "HierarchyElementComponentAdd"],
    {
      badIn: ["epilog"],
      severity: "error",
      reason:
        "is not allowed in the Epilog (IBM). Add components in Metadata, or use the *Direct variant.",
    },
  ],
  [
    ["DisableBulkLoadMode"],
    {
      badIn: ["prolog", "metadata", "data"],
      severity: "error",
      reason:
        "belongs on the last line of the Epilog (IBM): bulk load mode holds the server for this process until it is disabled.",
    },
  ],
  [
    ["AddInfoCubeRestriction"],
    {
      badIn: ["metadata", "data", "epilog"],
      severity: "error",
      reason: "must be placed in the Prolog (IBM).",
    },
  ],
  [
    ["DisableMTQViewConstruct"],
    {
      badIn: ["metadata", "data"],
      severity: "error",
      reason: "must be in the Prolog, or on the last line of the Epilog (IBM).",
    },
  ],
  [
    ["ItemSkip"],
    {
      badIn: ["prolog", "epilog"],
      severity: "error",
      reason:
        "skips the current source record, so it only means something in Metadata or Data.",
    },
  ],
  [
    [
      "AddClient",
      "DeleteClient",
      "AddGroup",
      "DeleteGroup",
      "CellSecurityCubeCreate",
      "CellSecurityCubeDestroy",
    ],
    {
      badIn: ["data", "epilog"],
      severity: "warn",
      reason:
        "changes metadata, and IBM says not to use it in Data or Epilog; client and group changes take effect when the Metadata procedure ends.",
    },
  ],
  [
    ["DimensionUpdateDirect", "HierarchyUpdateDirect"],
    {
      ...ONCE,
      reason:
        "makes a full copy of the dimension first (IBM), and Metadata and Data repeat that cost per source record. Call it in the Prolog or Epilog.",
    },
  ],
  [
    [
      "DimensionDeleteAllElements",
      "DimensionDeleteElements",
      "HierarchyDeleteAllElements",
      "HierarchyDeleteElements",
    ],
    {
      badIn: ["metadata", "data", "epilog"],
      severity: "warn",
      perRecord: true,
      reason:
        "empties the dimension: in Metadata or Data once per source record, in the Epilog after the process built it. Call it in the Prolog.",
    },
  ],
  [
    [
      "CubeClearData",
      "ViewZeroOut",
      "CubeProcessFeeders",
      "SecurityRefresh",
      "SaveDataAll",
      "CubeSaveData",
      "CubeCreate",
      "CubeDestroy",
      "DimensionCreate",
      "DimensionDestroy",
      "HierarchyCreate",
      "HierarchyDestroy",
      "ViewCreate",
      "ViewDestroy",
      "ViewCreateByMDX",
      "SubsetCreate",
      "SubsetDestroy",
      "SubsetCreateByMDX",
      "RefreshMdxHierarchy",
      "CubeSetLogChanges",
      "EnableBulkLoadMode",
      "ASCIIDelete",
      "DimensionSortOrder",
      "HierarchySortOrder",
    ],
    { ...ONCE, reason: ONCE_REASON },
  ],
  [
    ["EnableMTQViewConstruct"],
    {
      badIn: ["metadata", "data"],
      severity: "warn",
      reason: "is meant for the Prolog or Epilog (IBM).",
    },
  ],
  [
    ["SetInputCharacterSet"],
    {
      badIn: ["metadata", "data", "epilog"],
      severity: "warn",
      reason:
        "only affects how the source is opened, which happens after the Prolog. Call it in the Prolog.",
    },
  ],
];

/** Lowercased function name → placement rule. */
export const FUNCTION_SECTIONS: ReadonlyMap<string, Placement> = new Map(
  entries.flatMap(([names, p]) =>
    names.map((n) => [n.toLowerCase(), p] as const),
  ),
);
