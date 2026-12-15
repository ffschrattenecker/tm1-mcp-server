// MDX identifier helpers.
//
// A bracketed MDX identifier (`[Dimension].[Element]`) is terminated by the
// first unescaped `]`. A name that itself contains `]` (e.g. `Q4]Adj`) must
// therefore double it (`]` → `]]`), otherwise the identifier is closed early
// and the query silently addresses the wrong member (MDX injection /
// mis-addressed cell). Every name that goes into a bracketed identifier —
// dimension, hierarchy, element, cube — must be escaped exactly once.

import { TM1Error, TM1ErrorCode } from "../types.js";
import { tm1NameEquals } from "./tm1-name.js";

/** Escape `]` → `]]` in an MDX bracketed-identifier name component. */
export function escapeMdxName(s: string): string {
  return s.replace(/]/g, "]]");
}

/**
 * Split a bracketed MDX reference into its parts, `]]` unescaped back to `]`.
 *
 * Returns null for anything that is not a well-formed bracketed reference.
 */
export function mdxParts(ref: string): string[] | null {
  if (ref.length === 0) return null;
  const parts: string[] = [];
  let i = 0;
  while (i < ref.length) {
    if (ref[i] !== "[") return null;
    i++;
    let name = "";
    for (;;) {
      if (i >= ref.length) return null;
      if (ref[i] === "]") {
        if (ref[i + 1] === "]") {
          name += "]";
          i += 2;
          continue;
        }
        i++;
        break;
      }
      name += ref[i]!;
      i++;
    }
    parts.push(name);
    if (i === ref.length) return parts;
    if (ref[i] !== ".") return null;
    i++;
  }
  return null;
}

/**
 * Build a canonically escaped MDX member reference from either a bare element
 * name or a bracketed `[Elem]` / `[Dim].[Elem]` / `[Dim].[Hier].[Elem]` ref.
 *
 * Never passes raw `[`-prefixed strings through verbatim: parses with
 * `mdxParts`, optionally validates dimension equality, and re-escapes every
 * component via `escapeMdxName`.
 */
export function qualifyMdxMember(
  dim: string,
  element: string,
  opts?: { requireHierarchy?: boolean; strictDimension?: boolean },
): string {
  const requireHierarchy = opts?.requireHierarchy ?? false;
  const strictDimension = opts?.strictDimension ?? true;
  const d = escapeMdxName(dim);

  if (element.startsWith("[")) {
    const parts = mdxParts(element);
    if (!parts || parts.length === 0 || parts.length > 3) {
      throw new TM1Error({
        code: TM1ErrorCode.VALIDATION_ERROR,
        message: `Malformed MDX member reference for dimension '${dim}': ${element}`,
      });
    }
    if (
      parts.length >= 2 &&
      strictDimension &&
      !tm1NameEquals(parts[0]!, dim)
    ) {
      throw new TM1Error({
        code: TM1ErrorCode.VALIDATION_ERROR,
        message: `MDX member dimension '${parts[0]}' does not match cube dimension '${dim}'.`,
      });
    }
    if (parts.length === 3) {
      return `[${escapeMdxName(parts[0]!)}].[${escapeMdxName(parts[1]!)}].[${escapeMdxName(parts[2]!)}]`;
    }
    if (parts.length === 2) {
      const p0 = escapeMdxName(parts[0]!);
      const p1 = escapeMdxName(parts[1]!);
      return requireHierarchy ? `[${p0}].[${p0}].[${p1}]` : `[${p0}].[${p1}]`;
    }
    const e = escapeMdxName(parts[0]!);
    return requireHierarchy ? `[${d}].[${d}].[${e}]` : `[${d}].[${e}]`;
  }

  const e = escapeMdxName(element);
  return requireHierarchy ? `[${d}].[${d}].[${e}]` : `[${d}].[${e}]`;
}
