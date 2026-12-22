// tm1_rest_read: guarded generic GET against the TM1 REST API (/api/v1/).
//
// READ_ONLY, so it stays registered
// on readonly connections — which is also why Processes('P')/tm1.Compile, the
// single read-only POST, is routed through here and not tm1_rest_write.
// What may be requested is decided by ./guard.ts; ./shape.ts strips, masks
// and cuts the body to maxChars — never past the configured response limit.
import { z } from "zod";
import { DEFAULT_MAX_RESPONSE_CHARS } from "../../config.js";
import { READ_ONLY } from "../annotations.js";
import { defineTool } from "../define-tool.js";
import { extraSignal } from "../context.js";
import { parsePath, planRead } from "./guard.js";
import {
  describeType,
  loadSchema,
  metadataTypeOf,
  readErrorHint,
} from "./metadata.js";
import { mayCompareEnum, typeEnumLiterals } from "./enum-filter.js";
import type { TM1Error } from "../../types.js";
import { dataBudget, ENVELOPE_CHARS, shapeBody } from "./shape.js";
import { jsonResult } from "../format.js";

const DEFAULT_MAX_CHARS = 30_000;
// Schema bound against the default limit. The effective budget is also capped
// at call time by the configured TM1_MAX_RESPONSE_CHARS (see dataBudget).
const HARD_MAX_CHARS = DEFAULT_MAX_RESPONSE_CHARS - 10_000;

export const RestReadResultSchema = z.object({
  truncated: z.boolean(),
  data: z.unknown().optional(),
  text: z.string().optional(),
  count: z.number().optional(),
  kept: z.number().int().optional(),
  total: z.number().int().optional(),
  truncatedAt: z.string().optional(),
  totalChars: z.number().int().optional(),
});

export const registerRestRead = defineTool({
  name: "tm1_rest_read",
  description: [
    "GET any TM1 REST path (relative to /api/v1/), plus POST Processes('P')/tm1.Compile and the function Cubes('C')/tm1.DimensionsStorageOrder().",
    "Returns data (@odata.* removed, secrets masked) or text for non-JSON bodies; over maxChars the value[] (or largest array) is cut: truncated, kept/total.",
    "Unsure of a name? $metadata/<Type or collection> (e.g. $metadata/Edge) lists its properties, navigation and enum values.",
    "Narrow with $select/$filter/$expand/$top; $count=true adds count.",
    "Paths: Cubes('C')?$expand=Dimensions($select=Name); Dimensions('D')/Hierarchies('H')/Elements?$select=Name,Type&$filter=Type eq tm1.ElementType'Consolidated'&$top=50 (…/Elements/$count); attributes: …/Elements?$select=Name,Attributes (not $expand); …/Edges?$select=ParentName,ComponentName,Weight;",
    "…/Hierarchies('H')/Subsets; Cubes('C')/Views; Chores?$expand=Tasks; Users?$expand=Groups($select=Name); Groups; Threads; Sessions;",
    "MessageLogEntries?$orderby=TimeStamp desc&$top=50 (also TransactionLogEntries, AuditLogEntries); ErrorLogFiles('f')/Content; Configuration; ActiveConfiguration.",
  ],
  annotations: READ_ONLY,
  input: {
    path: z
      .string()
      .min(1)
      .describe(
        "Path relative to /api/v1/ with query options, e.g. Cubes?$select=Name.",
      ),
    maxChars: z
      .number()
      .int()
      .min(1_000)
      .max(HARD_MAX_CHARS)
      .optional()
      .default(DEFAULT_MAX_CHARS)
      .describe(
        `Response character budget (default ${DEFAULT_MAX_CHARS}; capped by the server's response limit).`,
      ),
  },
  handler: async ({ path, maxChars }, tm1Client, extra) => {
    const signal = extraSignal(extra);
    const typeName = metadataTypeOf(path);
    if (typeName !== undefined) {
      return jsonResult(await describeType(tm1Client, typeName, signal));
    }
    const plan = planRead(path);
    const opts = { signal };
    const parsed = parsePath(plan.path);
    if (mayCompareEnum(parsed.query)) {
      // Without a readable schema the filter goes out as it was given.
      const schema = await loadSchema(tm1Client, signal).catch(() => undefined);
      if (schema) plan.path = typeEnumLiterals(schema, parsed);
    }
    let body;
    try {
      body =
        plan.method === "POST"
          ? await tm1Client.rest.send("POST", plan.path, undefined, opts)
          : await tm1Client.rest.get(plan.path, opts);
    } catch (err) {
      const hint = await readErrorHint(tm1Client, err, parsed, signal);
      if (hint !== undefined) (err as TM1Error).hintOverride = hint;
      throw err;
    }
    return jsonResult(
      shapeBody(body, dataBudget(maxChars, ENVELOPE_CHARS), {
        code: plan.maskCode === true,
        secret: plan.maskSecret === true,
      }),
    );
  },
});
