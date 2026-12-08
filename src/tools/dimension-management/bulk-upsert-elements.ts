import { z } from "zod";
import { withToolHint } from "../error-format.js";
import { actionResponse } from "../format.js";
import { IDEMPOTENT_DESTRUCTIVE } from "../annotations.js";
import { MutationResultSchema } from "../schemas/items.js";
import { defineTool } from "../define-tool.js";
import { HIERARCHY_NAME_OPTIONAL, resolveHierarchy } from "../hierarchy.js";

const ElementSchema = z.object({
  name: z.string().describe("Element name"),
  type: z
    .enum(["Numeric", "String", "Consolidated"])
    .describe("N=numeric leaf, C=consolidated/parent, S=string"),
  components: z
    .array(
      z.object({
        name: z.string().describe("Child element name"),
        weight: z
          .number()
          .default(1)
          .describe("Consolidation weight (default: 1)"),
      }),
    )
    .optional()
    .describe(
      "Child elements for a Consolidated element. REPLACES the full existing child set. Omit or pass an empty array to leave existing children unchanged. To add one child, list the complete intended set.",
    ),
});

export const registerBulkUpsertElements = defineTool({
  name: "tm1_bulk_upsert_elements",
  description: [
    "Create or update multiple elements in a TM1 hierarchy in bulk (two-pass: leafs first, then consolidations).",
    "Existing elements are updated; new elements are created.",
    "IMPORTANT: List all Numeric/String leaf elements BEFORE Consolidated elements to avoid reference errors.",
    "For a Consolidated element, a non-empty components list REPLACES its full child set (existing children not listed are dropped); omit components to leave children unchanged.",
    "Pass dryRun=true to preview the plan (creates, updates, typeChanges, removals) without writing.",
  ],
  annotations: IDEMPOTENT_DESTRUCTIVE,
  output: MutationResultSchema,
  input: {
    dimensionName: z.string().describe("Dimension name"),
    ...HIERARCHY_NAME_OPTIONAL,
    elements: z
      .array(ElementSchema)
      .min(1)
      .describe("Elements to create or update"),
    dryRun: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "Return the plan (creates, updates, typeChanges, removals) and write nothing.",
      ),
  },
  handler: async (
    { dimensionName, hierarchyName, elements, dryRun },
    tm1Client,
  ) => {
    const hier = resolveHierarchy(dimensionName, hierarchyName);
    if (dryRun) {
      const plan = await tm1Client.elements.planBulkUpsert(
        dimensionName,
        hier,
        elements,
      );
      return actionResponse({
        success: true,
        dryRun: true,
        dimensionName,
        hierarchyName: hier,
        ...plan,
      });
    }
    const { typeChanges } = await withToolHint(
      tm1Client.elements.bulkUpsert(dimensionName, hier, elements),
      "Bulk upsert failed. Common causes: Consolidated element references a child that is not in this batch and does not exist yet (list leafs first), dimension/hierarchy name mismatch (verify with tm1_rest_read Dimensions('D')/Hierarchies?$select=Name), or attempt to change an element's type (delete + recreate instead).",
    );
    const counts = {
      N: elements.filter((e) => e.type === "Numeric").length,
      C: elements.filter((e) => e.type === "Consolidated").length,
      S: elements.filter((e) => e.type === "String").length,
    };
    return actionResponse({
      success: true,
      dimensionName,
      hierarchyName: hier,
      total: elements.length,
      counts,
      // Existing elements whose Type was changed in place. A
      // Numeric->Consolidated/String conversion discards the element's
      // leaf cell values, so surface it instead of letting it happen
      // silently.
      typeChanges,
      ...(typeChanges.length > 0 && {
        warning: `${typeChanges.length} element(s) had their type changed in place; any existing leaf cell values for those elements were discarded.`,
      }),
    });
  },
});
