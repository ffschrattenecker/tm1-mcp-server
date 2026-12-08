import { z } from "zod";
import { actionResponse } from "../format.js";
import { DESTRUCTIVE } from "../annotations.js";
import { MutationResultSchema } from "../schemas/items.js";
import { defineTool } from "../define-tool.js";
import { HIERARCHY_NAME_OPTIONAL, resolveHierarchy } from "../hierarchy.js";

export const registerDeleteElements = defineTool({
  name: "tm1_delete_elements",
  description: [
    "Delete many elements from one TM1 dimension hierarchy in a single call ($batch where the server supports it).",
    "Not all-or-nothing: each element reports deleted or its error, and success is true only when every one was deleted. Irreversible.",
    "Data loss: a leaf that exists in no other hierarchy of the dimension takes its cell values in every cube that uses the dimension, and its attribute values, with it.",
  ],
  annotations: DESTRUCTIVE,
  output: MutationResultSchema,
  input: {
    dimensionName: z.string().describe("Name of the dimension"),
    ...HIERARCHY_NAME_OPTIONAL,
    elementNames: z
      .array(z.string())
      .min(1)
      .max(5000)
      .describe("Elements to delete"),
  },
  handler: async (
    { dimensionName, hierarchyName, elementNames },
    tm1Client,
  ) => {
    const hierarchy = resolveHierarchy(dimensionName, hierarchyName);
    const results = await tm1Client.elements.deleteMany(
      dimensionName,
      hierarchy,
      elementNames,
    );
    const failures = results.filter((r) => !r.deleted);
    return actionResponse({
      success: failures.length === 0,
      dimensionName,
      hierarchyName: hierarchy,
      deleted: results.length - failures.length,
      failed: failures.length,
      // Only the failures carry detail; listing every deleted name back would
      // just echo the request.
      failures,
    });
  },
});
