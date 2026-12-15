import { z } from "zod";

const PARAM_TYPE = z.enum(["String", "Numeric"]);

export const ProcessParameterSchema = z.object({
  name: z.string(),
  type: PARAM_TYPE,
  defaultValue: z.union([z.string(), z.number()]),
  prompt: z.string().optional(),
});
export type ProcessParameter = z.infer<typeof ProcessParameterSchema>;

export const ProcessVariableSchema = z.object({
  name: z.string(),
  type: PARAM_TYPE,
  position: z.number().int(),
  startByte: z.number().int().optional(),
  endByte: z.number().int().optional(),
});
export type ProcessVariable = z.infer<typeof ProcessVariableSchema>;

export const TI_TABS = ["prolog", "metadata", "data", "epilog"] as const;
export type TiTab = (typeof TI_TABS)[number];

export const DataSourceSchema = z.object({
  type: z.enum([
    "None",
    "TM1CubeView",
    "TM1DimensionSubset",
    "ASCII",
    "ODBC",
    "TM1Process",
  ]),
  dataSourceNameForServer: z.string().optional(),
  dataSourceNameForClient: z.string().optional(),
  asciiDelimiterType: z.string().optional(),
  asciiDelimiterChar: z.string().optional(),
  asciiQuoteCharacter: z.string().optional(),
  asciiHeaderRecords: z.number().int().optional(),
  asciiDecimalSeparator: z.string().optional(),
  asciiThousandSeparator: z.string().optional(),
  usesUnicode: z.boolean().optional(),
  userName: z.string().optional(),
  password: z.string().optional(),
  query: z.string().optional(),
  view: z.string().optional(),
  subset: z.string().optional(),
});
export type DataSource = z.infer<typeof DataSourceSchema>;

export const DataSourceInputSchema = DataSourceSchema.extend({
  asciiDelimiterType: z.enum(["Character", "FixedWidth"]).optional(),
});

export const ProcessVariableInputSchema = ProcessVariableSchema.extend({
  position: z.number().int().positive(),
});

export const ProcessVariablesInputSchema = z
  .array(ProcessVariableInputSchema)
  .superRefine((vars, ctx) => {
    const seen = new Set<number>();
    for (let i = 0; i < vars.length; i++) {
      const pos = vars[i]!.position;
      if (seen.has(pos)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Duplicate variable position ${pos} (at index ${i}): each variable must have a unique positive position.`,
          path: [i, "position"],
        });
      }
      seen.add(pos);
    }
  });
