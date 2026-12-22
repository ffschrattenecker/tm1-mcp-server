import { z } from "zod";
import { commentStats, stripCommentBlocks } from "../../lib/strip-comments.js";
import { isControlName } from "../../lib/tm1-name.js";
import { compileUserRegex } from "../../lib/safe-regex.js";
import {
  MASK,
  MASK_SECRETS_DESCRIPTION,
  maskCode,
  maskSecretValues,
  resolveMaskSecrets,
  maskSecretsInput,
} from "../../lib/mask-secrets.js";
import { TI_TABS, type TiTab } from "../../schemas/processes.js";
import { READ_ONLY } from "../annotations.js";
import { defineTool } from "../define-tool.js";
import { jsonResult } from "../format.js";
import { TM1Error, TM1ErrorCode } from "../../types.js";
import { responseLimit } from "../rest/shape.js";
import { sliceLines, splitLines } from "../../lib/rules-text.js";
import { cutCode } from "../../lib/code-cut.js";

const HEAVY_MIN_LINES = 20;
const HEAVY_RATIO = 0.4;
const DEFAULT_LIMIT = 50;

function summarizeProcess(p: {
  name: string;
  hasSecurityAccess: boolean;
  prolog: string;
  metadata: string;
  data: string;
  epilog: string;
}) {
  const prolog = commentStats(p.prolog);
  const metadata = commentStats(p.metadata);
  const data = commentStats(p.data);
  const epilog = commentStats(p.epilog);
  return {
    name: p.name,
    hasSecurityAccess: p.hasSecurityAccess,
    totalLines:
      prolog.totalLines +
      metadata.totalLines +
      data.totalLines +
      epilog.totalLines,
    prologLines: prolog.totalLines,
    metadataLines: metadata.totalLines,
    dataLines: data.totalLines,
    epilogLines: epilog.totalLines,
    commentLines:
      prolog.commentLines +
      metadata.commentLines +
      data.commentLines +
      epilog.commentLines,
  };
}

export const registerGetProcess = defineTool({
  name: "tm1_get_process",
  description: [
    "Read one TI process (when processName is given) as structured JSON matching tm1_upsert_process,",
    "or bulk-load / summarize / prefix-group all TI processes when processName is omitted.",
  ],
  keywords: [
    "read process",
    "process json",
    "process code",
    "single process",
    "bulk processes",
    "all processes",
    "group by prefix",
  ],
  annotations: READ_ONLY,
  input: {
    processName: z
      .string()
      .optional()
      .describe(
        "Name of the TI process. Omit to bulk-load, summarize, or prefix-group all processes.",
      ),
    includeCode: z
      .boolean()
      .optional()
      .default(true)
      .describe("Single process: include the four code tabs (default true)."),
    tabs: z
      .array(z.enum(TI_TABS))
      .min(1)
      .optional()
      .describe("Single process: only these code tabs (default all four)."),
    lineRange: z
      .array(z.number().int().positive())
      .length(2)
      .optional()
      .describe(
        "Single process: [from, to], 1-based inclusive slice of the one tab named in tabs (counted after stripComments).",
      ),
    includeParameters: z
      .boolean()
      .optional()
      .default(true)
      .describe("Single process: include parameters (default true)."),
    includeVariables: z
      .boolean()
      .optional()
      .default(true)
      .describe("Single process: include variables (default true)."),
    includeDataSource: z
      .boolean()
      .optional()
      .default(true)
      .describe(
        "Single process: include the datasource config (default true).",
      ),
    includeSecurityAccess: z
      .boolean()
      .optional()
      .default(true)
      .describe("Single process: include HasSecurityAccess (default true)."),
    maskSecrets: maskSecretsInput(
      `${MASK_SECRETS_DESCRIPTION} Also redacts PWD=/UID= pairs in the datasource's ODBC connection string.`,
    ),
    stripComments: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "Single process: collapse runs of 4+ comment lines in code tabs (default false).",
      ),
    includeControl: z
      .boolean()
      .optional()
      .default(false)
      .describe("Bulk/group mode: include '}'-prefixed control processes."),
    summary: z
      .boolean()
      .optional()
      .default(false)
      .describe("Bulk mode: drop code tabs, return per-process line metrics."),
    limit: z
      .number()
      .int()
      .min(0)
      .max(500)
      .optional()
      .describe(
        "Bulk mode: max processes returned (default 50, max 500, 0 = all). Summary mode defaults to 0.",
      ),
    groupByPrefix: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "Group processes by '_'-delimited name prefix instead of loading code.",
      ),
    prefixSegments: z
      .number()
      .int()
      .min(1)
      .max(5)
      .optional()
      .default(1)
      .describe("groupByPrefix: number of '_'-delimited segments (default 1)."),
    includeNames: z
      .boolean()
      .optional()
      .default(false)
      .describe("groupByPrefix: include processes[] list in each group."),
    minCount: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe("groupByPrefix: minimum processes per group."),
    excludePattern: z
      .string()
      .max(500)
      .optional()
      .describe(
        "groupByPrefix: case-insensitive regex to exclude process names.",
      ),
  },
  handler: async (
    {
      processName,
      includeCode = true,
      tabs: onlyTabs,
      lineRange,
      includeParameters = true,
      includeVariables = true,
      includeDataSource = true,
      includeSecurityAccess = true,
      maskSecrets: maskSecretsRequested = true,
      stripComments = false,
      includeControl = false,
      summary = false,
      limit,
      groupByPrefix = false,
      prefixSegments = 1,
      includeNames = false,
      minCount,
      excludePattern,
    },
    tm1Client,
  ) => {
    const maskSecrets = resolveMaskSecrets(maskSecretsRequested);

    if (processName !== undefined) {
      const [from, to] = lineRange ?? [];
      if (from !== undefined && to !== undefined) {
        if (onlyTabs?.length !== 1 || from > to) {
          throw new TM1Error({
            code: TM1ErrorCode.VALIDATION_ERROR,
            message:
              "lineRange needs exactly one tab in tabs and from ≤ to, e.g. tabs=['prolog'], lineRange=[200, 400].",
          });
        }
      }
      const payload: Record<string, unknown> = { name: processName };
      let hint: string | undefined;

      const [code, parameters, varLayout, dataSourceRaw, deployMeta] =
        await Promise.all([
          includeCode ? tm1Client.processes.getCode(processName) : undefined,
          includeParameters
            ? tm1Client.processes.getParameters(processName)
            : undefined,
          includeVariables
            ? tm1Client.processes.getVariableLayout(processName)
            : undefined,
          includeDataSource
            ? tm1Client.processes.getDataSource(processName)
            : undefined,
          includeSecurityAccess
            ? tm1Client.processes.getDeployMeta(processName)
            : undefined,
        ]);

      if (code !== undefined) {
        const tabs: Record<TiTab, string> = {
          prolog: code.prolog,
          metadata: code.metadata,
          data: code.data,
          epilog: code.epilog,
        };

        if (stripComments) {
          let removedLines = 0;
          let collapsedBlocks = 0;
          for (const tab of TI_TABS) {
            const r = stripCommentBlocks(tabs[tab]);
            tabs[tab] = r.code;
            removedLines += r.removedLines;
            collapsedBlocks += r.collapsedBlocks;
          }
          if (collapsedBlocks > 0) {
            hint =
              `stripComments collapsed ${collapsedBlocks} comment block(s) (${removedLines} lines) into markers. ` +
              `Re-run without stripComments for the full source.`;
          }
        } else {
          let worst:
            | { tab: string; total: number; comment: number; ratio: number }
            | undefined;
          for (const tab of TI_TABS) {
            const s = commentStats(tabs[tab]);
            if (s.totalLines < HEAVY_MIN_LINES) continue;
            const ratio = s.commentLines / s.totalLines;
            if (ratio >= HEAVY_RATIO && (!worst || ratio > worst.ratio)) {
              worst = {
                tab,
                total: s.totalLines,
                comment: s.commentLines,
                ratio,
              };
            }
          }
          if (worst) {
            const pct = Math.round(worst.ratio * 100);
            hint =
              `${worst.tab} tab is ${pct}% comments (${worst.comment}/${worst.total} lines). ` +
              `Set stripComments=true to collapse dead-code blocks and save context.`;
          }
        }

        if (maskSecrets) {
          for (const tab of TI_TABS) tabs[tab] = maskCode(tabs[tab]);
        }
        // Last, so the lines count as the full read returned them; without
        // stripComments they are the source lines tm1_search_code reports.
        if (from !== undefined && to !== undefined) {
          const tab = onlyTabs![0]!;
          payload.lineCount = splitLines(tabs[tab]).length;
          const slice = sliceLines(tabs[tab], from, to);
          tabs[tab] = slice.text;
          payload.lineRange = [slice.from, slice.to];
        }
        for (const tab of onlyTabs ?? TI_TABS) payload[tab] = tabs[tab];
      }

      if (parameters !== undefined) payload.parameters = parameters;
      if (varLayout !== undefined) {
        payload.variables = varLayout.variables;
        if (varLayout.ignoredColumns.length > 0)
          payload.ignoredColumns = varLayout.ignoredColumns;
      }
      if (dataSourceRaw !== undefined) {
        const ds = dataSourceRaw;
        if (maskSecrets) {
          if (ds.password !== undefined && ds.password !== "")
            ds.password = MASK;
          if (ds.dataSourceNameForServer !== undefined) {
            ds.dataSourceNameForServer = maskSecretValues(
              ds.dataSourceNameForServer,
            );
          }
          if (ds.query !== undefined) {
            ds.query = maskSecretValues(ds.query);
          }
        }
        payload.dataSource = ds;
      }
      if (deployMeta !== undefined)
        payload.hasSecurityAccess = deployMeta.hasSecurityAccess;
      if (hint) payload.hint = hint;

      return jsonResult(cutCode(payload, responseLimit()));
    }

    if (groupByPrefix) {
      let processes = await tm1Client.processes.list();
      if (!includeControl)
        processes = processes.filter((p) => !isControlName(p.name));
      if (excludePattern) {
        const re = compileUserRegex(excludePattern, "i", "excludePattern");
        processes = processes.filter((p) => !re.test(p.name));
      }

      const groupMap = new Map<string, string[]>();
      for (const p of processes) {
        const prefix = p.name.split("_").slice(0, prefixSegments).join("_");
        const group = groupMap.get(prefix);
        if (group) group.push(p.name);
        else groupMap.set(prefix, [p.name]);
      }

      let groups = Array.from(groupMap.entries())
        .map(([prefix, names]) => ({
          prefix,
          count: names.length,
          ...(includeNames ? { processes: names.sort() } : {}),
        }))
        .sort((a, b) => b.count - a.count);

      if (minCount !== undefined)
        groups = groups.filter((g) => g.count >= minCount);

      return jsonResult({
        totalProcesses: processes.length,
        groupCount: groups.length,
        prefixSegments,
        groups,
      });
    }

    const cap = limit ?? (summary ? 0 : DEFAULT_LIMIT);
    const fetched =
      cap > 0
        ? await tm1Client.processes.getAllCode(includeControl, cap + 1)
        : {
            items: await tm1Client.processes.getAllCode(includeControl),
            total: undefined,
          };
    const truncated = cap > 0 && fetched.items.length > cap;
    const kept = truncated ? fetched.items.slice(0, cap) : fetched.items;
    const countIsExact = !truncated || fetched.total !== undefined;
    const count = fetched.total ?? fetched.items.length;
    const processes = summary
      ? kept.map(summarizeProcess)
      : maskSecrets
        ? kept.map((p) => ({
            ...p,
            prolog: maskCode(p.prolog),
            metadata: maskCode(p.metadata),
            data: maskCode(p.data),
            epilog: maskCode(p.epilog),
          }))
        : kept;
    return jsonResult({
      count,
      countIsExact,
      returned: processes.length,
      truncated,
      processes,
    });
  },
});
