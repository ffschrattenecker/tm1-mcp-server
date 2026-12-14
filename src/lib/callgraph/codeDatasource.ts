import { splitMultiStatementLines } from "../complexity/process-metrics.js";
import { TI_DATASOURCE_TYPES } from "../pro-parser.js";
import { ASSIGNMENT_RE, neutralizeLine, stripLineComment } from "../ti-lex.js";
import { splitDimensionHierarchy, tm1NameEquals } from "../tm1-name.js";
import type { DataSourceEntry } from "./dataFlow.js";
import { joinContinuationLines } from "./tiParser.js";
import { buildProcessEnv, resolveExpression } from "./variableEnv.js";

export type CodeDatasourceField = "type" | "sourceName" | "view" | "subset";

export interface CodeDatasource {
  type?: string;
  sourceName?: string;
  view?: string;
  subset?: string;
  unresolved?: Partial<Record<CodeDatasourceField, string>>;
}

export interface UnresolvedDatasource {
  process: string;
  field: CodeDatasourceField;
  expr: string;
}

export interface CodeDatasourceScope {
  cube?: string;
  dimension?: string;
}

const FIELD_MAP: Record<string, CodeDatasourceField> = {
  datasourcetype: "type",
  datasourcenameforserver: "sourceName",
  datasourcecubeview: "view",
  datasourcedimensionsubset: "subset",
};

/**
 * Extracts Prolog `DataSource*` variable assignments from a TI process.
 * Returns `undefined` when the Prolog mentions no datasource assignment.
 */
export function extractCodeDatasource(
  prolog: string,
  paramNames: string[],
): CodeDatasource | undefined {
  if (!/datasource/i.test(prolog)) return undefined;

  const joined = joinContinuationLines(prolog.split("\n")).join("\n");
  const { text: normalized } = splitMultiStatementLines(joined);
  const env = buildProcessEnv(normalized, paramNames);

  const literalVal: Partial<Record<CodeDatasourceField, string>> = {};
  const exprs: Partial<Record<CodeDatasourceField, Set<string>>> = {};
  const ambiguous = new Set<CodeDatasourceField>();
  let depth = 0;
  let found = false;

  for (const rawLine of normalized.split("\n")) {
    const neutral = neutralizeLine(rawLine);
    if (/\b(?:IF|WHILE)\s*\(/i.test(neutral)) depth++;
    if (/\b(?:ENDIF|END)\b/i.test(neutral) && depth > 0) depth--;

    const m = ASSIGNMENT_RE.exec(stripLineComment(rawLine));
    if (!m) continue;

    const field = FIELD_MAP[m[1]!.toLowerCase()];
    if (!field) continue;

    found = true;
    const expr = m[2]!.trim();
    const set = (exprs[field] ??= new Set<string>());
    set.add(expr);

    const binding = resolveExpression(expr, env);
    if (depth === 0 && binding.kind === "literal" && !ambiguous.has(field)) {
      const prev = literalVal[field];
      if (prev === undefined || prev === binding.value) {
        literalVal[field] = binding.value;
        continue;
      }
    }
    ambiguous.add(field);
    delete literalVal[field];
  }

  if (!found) return undefined;

  const unresolved: Partial<Record<CodeDatasourceField, string>> = {};
  for (const field of ambiguous) {
    const set = exprs[field];
    if (set && set.size > 0) unresolved[field] = [...set].join(" / ");
  }

  return {
    ...literalVal,
    ...(Object.keys(unresolved).length > 0 ? { unresolved } : {}),
  };
}

function isFieldRelevantToScope(
  field: CodeDatasourceField,
  effectiveType: string,
  effectiveSourceName: string | undefined,
  unresolved: Partial<Record<CodeDatasourceField, string>>,
  scope?: CodeDatasourceScope,
): boolean {
  if (!scope) return true;
  if (field === "type") return true;

  if (
    effectiveType === "ASCII" ||
    effectiveType === "ODBC" ||
    effectiveType === "TM1Process" ||
    effectiveType === "None"
  ) {
    return false;
  }

  if (effectiveType === "TM1CubeView") {
    if (field === "subset") return false;
    if (field === "sourceName") return true;
    // field === "view"
    if (unresolved.sourceName) return true;
    if (scope.dimension) return true;
    return Boolean(
      scope.cube &&
      effectiveSourceName &&
      tm1NameEquals(effectiveSourceName, scope.cube),
    );
  }

  if (effectiveType === "TM1DimensionSubset") {
    if (field === "view" || !scope.dimension) return false;
    if (field === "sourceName") return true;
    // field === "subset"
    if (unresolved.sourceName) return true;
    return Boolean(
      effectiveSourceName &&
      tm1NameEquals(
        splitDimensionHierarchy(effectiveSourceName).dimension,
        scope.dimension,
      ),
    );
  }

  // effectiveType === "Unknown"
  if (field === "subset" && !scope.dimension) return false;
  return true;
}

/**
 * Overlays Prolog-set datasources onto stored `DataSourceEntry` rows,
 * marking overridden entries with `setInCode: true` and collecting
 * trace-scoped unresolved datasource fields.
 */
export function applyCodeDatasources(
  stored: DataSourceEntry[],
  byProcess: Map<string, CodeDatasource>,
  scope?: CodeDatasourceScope,
): { entries: DataSourceEntry[]; unresolved: UnresolvedDatasource[] } {
  const unresolved: UnresolvedDatasource[] = [];

  const entries = stored.map((entry): DataSourceEntry => {
    const code = byProcess.get(entry.name.toLowerCase());
    if (!code) return entry;

    const effectiveType =
      code.type !== undefined
        ? (TI_DATASOURCE_TYPES[code.type.toUpperCase()] ?? "Unknown")
        : entry.type;
    const typeChanged = code.type !== undefined && effectiveType !== entry.type;
    const unres = code.unresolved ?? {};

    const sourceName =
      code.sourceName !== undefined
        ? code.sourceName
        : unres.sourceName || typeChanged
          ? undefined
          : entry.sourceName;
    const view =
      code.view !== undefined
        ? code.view
        : unres.view || typeChanged
          ? undefined
          : entry.view;
    const subset =
      code.subset !== undefined
        ? code.subset
        : unres.subset || typeChanged
          ? undefined
          : entry.subset;

    for (const field of ["type", "sourceName", "view", "subset"] as const) {
      const expr = unres[field];
      if (
        expr &&
        isFieldRelevantToScope(field, effectiveType, sourceName, unres, scope)
      ) {
        unresolved.push({ process: entry.name, field, expr });
      }
    }

    return {
      name: entry.name,
      type: effectiveType,
      ...(sourceName !== undefined ? { sourceName } : {}),
      ...(view !== undefined ? { view } : {}),
      ...(subset !== undefined ? { subset } : {}),
      setInCode: true,
    };
  });

  return { entries, unresolved };
}
