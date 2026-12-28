import { randomUUID } from "node:crypto";
import { z } from "zod";
import { TM1Error, TM1ErrorCode, type MdxResult } from "../../types.js";
import type { TM1Client } from "../../tm1-client.js";
import {
  cellsByCoordinate,
  diffCells,
  isEmptyCell,
  type CellMap,
} from "../../lib/cell-diff.js";
import { cleanSandboxName } from "../../lib/sandbox-policy.js";
import { READ_ONLY } from "../annotations.js";
import { extraSignal } from "../context.js";
import { defineTool, REQUEST_TIMEOUT_DESCRIPTION } from "../define-tool.js";
import { withToolHint } from "../error-format.js";
import {
  FORMAT_SCHEMA,
  jsonResult,
  payloadResponse,
  renderTable,
} from "../format.js";
import { withMdxHint } from "./mdx-error-hint.js";

interface Snapshot {
  mdx: string;
  sandbox: string | undefined;
  takenAt: string;
  maxCells: number;
  cells: CellMap;
}

// Kept in memory, per connection. The oldest go first once a connection holds
// more than this many cells.
const MAX_CELLS_KEPT = 300_000;
const SNAPSHOTS = new WeakMap<TM1Client, Map<string, Snapshot>>();

function keep(client: TM1Client, snapshot: Snapshot): string {
  let kept = SNAPSHOTS.get(client);
  if (!kept) SNAPSHOTS.set(client, (kept = new Map<string, Snapshot>()));
  const id = randomUUID().slice(0, 8);
  kept.set(id, snapshot);
  let total = [...kept.values()].reduce((n, s) => n + s.cells.size, 0);
  for (const [oldest, s] of kept) {
    if (total <= MAX_CELLS_KEPT || oldest === id) break;
    kept.delete(oldest);
    total -= s.cells.size;
  }
  return id;
}

function invalid(message: string, hint: string): TM1Error {
  return new TM1Error({ code: TM1ErrorCode.VALIDATION_ERROR, message, hint });
}

export const registerCellSnapshot = defineTool({
  name: "tm1_cell_snapshot",
  description: [
    "Find out what a process, rule change or write did to the data: op='save' runs an MDX and keeps its cells, op='compare' runs the same MDX again and lists the cells that changed (before, after, change), largest change first.",
    "Save before the change, compare after it; a snapshot can be compared any number of times. Cells are matched by coordinate, so NON EMPTY queries compare correctly.",
    "Snapshots live in this server's memory: they are gone after a restart and are no backup.",
    "For a sandbox against base data use tm1_compare_sandbox.",
  ],
  annotations: READ_ONLY,
  input: {
    op: z.enum(["save", "compare"]).describe("'save' first, then 'compare'."),
    mdx: z
      .string()
      .min(1)
      .optional()
      .describe(
        "op='save': MDX selecting every cell the change may touch; NON EMPTY keeps it small.",
      ),
    sandbox: z
      .string()
      .optional()
      .describe("op='save': read this sandbox instead of base data."),
    maxCells: z
      .number()
      .int()
      .min(1)
      .max(100_000)
      .optional()
      .describe(
        "op='save': largest slice accepted, also for the later compare (default 20000).",
      ),
    snapshotId: z
      .string()
      .min(1)
      .optional()
      .describe("op='compare': the id op='save' returned."),
    tolerance: z
      .number()
      .min(0)
      .optional()
      .describe(
        "op='compare': ignore numeric changes up to this size (default 0).",
      ),
    maxDifferences: z
      .number()
      .int()
      .min(1)
      .max(5000)
      .optional()
      .describe("op='compare': differences returned at most (default 200)."),
    timeoutMs: z
      .number()
      .int()
      .min(1000)
      .max(3600000)
      .optional()
      .describe(REQUEST_TIMEOUT_DESCRIPTION),
    ...FORMAT_SCHEMA,
  },
  handler: async (args, tm1Client, extra) => {
    const signal = extraSignal(extra);
    const read = async (
      s: Pick<Snapshot, "mdx" | "sandbox" | "maxCells">,
    ): Promise<MdxResult> => {
      const result = await withToolHint(
        withMdxHint(
          tm1Client.cells.executeMdx(
            s.mdx,
            s.maxCells,
            0,
            {
              signal,
              ...(args.timeoutMs ? { timeoutMs: args.timeoutMs } : {}),
            },
            s.sandbox,
          ),
          tm1Client,
          s.mdx,
          signal,
        ),
        "The MDX failed. Try it with tm1_execute_mdx first.",
      );
      if (result.totalCellCount > s.maxCells) {
        throw invalid(
          `The MDX selects ${result.totalCellCount} cells; maxCells is ${s.maxCells}. Nothing was ${args.op === "save" ? "saved" : "compared"}.`,
          args.op === "save"
            ? "Narrow the MDX (NON EMPTY helps), or raise maxCells."
            : "The slice has grown past the maxCells it was saved with. Save with a higher maxCells before the next change.",
        );
      }
      return result;
    };

    if (args.op === "save") {
      if (args.mdx === undefined) {
        throw invalid(
          "op='save' needs mdx.",
          "Pass the MDX of the cells to watch.",
        );
      }
      const query = {
        mdx: args.mdx,
        sandbox: cleanSandboxName(args.sandbox),
        maxCells: args.maxCells ?? 20_000,
      };
      const takenAt = new Date().toISOString();
      const cells = cellsByCoordinate(await read(query));
      const snapshotId = keep(tm1Client, { ...query, takenAt, cells });
      return jsonResult({
        snapshotId,
        takenAt,
        cells: cells.size,
        nonEmpty: [...cells.values()].filter((v) => !isEmptyCell(v)).length,
      });
    }

    if (args.snapshotId === undefined) {
      throw invalid(
        "op='compare' needs snapshotId.",
        "Pass the snapshotId that op='save' returned.",
      );
    }
    if (args.mdx !== undefined || args.sandbox !== undefined) {
      throw invalid(
        "op='compare' reruns the saved query; mdx and sandbox belong to op='save'.",
        "Drop them, or save a new snapshot.",
      );
    }
    const snapshot = SNAPSHOTS.get(tm1Client)?.get(args.snapshotId);
    if (!snapshot) {
      throw new TM1Error({
        code: TM1ErrorCode.NOT_FOUND,
        message: `No snapshot '${args.snapshotId}' on this connection.`,
        hint: "Snapshots are lost when the server restarts, and the oldest are dropped when many cells are kept. The state before the change cannot be recovered from here; a new snapshot shows the present data.",
      });
    }
    const after = cellsByCoordinate(await read(snapshot));
    const diffs = diffCells(snapshot.cells, after, args.tolerance).sort(
      (a, b) => Math.abs(b.change ?? 0) - Math.abs(a.change ?? 0),
    );
    const shown = diffs.slice(0, args.maxDifferences ?? 200);
    const filled = diffs.filter((d) => isEmptyCell(d.before)).length;
    const emptied = diffs.filter((d) => isEmptyCell(d.after)).length;
    return payloadResponse(
      {
        snapshotId: args.snapshotId,
        takenAt: snapshot.takenAt,
        cellsBefore: snapshot.cells.size,
        cellsAfter: after.size,
        differences: diffs.length,
        filled,
        emptied,
        changed: diffs.length - filled - emptied,
        truncated: diffs.length > shown.length,
        cells: shown,
      },
      args.format,
      (p) =>
        `## Changes since ${p.takenAt}\n\n${p.differences} cells differ (${p.filled} filled, ${p.emptied} emptied, ${p.changed} changed)${p.truncated ? `, ${p.cells.length} shown` : ""}\n\n${renderTable(
          p.cells,
          [
            { header: "coordinates", get: (c) => c.coordinates.join(", ") },
            { header: "before", get: (c) => c.before },
            { header: "after", get: (c) => c.after },
            { header: "change", get: (c) => c.change },
          ],
        )}`,
    );
  },
});
