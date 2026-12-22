import { z } from "zod";
import { TM1Error, TM1ErrorCode, type ElementDetails } from "../../types.js";
import { tm1NameEquals, tm1NameKey } from "../../lib/tm1-name.js";
import { READ_ONLY } from "../annotations.js";
import { defineTool } from "../define-tool.js";
import {
  columnsOf,
  FORMAT_SCHEMA,
  jsonResult,
  pageResponse,
  wrappedPageResponse,
} from "../format.js";
import { HIERARCHY_NAME_OPTIONAL, resolveHierarchy } from "../hierarchy.js";
import { PAGINATION_SCHEMA, UNBOUNDED_MAX_ITEMS } from "../pagination.js";

const PARTS = ["parents", "children", "attributes"] as const;

export const registerGetElements = defineTool({
  name: "tm1_get_elements",
  description: [
    "Read elements of a hierarchy with type, level, parents, children and attribute values: the ones in `names`, or all that match `type`, `level` and `parent` (its direct children), in hierarchy order.",
    "Names ignore case and spaces; ones that do not exist come back in notFound. Attributes without a value are left out, `weights` lists only children with a weight other than 1.",
    "Related: tm1_search_elements finds elements by part of a name or an alias; tm1_execute_mdx_set returns all descendants of an element.",
  ],
  annotations: READ_ONLY,
  input: {
    dimensionName: z.string().min(1),
    ...HIERARCHY_NAME_OPTIONAL,
    names: z
      .array(z.string().min(1))
      .min(1)
      .max(200)
      .optional()
      .describe(
        "Exactly these elements, in this order. Not together with type, level, parent or paging.",
      ),
    type: z.enum(["Numeric", "String", "Consolidated"]).optional(),
    level: z.number().int().min(0).optional().describe("0 = leaves."),
    parent: z
      .string()
      .min(1)
      .optional()
      .describe("Only the direct children of this element."),
    include: z
      .array(z.enum(PARTS))
      .optional()
      .default([...PARTS])
      .describe("What to return besides name, type and level. Default: all."),
    attributes: z
      .array(z.string().min(1))
      .min(1)
      .optional()
      .describe("Only these attributes. Default: all."),
    maxChildren: z
      .number()
      .int()
      .min(1)
      .max(1000)
      .optional()
      .default(50)
      .describe(
        "Children listed per element; moreChildren marks a cut list (read it with `parent`).",
      ),
    ...PAGINATION_SCHEMA,
    ...FORMAT_SCHEMA,
  },
  handler: async (args, tm1Client) => {
    const { dimensionName, names, type, level, parent, format } = args;
    const hierarchy = resolveHierarchy(dimensionName, args.hierarchyName);
    if (
      names &&
      (type !== undefined ||
        level !== undefined ||
        parent !== undefined ||
        args.offset > 0)
    ) {
      throw new TM1Error({
        code: TM1ErrorCode.VALIDATION_ERROR,
        message: "names cannot be combined with type, level, parent or offset.",
        hint: "Pass names alone; type and level are part of the answer.",
      });
    }

    let attributes: string[] | undefined;
    if (args.attributes) {
      // A misspelt attribute would otherwise look like one without a value.
      const existing = (
        await tm1Client.elements.listAttributes(dimensionName, hierarchy)
      ).map((a) => a.name);
      const unknown = args.attributes.filter(
        (a) => !existing.some((e) => tm1NameEquals(a, e)),
      );
      if (unknown.length > 0) {
        throw new TM1Error({
          code: TM1ErrorCode.VALIDATION_ERROR,
          message: `Dimension '${dimensionName}' has no attribute ${unknown.map((a) => `'${a}'`).join(", ")}.`,
          hint: `Its attributes: ${existing.join(", ") || "(none)"}.`,
        });
      }
      attributes = existing.filter((e) =>
        args.attributes!.some((a) => tm1NameEquals(a, e)),
      );
    }
    const want = {
      parents: args.include.includes("parents"),
      attributes: args.include.includes("attributes"),
      maxChildren: args.include.includes("children") ? args.maxChildren : 0,
      ...(attributes ? { attributeNames: attributes } : {}),
    };
    const columns = columnsOf<ElementDetails>([
      "name",
      "type",
      "level",
      ...(want.parents ? (["parents"] as const) : []),
      ...(want.maxChildren > 0
        ? [
            {
              header: "children",
              get: (e: ElementDetails) =>
                (e.children ?? [])
                  .map((c) =>
                    e.weights?.[c] === undefined ? c : `${c} (${e.weights[c]})`,
                  )
                  .join(", ") + (e.moreChildren ? ", …" : ""),
            },
          ]
        : []),
      ...(want.attributes ? (["attributes"] as const) : []),
    ]);
    const title = `Elements of ${dimensionName}${tm1NameEquals(hierarchy, dimensionName) ? "" : `:${hierarchy}`}`;

    if (names) {
      const found = new Map(
        (
          await tm1Client.elements.getDetailsByName(
            dimensionName,
            hierarchy,
            names,
            want,
          )
        ).map((e) => [tm1NameKey(e.name), e]),
      );
      const keys = [...new Set(names.map(tm1NameKey))];
      const items = keys.flatMap((k) => found.get(k) ?? []);
      const notFound = names.filter((n) => !found.has(tm1NameKey(n)));
      const page = {
        total: items.length,
        count: items.length,
        offset: 0,
        has_more: false,
        next_offset: null,
        items,
      };
      if (notFound.length === 0) {
        return pageResponse(page, format, { title, columns });
      }
      const hint = "tm1_search_elements also matches aliases.";
      return format === "markdown"
        ? pageResponse(page, format, {
            title: `${title} (not found: ${notFound.join(", ")}; ${hint})`,
            columns,
          })
        : jsonResult({ ...page, notFound, hint });
    }

    const all = args.limit === 0;
    const skip = all ? 0 : args.offset;
    const { total, elements } = await tm1Client.elements.listDetails(
      dimensionName,
      hierarchy,
      {
        ...(type ? { type } : {}),
        ...(level !== undefined ? { level } : {}),
        ...(parent !== undefined ? { parent } : {}),
        top: all ? UNBOUNDED_MAX_ITEMS : args.limit,
        skip,
      },
      want,
    );
    const next = skip + elements.length;
    const page = {
      total,
      count: elements.length,
      offset: skip,
      has_more: next < total,
      next_offset: next < total ? next : null,
      items: elements,
    };
    return wrappedPageResponse(page, page, format, { title, columns });
  },
});
