// Compare two results of the same MDX cell by cell. Shared by
// tm1_compare_sandbox (base against sandbox) and tm1_cell_snapshot (before
// against after).
import type { CellValue, MdxAxis, MdxResult } from "../types.js";
import { SANDBOX_DIMENSION, tm1NameEquals } from "./tm1-name.js";

/** Cell values by coordinate, a JSON array of `Hierarchy:Member`. */
export type CellMap = Map<string, CellValue>;

export interface CellDifference {
  coordinates: string[];
  before: CellValue;
  after: CellValue;
  /** after - before, when either side is a number. */
  change?: number;
}

// Decode every cell's coordinate from its ordinal (axis 0 varies fastest) and
// key it by that coordinate. Keying by coordinate rather than by ordinal keeps
// the comparison right when NON EMPTY gives the two sides different axes.
// The Sandboxes member is left out of the key: TM1 returns the slicer axis,
// which names Base on one side and the sandbox on the other, so keeping it
// would split every cell into two "differences" (measured on 11.8).
export function cellsByCoordinate(result: MdxResult): CellMap {
  const axes: MdxAxis[] = result.axes;
  const radices = axes.map((a) => a.tuples.length);
  const out: CellMap = new Map();
  result.cells.forEach((cell, i) => {
    let ord = i;
    const coordinates = radices.flatMap((n, k) => {
      const idx = ord % n;
      ord = Math.floor(ord / n);
      return axes[k]!.tuples[idx]!.members.flatMap((m) =>
        tm1NameEquals(m.hierarchyName, SANDBOX_DIMENSION)
          ? []
          : [`${m.hierarchyName}:${m.name}`],
      );
    });
    out.set(JSON.stringify(coordinates), cell.value);
  });
  return out;
}

export const isEmptyCell = (v: CellValue): boolean =>
  v === null || v === 0 || v === "";

/**
 * The cells whose value differs. A cell one side lacks counts as empty, and
 * empty equals zero. Numbers no further apart than `tolerance` are equal.
 */
export function diffCells(
  before: CellMap,
  after: CellMap,
  tolerance = 0,
): CellDifference[] {
  const diffs: CellDifference[] = [];
  for (const key of new Set([...after.keys(), ...before.keys()])) {
    const b = before.get(key) ?? null;
    const a = after.get(key) ?? null;
    if (a === b || (isEmptyCell(b) && isEmptyCell(a))) continue;
    const numeric = typeof b === "number" || typeof a === "number";
    const change =
      (typeof a === "number" ? a : 0) - (typeof b === "number" ? b : 0);
    const text =
      (typeof a === "string" && a !== "") ||
      (typeof b === "string" && b !== "");
    if (numeric && !text && Math.abs(change) <= tolerance) continue;
    diffs.push({
      coordinates: JSON.parse(key) as string[],
      before: b,
      after: a,
      ...(numeric ? { change } : {}),
    });
  }
  return diffs;
}
