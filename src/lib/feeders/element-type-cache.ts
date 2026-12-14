/**
 * Consolidated-element cache for feeder audit heuristics.
 *
 * Looks up `(dim, hierarchy, element) → boolean` via
 * `HierarchyService.getConsolidatedNames` (`Elements?$select=Name&$filter=Type eq 3`).
 * One REST call per `(dim, hier)` pair; concurrent lookups share the single
 * in-flight promise, and failures are cached as `null` → `false`.
 */
import { tm1NameKey } from "../tm1-name.js";

interface HierarchyLike {
  getConsolidatedNames(
    dimensionName: string,
    hierarchyName: string,
  ): Promise<string[]>;
}

export class ElementTypeCache {
  private readonly hierarchy: HierarchyLike;
  private readonly cache = new Map<string, Promise<Set<string> | null>>();

  constructor(hierarchy: HierarchyLike) {
    this.hierarchy = hierarchy;
  }

  async isConsolidated(
    dim: string,
    hier: string,
    elem: string,
  ): Promise<boolean> {
    const slotKey = `${tm1NameKey(dim)}|${tm1NameKey(hier)}`;
    let pending = this.cache.get(slotKey);
    if (!pending) {
      pending = this.hierarchy
        .getConsolidatedNames(dim, hier)
        .then((names) => new Set(names.map(tm1NameKey)))
        .catch(() => null);
      this.cache.set(slotKey, pending);
    }
    const set = await pending;
    return set ? set.has(tm1NameKey(elem)) : false;
  }
}
