import { z } from "zod";

export const CellMetadataPropertySchema = z.enum([
  "RuleDerived",
  "Updateable",
  "HasPicklist",
]);
export type CellMetadataProperty = z.infer<typeof CellMetadataPropertySchema>;
