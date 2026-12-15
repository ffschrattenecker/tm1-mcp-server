import { mdxParts } from "../../lib/mdx.js";
import { TM1Error, TM1ErrorCode } from "../../types.js";

/**
 * Where an element reference points, in the four shapes cell-service's
 * `qualifyWriteMember` accepts: a bare name, `[Element]`,
 * `[Dimension].[Element]` (default hierarchy) and the fully qualified
 * `[Dimension].[Hierarchy].[Element]`.
 *
 * Both sides must read a reference the same way. Where this function and the
 * writer disagree, the guard probes one coordinate and the write hits another.
 */
export function memberRef(
  dimension: string,
  element: string,
): { dimension: string; hierarchy: string; element: string } {
  if (element.startsWith("[")) {
    const parts = mdxParts(element);
    if (!parts || parts.length === 0 || parts.length > 3) {
      throw new TM1Error({
        code: TM1ErrorCode.VALIDATION_ERROR,
        message: `Malformed MDX member reference for dimension '${dimension}': ${element}`,
      });
    }
    if (parts.length === 3) {
      return { dimension: parts[0]!, hierarchy: parts[1]!, element: parts[2]! };
    }
    if (parts.length === 2) {
      return { dimension: parts[0]!, hierarchy: parts[0]!, element: parts[1]! };
    }
    return {
      dimension,
      hierarchy: dimension,
      element: parts[0]!,
    };
  }
  return {
    dimension,
    hierarchy: dimension,
    element,
  };
}

// `elements` param text shared by the cube-cell tools that address one cell.
export const COORD_ELEMENTS_DESCRIPTION =
  "Element names for each dimension of the cube, in cube dimension order. Sandboxes may be left out (bound to Base). Prefix with a hierarchy to leave the default one: 'AltHier:Elem' (the first colon splits).";
