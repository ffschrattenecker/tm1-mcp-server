import { tm1NameEquals } from "./tm1-name.js";

export type DefaultMemberSource =
  "defined" | "single_root" | "first_root" | "index_1";

export interface DefaultMemberResolution {
  dimension: string;
  hierarchy: string;
  resolved: { name: string; level: number };
  source: DefaultMemberSource;
  confidence: "high" | "medium" | "low";
  alternatives?: {
    roots: Array<{ name: string; level: number }>;
    indexOne?: string;
  };
  warning?: string;
}

export interface InferredDefaultMemberInput {
  dimension: string;
  hierarchy: string;
  resolved: { name: string; level: number };
  stored?: string | null | undefined;
  roots: Array<{ name: string; level: number }>;
  rootCount?: number | undefined;
}

/**
 * Classify a server-resolved DefaultMember that is not confirmed by an
 * explicitly maintained stored default (`defined`).
 *
 * - `single_root` (medium): exactly one parentless root in the hierarchy.
 * - `index_1` (low): flat/cyclic hierarchy with no consolidated roots.
 * - `first_root` (low): multiple roots including stray leaf elements alongside consolidations.
 * - `first_root` (medium): multiple consolidated roots, highest-level selected.
 */
export function inferredDefaultMember({
  dimension,
  hierarchy,
  resolved,
  stored,
  roots,
  rootCount,
}: InferredDefaultMemberInput): DefaultMemberResolution {
  const totalRoots = rootCount ?? roots.length;
  const warnings: string[] = [];

  if (stored && !tm1NameEquals(stored, resolved.name)) {
    warnings.push(
      `Stored defaultMember '${stored}' does not match resolved '${resolved.name}' (stale or missing).`,
    );
  }

  let source: DefaultMemberSource;
  let confidence: "medium" | "low";
  let alternatives: DefaultMemberResolution["alternatives"];

  if (totalRoots === 1) {
    source = "single_root";
    confidence = "medium";
    warnings.push(
      "DefaultMember attribute not maintained — resolved via unique parentless root.",
    );
  } else if (
    totalRoots === 0 ||
    (roots.every((r) => r.level === 0) && resolved.level === 0)
  ) {
    source = "index_1";
    confidence = "low";
    alternatives = {
      roots: roots.map((r) => ({ name: r.name, level: r.level })),
      indexOne: resolved.name,
    };
    warnings.push(
      "No consolidated roots detected (flat or cyclic hierarchy). Falling back to first element by insertion order — verify suitability for view slicers.",
    );
  } else {
    const hasStrayLeaf =
      resolved.level === 0 || roots.some((r) => r.level === 0);
    source = "first_root";
    confidence = hasStrayLeaf ? "low" : "medium";
    alternatives = {
      roots: roots.map((r) => ({ name: r.name, level: r.level })),
    };
    warnings.push(
      hasStrayLeaf
        ? `DefaultMember not maintained — ${totalRoots} parentless roots found (including stray leaf elements); verify suitability for view slicers.`
        : `DefaultMember not maintained — ${totalRoots} parentless roots found; inspect alternatives.roots to disambiguate.`,
    );
  }

  if (totalRoots > roots.length) {
    warnings.push(`Showing ${roots.length} of ${totalRoots} parentless roots.`);
  }

  return {
    dimension,
    hierarchy,
    resolved,
    source,
    confidence,
    ...(alternatives ? { alternatives } : {}),
    warning: warnings.join(" "),
  };
}
