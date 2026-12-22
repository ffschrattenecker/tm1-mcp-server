import type pino from "pino";
import {
  type StandardSchemaWithJSON,
  type ToolAnnotations,
} from "@modelcontextprotocol/server";
import { z, type ZodRawShape, type ZodTypeAny } from "zod";
import { withSlimJsonSchema } from "../lib/slim-json-schema.js";
import {
  extractTraceContext,
  runWithTraceContext,
  traceLogBindings,
} from "../lib/trace-context.js";
import { extraHttpHeaders, extraMeta } from "./context.js";
import { specFor, type ResolvedSpec } from "./define-tool.js";
import { TM1Error, TM1ErrorCode } from "../types.js";
import { STRUCTURED_PAYLOAD } from "./format.js";
import { resolveParamAliases } from "./param-aliases.js";
import {
  formatTm1ErrorResult,
  normalizeErrorResult,
  type McpToolResult,
} from "./error-format.js";

// Words whose display casing differs from simple capitalization.
const TITLE_CASING: Record<string, string> = {
  mdx: "MDX",
  ti: "TI",
  v12: "v12",
  v11: "v11",
};

// Derive a human-readable title from a snake_case tool name:
// "tm1_get_process" → "Get Process".
export function deriveTitle(toolName: string): string {
  return toolName
    .replace(/^tm1_/, "")
    .split("_")
    .filter((w) => w.length > 0)
    .map((w) => TITLE_CASING[w] ?? w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

// The SDK wraps a raw input shape in a plain z.object, which drops unknown keys
// without an error. Reject unknown keys instead, and name the ones accepted.
export function strictInputSchema(shape: ZodRawShape): ZodTypeAny {
  const accepted = Object.keys(shape);
  const list = accepted.length > 0 ? accepted.join(", ") : "none";
  return z.strictObject(shape, {
    error: (iss) =>
      iss.code === "unrecognized_keys"
        ? `Unknown parameter(s): ${iss.keys.join(", ")}. Accepted: ${list}.`
        : undefined,
  });
}

// Characters the client receives for a successful result: the text blocks, or
// the serialized structuredContent when "structured" mode emptied content[].
function responseChars(result: McpToolResult): number {
  const text = (result.content ?? []).reduce(
    (n, c) => n + (typeof c.text === "string" ? c.text.length : 0),
    0,
  );
  if (text > 0 || result.structuredContent === undefined) return text;
  return JSON.stringify(result.structuredContent).length;
}

interface PagePayload {
  total: number;
  count: number;
  offset: number;
  has_more: boolean;
  next_offset: number | null;
  items: unknown[];
  [k: string]: unknown;
}

function isPagePayload(value: unknown): value is PagePayload {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    Array.isArray(v.items) &&
    typeof v.offset === "number" &&
    typeof v.total === "number"
  );
}

/**
 * Cut an oversized page down to the longest prefix of its items that fits.
 */
export function trimPageToFit(
  result: McpToolResult,
  maxChars: number,
): McpToolResult | undefined {
  const page = result.structuredContent;
  if (!isPagePayload(page)) return undefined;
  const withText = (result.content ?? []).some((c) => c.type === "text");
  const build = (n: number): McpToolResult => {
    const trimmed: PagePayload = {
      ...page,
      count: n,
      has_more: true, // n < items.length: at least one item was dropped
      next_offset: page.offset + n,
      items: page.items.slice(0, n),
    };
    return {
      ...result,
      content: withText
        ? [{ type: "text" as const, text: JSON.stringify(trimmed) }]
        : [],
      structuredContent: trimmed,
    };
  };
  let lo = 0;
  let hi = page.items.length - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (responseChars(build(mid)) <= maxChars) lo = mid;
    else hi = mid - 1;
  }
  return lo > 0 ? build(lo) : undefined;
}

/**
 * Cut an oversized result that is not a page: a rendered table loses its last
 * lines, a JSON payload the tail of its largest top-level array. Either way
 * the result says what is missing, so a cut never reads as the whole answer.
 */
export function cutToFit(
  result: McpToolResult,
  maxChars: number,
  hint: string,
): McpToolResult | undefined {
  const payload = result.structuredContent;
  if (
    payload === null ||
    typeof payload !== "object" ||
    Array.isArray(payload)
  ) {
    return undefined;
  }
  const obj = payload as Record<string, unknown>;
  const withText = (result.content ?? []).some((c) => c.type === "text");

  let total: number;
  let build: (n: number) => McpToolResult;
  if (typeof obj.markdown === "string") {
    const lines = obj.markdown.split("\n");
    total = lines.length;
    build = (n) => {
      const markdown = `> **Cut to fit the response limit**: the first ${n} of ${total} lines are shown. ${hint}\n\n${lines.slice(0, n).join("\n")}`;
      return {
        ...result,
        content: withText ? [{ type: "text" as const, text: markdown }] : [],
        structuredContent: { markdown },
      };
    };
  } else {
    let field: string | undefined;
    let largest = 0;
    for (const [key, value] of Object.entries(obj)) {
      if (!Array.isArray(value)) continue;
      const chars = JSON.stringify(value).length;
      if (chars > largest) {
        field = key;
        largest = chars;
      }
    }
    if (field === undefined) return undefined;
    const key = field;
    const items = obj[key] as unknown[];
    total = items.length;
    build = (n) => {
      const cut = {
        // First, so it is read before the data it qualifies.
        responseCut: { field: key, kept: n, total, hint },
        ...obj,
        ...(obj.truncated === false ? { truncated: true } : {}),
        [key]: items.slice(0, n),
      };
      return {
        ...result,
        content: withText
          ? [{ type: "text" as const, text: JSON.stringify(cut) }]
          : [],
        structuredContent: cut,
      };
    };
  }

  let lo = 0;
  let hi = total - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (responseChars(build(mid)) <= maxChars) lo = mid;
    else hi = mid - 1;
  }
  return lo > 0 ? build(lo) : undefined;
}

// How to narrow a call, derived from the tool's own input keys.
export function narrowingHint(inputKeys: ReadonlySet<string>): string {
  const ways: string[] = [];
  if (inputKeys.has("outline"))
    ways.push("outline=true to see the sections, then lineRange for a slice");
  else if (inputKeys.has("lineRange")) ways.push("lineRange for a slice");
  if (inputKeys.has("countOnly")) ways.push("countOnly=true to size it first");
  if (inputKeys.has("limit"))
    ways.push("a smaller limit, walking on with offset/next_offset");
  else if (inputKeys.has("topN"))
    ways.push("a smaller topN, walking on with offset");
  if (inputKeys.has("maxBytes") || inputKeys.has("headLines"))
    ways.push("a smaller maxBytes or headLines");
  if (inputKeys.has("summary")) ways.push("summary=true");
  if (inputKeys.has("compact")) ways.push("compact=true");
  const tail =
    ways.length > 0
      ? `Use ${ways.join("; or ")}.`
      : "Narrow the request (filters, fewer objects) and retry.";
  return `${tail} Raise TM1_MAX_RESPONSE_CHARS only if the client can take the full payload.`;
}

export type ToolCallback = (...cbArgs: unknown[]) => unknown;

const SLOW_TOOL_MS = 5000;

/**
 * Shared post-processing for any tool result (used by both synchronous tool
 * calls and MCP Tasks completion): normalizes errors, attaches structuredContent,
 * and enforces TM1_MAX_RESPONSE_CHARS.
 */
export function postProcessToolResult(
  toolName: string,
  result: McpToolResult | undefined,
  opts: {
    responseMode: "legacy" | "structured";
    maxResponseChars: number;
    sizeHint: string;
    logger: pino.Logger;
  },
): McpToolResult | undefined {
  if (!result) return result;
  if (result.isError) {
    return normalizeErrorResult(result);
  }
  const withStructured = attachStructuredContent(result, opts.responseMode);
  return guardResponseSize(
    toolName,
    withStructured,
    opts.maxResponseChars,
    opts.sizeHint,
    opts.logger,
  );
}

function attachStructuredContent(
  result: McpToolResult,
  responseMode: "legacy" | "structured",
): McpToolResult {
  const first = result.content?.[0];
  if (!first || first.type !== "text" || typeof first.text !== "string") {
    return result;
  }
  const raw = first.text.trim();
  if (!raw.startsWith("{") && !raw.startsWith("[")) return result;
  if (result.structuredContent !== undefined) {
    return responseMode === "structured" ? { ...result, content: [] } : result;
  }
  const prebuilt = (
    result as { [STRUCTURED_PAYLOAD]?: McpToolResult["structuredContent"] }
  )[STRUCTURED_PAYLOAD];
  if (prebuilt !== undefined) {
    return responseMode === "structured"
      ? { ...result, content: [], structuredContent: prebuilt }
      : { ...result, structuredContent: prebuilt };
  }
  try {
    const parsed = JSON.parse(raw) as McpToolResult["structuredContent"];
    return responseMode === "structured"
      ? { ...result, content: [], structuredContent: parsed }
      : { ...result, structuredContent: parsed };
  } catch {
    return result;
  }
}

function guardResponseSize(
  toolName: string,
  result: McpToolResult,
  maxResponseChars: number,
  hint: string,
  logger: pino.Logger,
): McpToolResult {
  const size = responseChars(result);
  if (size <= maxResponseChars) return result;
  const trimmed =
    trimPageToFit(result, maxResponseChars) ??
    cutToFit(result, maxResponseChars, hint);
  if (trimmed) {
    logger.info(
      { tool: toolName, size, maxResponseChars },
      "result cut to fit the response limit",
    );
    return trimmed;
  }
  logger.warn({ tool: toolName, size, maxResponseChars }, "response too large");
  return formatTm1ErrorResult(
    new TM1Error({
      code: TM1ErrorCode.RESPONSE_TOO_LARGE,
      message: `${toolName} produced ${size} characters, over the ${maxResponseChars}-character response limit. Nothing was returned.`,
      hint,
      details: JSON.stringify({ size, limit: maxResponseChars }),
    }),
  );
}

export interface PreparedToolRegistration {
  name: string;
  title: string;
  description: string;
  annotations: ToolAnnotations;
  sandboxScoped: boolean;
  taskSupport?: "optional" | "required";
  keywords?: readonly string[];
  strictInput: ZodTypeAny;
  slimInputSchema: StandardSchemaWithJSON<unknown, unknown>;
  sizeHint: string;
  wrappedCb: ToolCallback;
}

export async function validateStrictInput(
  strictInput: ZodTypeAny,
  rawArgs: unknown,
): Promise<
  { ok: true; value: Record<string, unknown> } | { ok: false; message: string }
> {
  const args =
    strictInput instanceof z.ZodObject
      ? resolveParamAliases(rawArgs, new Set(Object.keys(strictInput.shape)))
      : rawArgs;
  const validation = await strictInput["~standard"].validate(args);
  if ("issues" in validation && validation.issues) {
    return {
      ok: false,
      message: validation.issues.map((i) => i.message).join("; "),
    };
  }
  return { ok: true, value: validation.value as Record<string, unknown> };
}

/**
 * Prepare a tool registration with strict input validation, slimmed JSON
 * Schema, OTel trace propagation, slow-call logging, response size guard,
 * and uniform error formatting.
 */
export function prepareToolRegistration(
  name: string,
  description: string,
  rawInputShape: ZodRawShape,
  rawCb: ToolCallback,
  opts: {
    logger: pino.Logger;
    mode: "readwrite" | "sandbox" | "readonly";
    responseMode: "legacy" | "structured";
    maxResponseChars: number;
  },
): PreparedToolRegistration | undefined {
  const spec = specFor(name) as ResolvedSpec;
  const annot = spec.annotations;
  if (opts.mode === "readonly" && !annot.readOnlyHint) {
    return undefined;
  }
  if (opts.mode === "sandbox" && !annot.readOnlyHint && !spec.sandboxScoped) {
    return undefined;
  }

  const inputKeys = new Set(Object.keys(rawInputShape));
  const sizeHint = narrowingHint(inputKeys);
  const strictInput = strictInputSchema(rawInputShape);
  const slimInputSchema = withSlimJsonSchema(strictInput);

  const wrappedCb: ToolCallback = async (...cbArgs: unknown[]) => {
    const extra = cbArgs[1];
    const trace = extractTraceContext(
      extraMeta(extra),
      extraHttpHeaders(extra),
    );
    const callLogger = opts.logger.child({
      tool: name,
      ...traceLogBindings(trace),
    });

    return runWithTraceContext(trace, async () => {
      const start = Date.now();
      try {
        const result = (await rawCb(...cbArgs)) as McpToolResult | undefined;
        const durationMs = Date.now() - start;
        if (durationMs >= SLOW_TOOL_MS) {
          callLogger.warn(
            { tool: name, durationMs },
            `slow tool call: ${name} took ${durationMs}ms`,
          );
        }
        return postProcessToolResult(name, result, {
          responseMode: opts.responseMode,
          maxResponseChars: opts.maxResponseChars,
          sizeHint,
          logger: callLogger,
        });
      } catch (err) {
        callLogger.error({ err, tool: name }, "Tool handler threw");
        return formatTm1ErrorResult(err);
      }
    });
  };

  return {
    name,
    title: deriveTitle(name),
    description,
    annotations: annot,
    sandboxScoped: spec.sandboxScoped,
    ...(spec.taskSupport !== undefined
      ? { taskSupport: spec.taskSupport }
      : {}),
    ...(spec.keywords !== undefined ? { keywords: spec.keywords } : {}),
    strictInput,
    slimInputSchema,
    sizeHint,
    wrappedCb,
  };
}
