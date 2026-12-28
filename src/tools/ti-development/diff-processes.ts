import { z } from "zod";
import {
  TM1Error,
  TM1ErrorCode,
  type IgnoredColumn,
  type ProcessParameter,
  type ProcessVariable,
  type DataSource,
} from "../../types.js";
import { ignoredColumnsOf } from "../../lib/git-process.js";
import { loadProSource } from "./pro-source.js";
import { TI_TABS, type TiTab } from "../../schemas/processes.js";
import {
  MASK_SECRETS_DESCRIPTION,
  maskCode,
  resolveMaskSecrets,
  maskSecretsInput,
} from "../../lib/mask-secrets.js";
import { READ_ONLY } from "../annotations.js";
import { defineTool } from "../define-tool.js";
import { tabCodeDiff } from "../../lib/line-diff.js";
import { jsonResult } from "../format.js";

// ── param / var / ignored-column / datasource diff ───────────────────────────

/**
 * Diffs two lists by key: keys only in `b` are added, keys only in `a` are
 * removed, and keys in both whose items `isChanged` reports are changed.
 */
export function diffByKey<T, K>(
  a: T[],
  b: T[],
  key: (item: T) => K,
  isChanged: (x: T, y: T) => boolean,
) {
  const ma = new Map(a.map((x) => [key(x), x]));
  const mb = new Map(b.map((y) => [key(y), y]));
  const added: K[] = [];
  const removed: K[] = [];
  const changed: Array<{ key: K; a: T; b: T }> = [];
  for (const [k, y] of mb) {
    const x = ma.get(k);
    if (x === undefined) added.push(k);
    else if (isChanged(x, y)) changed.push({ key: k, a: x, b: y });
  }
  for (const k of ma.keys()) if (!mb.has(k)) removed.push(k);
  return {
    identical:
      added.length === 0 && removed.length === 0 && changed.length === 0,
    added,
    removed,
    changed,
  };
}

export function diffParams(a: ProcessParameter[], b: ProcessParameter[]) {
  const d = diffByKey(
    a,
    b,
    (p) => p.name,
    (pa, pb) =>
      pa.type !== pb.type ||
      String(pa.defaultValue ?? "") !== String(pb.defaultValue ?? "") ||
      (pa.prompt ?? "") !== (pb.prompt ?? ""),
  );
  return {
    identical: d.identical,
    added: d.added,
    removed: d.removed,
    changed: d.changed.map(({ key, a: pa, b: pb }) => ({
      name: key,
      a: pa,
      b: pb,
    })),
  };
}

export function diffVars(a: ProcessVariable[], b: ProcessVariable[]) {
  const d = diffByKey(
    a,
    b,
    (v) => v.name,
    (va, vb) => va.type !== vb.type || va.position !== vb.position,
  );
  return {
    identical: d.identical,
    added: d.added,
    removed: d.removed,
    changed: d.changed.map(({ key, a: va, b: vb }) => ({
      name: key,
      a: va,
      b: vb,
    })),
  };
}

// Columns set to "Ignore" carry no variable, so diffVars cannot see them: two
// processes differing only in which columns they skip would otherwise come
// back identical.
export function diffIgnoredColumns(a: IgnoredColumn[], b: IgnoredColumn[]) {
  const d = diffByKey(
    a,
    b,
    (c) => c.position,
    (ca, cb) => ca.name !== cb.name,
  );
  return {
    identical: d.identical,
    added: d.added,
    removed: d.removed,
    renamed: d.changed.map(({ key, a: ca, b: cb }) => ({
      position: key,
      ...(ca.name !== undefined ? { a: ca.name } : {}),
      ...(cb.name !== undefined ? { b: cb.name } : {}),
    })),
  };
}

// Shared by tm1_diff_processes and tm1_upsert_process so both diffs check the same fields.
export function diffDs(a: DataSource, b: DataSource) {
  const diffs: string[] = [];
  const fields: Array<keyof DataSource> = [
    "type",
    "dataSourceNameForServer",
    "dataSourceNameForClient",
    "asciiDelimiterChar",
    "asciiQuoteCharacter",
    "asciiDecimalSeparator",
    "asciiThousandSeparator",
    "asciiHeaderRecords",
    "view",
    "subset",
    "userName",
    // The SQL is the substance of an ODBC source: two processes that differ
    // only in their query are not the same process. `password` stays out —
    // both sides read back redacted, so it can only produce noise.
    "query",
  ];
  for (const f of fields) {
    if ((a[f] ?? "") !== (b[f] ?? ""))
      diffs.push(
        `${String(f)}: ${JSON.stringify(a[f])} → ${JSON.stringify(b[f])}`,
      );
  }
  // Compared with their defaults filled in: the .pro parser sets the
  // delimiter type only on ASCII sources and v12 never returns usesUnicode,
  // so a bare comparison would report a difference nobody made.
  const delimiter = (d: DataSource) =>
    d.type === "ASCII" ? (d.asciiDelimiterType ?? "Character") : undefined;
  if (delimiter(a) !== delimiter(b))
    diffs.push(
      `asciiDelimiterType: ${JSON.stringify(delimiter(a))} → ${JSON.stringify(delimiter(b))}`,
    );
  if ((a.usesUnicode ?? false) !== (b.usesUnicode ?? false))
    diffs.push(
      `usesUnicode: ${JSON.stringify(a.usesUnicode ?? false)} → ${JSON.stringify(b.usesUnicode ?? false)}`,
    );
  return { identical: diffs.length === 0, differences: diffs };
}

// ── tool ──────────────────────────────────────────────────────────────────────

export const registerDiffProcesses = defineTool({
  name: "tm1_diff_processes",
  description: [
    "Diff two installed TI processes on one server or across connections (connectionB, e.g. DEV vs PROD),",
    "or diff an installed process against a local .pro file (proFilePath / proContent).",
  ],
  keywords: [
    "compare processes",
    "dev vs prod",
    "server diff",
    "compare pro file",
  ],
  annotations: READ_ONLY,
  peer: true,
  input: {
    processA: z
      .string()
      .optional()
      .describe(
        "First process name (case-sensitive). Default: from .pro 602 line when proFilePath/proContent is given.",
      ),
    processB: z
      .string()
      .optional()
      .describe(
        "Second process name (case-sensitive), read from connectionB. Default: processA.",
      ),
    proFilePath: z
      .string()
      .optional()
      .describe("Absolute path to a local .pro file to diff against processA."),
    proContent: z
      .string()
      .optional()
      .describe("Raw .pro file content to diff against processA."),
    tabs: z
      .array(z.enum(TI_TABS))
      .optional()
      .describe("Tabs to diff (default: all four)"),
    contextLines: z
      .number()
      .int()
      .min(0)
      .max(10)
      .optional()
      .default(3)
      .describe(
        "Lines of context around each changed hunk (default 3, max 10)",
      ),
    maskSecrets: maskSecretsInput(
      `${MASK_SECRETS_DESCRIPTION} Applied to both sides before diffing, so a credential on one side cannot leak through the diff.`,
    ),
  },
  handler: async (
    {
      processA: processAArg,
      processB: processBArg,
      proFilePath,
      proContent,
      tabs,
      contextLines,
      maskSecrets,
    },
    { a, b },
  ) => {
    const diffTabs: readonly TiTab[] = tabs && tabs.length > 0 ? tabs : TI_TABS;
    const mask = resolveMaskSecrets(maskSecrets) ? maskCode : (s: string) => s;

    if (proFilePath !== undefined || proContent !== undefined) {
      const parsed = await loadProSource({
        filePath: proFilePath,
        content: proContent,
      });
      const name = processAArg ?? parsed.name;
      if (!name) {
        throw new TM1Error({
          code: TM1ErrorCode.VALIDATION_ERROR,
          message: "Process name not found in .pro and no processA provided",
        });
      }
      const [installedCode, installedParams, installedLayout, installedDs] =
        await Promise.all([
          a.client.processes.getCode(name),
          a.client.processes.getParameters(name),
          a.client.processes.getVariableLayout(name),
          a.client.processes.getDataSource(name),
        ]);
      const tabResults = diffTabs.map((tab) => ({
        tab,
        ...tabCodeDiff(
          mask(installedCode[tab]),
          mask(parsed[tab]),
          contextLines,
        ),
      }));
      const parameters = diffParams(installedParams, parsed.parameters);
      const variables = diffVars(installedLayout.variables, parsed.variables);
      const ignoredColumns = diffIgnoredColumns(
        installedLayout.ignoredColumns,
        ignoredColumnsOf(parsed.variablesUIData ?? []),
      );
      const dataSource = diffDs(installedDs, parsed.dataSource);
      const identical =
        tabResults.every((t) => t.identical) &&
        parameters.identical &&
        variables.identical &&
        ignoredColumns.identical &&
        dataSource.identical;
      return jsonResult({
        processName: name,
        identical,
        tabs: tabResults,
        parameters,
        variables,
        ignoredColumns,
        dataSource,
      });
    }

    if (!processAArg) {
      throw new TM1Error({
        code: TM1ErrorCode.VALIDATION_ERROR,
        message: "Provide processA (or proFilePath/proContent).",
      });
    }
    const processA = processAArg;
    const processB = processBArg ?? processA;

    const [codeA, codeB, paramsA, paramsB, varsA, varsB, dsA, dsB] =
      await Promise.all([
        a.client.processes.getCode(processA),
        b.client.processes.getCode(processB),
        a.client.processes.getParameters(processA),
        b.client.processes.getParameters(processB),
        a.client.processes.getVariableLayout(processA),
        b.client.processes.getVariableLayout(processB),
        a.client.processes.getDataSource(processA),
        b.client.processes.getDataSource(processB),
      ]);

    const tabResults: Record<string, ReturnType<typeof tabCodeDiff>> = {};
    for (const tab of diffTabs) {
      tabResults[tab] = tabCodeDiff(
        mask(codeA[tab] ?? ""),
        mask(codeB[tab] ?? ""),
        contextLines,
      );
    }

    const parameters = diffParams(paramsA, paramsB);
    const variables = diffVars(varsA.variables, varsB.variables);
    const ignoredColumns = diffIgnoredColumns(
      varsA.ignoredColumns,
      varsB.ignoredColumns,
    );
    const dataSource = diffDs(dsA, dsB);

    const identical =
      Object.values(tabResults).every((t) => t.identical) &&
      parameters.identical &&
      variables.identical &&
      ignoredColumns.identical &&
      dataSource.identical;

    return jsonResult({
      processA,
      processB,
      connectionA: a.name,
      connectionB: b.name,
      identical,
      tabs: tabResults,
      parameters,
      variables,
      ignoredColumns,
      dataSource,
    });
  },
});
