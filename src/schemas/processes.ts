// TI process domain: parameter and variable declarations.
import { z } from "zod";
import { PARAM_TYPE } from "./common.js";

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

// A datasource column set to "Ignore" carries no variable, so it is absent from
// `Variables` — it only shows up in `VariablesUIData`. See
// src/lib/variables-ui-data.ts for the encoding and how it was measured.
export const IgnoredColumnSchema = z.object({
  position: z.number().int(),
  name: z.string().optional(),
});
export type IgnoredColumn = z.infer<typeof IgnoredColumnSchema>;

export const ProcessSchema = z.object({
  name: z.string(),
  parameters: z.array(ProcessParameterSchema),
});
export type Process = z.infer<typeof ProcessSchema>;

export const ProcessCodeSchema = z.object({
  prolog: z.string(),
  metadata: z.string(),
  data: z.string(),
  epilog: z.string(),
});
export type ProcessCode = z.infer<typeof ProcessCodeSchema>;

export const TI_TABS = ["prolog", "metadata", "data", "epilog"] as const;
export type TiTab = (typeof TI_TABS)[number];

// TI datasource. Field set measured against 11.8.02900.8 (29 real ODBC
// sources) — `ProcessDataSource` is declared OpenType in $metadata, so the
// server accepts unknown properties and hands them back only sometimes. Two
// fields that were never real (`oDBCConnection`, and `lockType` on the thread
// shape) lived here for months precisely because this shape existed twice.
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

// Write-side datasource (tool inputs and the tm1-git import): TM1 knows only
// these two ASCII delimiter types, so anything else is rejected here. The read
// schema above stays a plain string — process-service passes unknown server
// values through on purpose.
export const DataSourceInputSchema = DataSourceSchema.extend({
  asciiDelimiterType: z.enum(["Character", "FixedWidth"]).optional(),
});

// tm1_upsert_process input: a variable position must be positive. The read
// and tm1-git paths keep the plain ProcessVariableSchema.
export const ProcessVariableInputSchema = ProcessVariableSchema.extend({
  position: z.number().int().positive(),
});

// Reject duplicate positions on write paths (upsert, check, git import) while
// keeping the positive-position check from ProcessVariableInputSchema.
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
