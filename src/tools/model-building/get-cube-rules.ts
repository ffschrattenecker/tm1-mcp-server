import { z } from "zod";
import type { CubeRules } from "../../types.js";
import { READ_ONLY } from "../annotations.js";
import { defineTool } from "../define-tool.js";
import { TM1Error, TM1ErrorCode } from "../../types.js";
import { outlineRules, sliceLines, splitLines } from "../../lib/rules-text.js";
import { computeRulesMetrics } from "../../lib/complexity/rules-metrics.js";
import { jsonResult } from "../format.js";

const DEFAULT_LIMIT = 50;

function summarize(c: CubeRules) {
  const m = computeRulesMetrics(c.cubeName, c.rulesText);
  return {
    lineCount: c.rulesText.split(/\r?\n/).length,
    ruleCount: m.ruleCount,
    feederCount: m.feederCount,
    commentLineCount: m.commentLines + m.deadCodeLines,
    referencedCubes: m.coupledCubes,
  };
}

export const registerGetCubeRules = defineTool({
  name: "tm1_get_cube_rules",
  description: [
    "Get rules text for one TM1 cube (when cubeName is given, with optional outline=true or lineRange=[from, to]),",
    "or bulk-load rules / per-cube metrics (summary=true) across all cubes when cubeName is omitted.",
  ],
  keywords: [
    "rule text",
    "single cube",
    "bulk rules",
    "all cubes",
    "outline",
    "lineRange",
    "summary",
  ],
  annotations: READ_ONLY,
  input: {
    cubeName: z
      .string()
      .optional()
      .describe(
        "Cube name (case-sensitive). Omit to list/summarize rules across all cubes.",
      ),
    outline: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "Single cube: return section markers with 1-based line numbers and lineCount instead of the text.",
      ),
    lineRange: z
      .array(z.number().int().positive())
      .length(2)
      .optional()
      .describe("Single cube: [from, to], 1-based inclusive slice of lines."),
    includeControl: z
      .boolean()
      .optional()
      .default(false)
      .describe("Bulk mode: include TM1 control cubes starting with '}'."),
    onlyWithRules: z
      .boolean()
      .optional()
      .default(false)
      .describe("Bulk mode: return only cubes with non-empty rules text."),
    summary: z
      .boolean()
      .optional()
      .default(false)
      .describe("Bulk mode: drop rulesText and return aggregate metrics."),
    limit: z
      .number()
      .int()
      .min(0)
      .max(500)
      .optional()
      .describe(
        "Bulk mode: max cubes returned (default 50, max 500, 0 = all). Summary mode defaults to 0.",
      ),
  },
  handler: async (
    {
      cubeName,
      outline,
      lineRange,
      includeControl,
      onlyWithRules,
      summary,
      limit,
    },
    tm1Client,
  ) => {
    if (cubeName !== undefined) {
      if (outline && lineRange !== undefined) {
        throw new TM1Error({
          code: TM1ErrorCode.VALIDATION_ERROR,
          message: "outline and lineRange are mutually exclusive — pass one.",
        });
      }
      const [from, to] = lineRange ?? [];
      if (from !== undefined && to !== undefined && from > to) {
        throw new TM1Error({
          code: TM1ErrorCode.VALIDATION_ERROR,
          message: `lineRange [${from}, ${to}] is inverted — from must be ≤ to.`,
        });
      }
      const rules = await tm1Client.cubes.getRules(cubeName);
      const text = rules.rulesText ?? "";
      let output: Record<string, unknown> = { ...rules };
      if (outline) {
        const { outline: entries, truncated } = outlineRules(text);
        const { rulesText: _omit, ...rest } = rules;
        output = {
          ...rest,
          lineCount: text === "" ? 0 : splitLines(text).length,
          outline: entries,
          ...(truncated ? { outlineTruncated: true } : {}),
        };
      } else if (from !== undefined && to !== undefined) {
        const slice = sliceLines(text, from, to);
        output = {
          ...rules,
          rulesText: slice.text,
          lineCount: splitLines(text).length,
          lineRange: [slice.from, slice.to],
        };
      }
      return jsonResult(output);
    }

    const cap = limit ?? (summary ? 0 : DEFAULT_LIMIT);
    let sliced: CubeRules[];
    let count: number;
    let countIsExact: boolean;
    let truncated: boolean;
    if (cap > 0 && !onlyWithRules) {
      const { items, total } = await tm1Client.cubes.getAllRules(
        includeControl,
        cap + 1,
      );
      truncated = items.length > cap;
      sliced = truncated ? items.slice(0, cap) : items;
      countIsExact = !truncated || total !== undefined;
      count = total ?? items.length;
    } else {
      let all = await tm1Client.cubes.getAllRules(includeControl);
      if (onlyWithRules) all = all.filter((c) => c.rulesText.trim().length > 0);
      count = all.length;
      countIsExact = true;
      truncated = cap > 0 && all.length > cap;
      if (truncated) {
        all = [...all].sort((a, b) => a.cubeName.localeCompare(b.cubeName));
      }
      sliced = truncated ? all.slice(0, cap) : all;
    }
    const cubes = summary
      ? sliced.map((c) => ({
          cubeName: c.cubeName,
          skipCheck: c.skipCheck,
          ...summarize(c),
        }))
      : sliced;
    return jsonResult({
      count,
      countIsExact,
      returned: cubes.length,
      truncated,
      cubes,
    });
  },
});
