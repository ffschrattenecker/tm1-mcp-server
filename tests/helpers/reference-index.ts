import {
  buildReferenceIndex,
  type ProcessFetchResult,
  type ReferenceIndex,
} from "../../src/lib/callgraph/referenceIndex.js";

/** Index built from processes alone: no cube rules and no chores. */
export function indexOf(
  processes: Array<
    Pick<ProcessFetchResult, "name" | "prolog"> & Partial<ProcessFetchResult>
  >,
): Promise<ReferenceIndex> {
  return buildReferenceIndex({
    fetchProcesses: async () =>
      processes.map((p) => ({
        metadata: "",
        data: "",
        epilog: "",
        parameters: [],
        ...p,
      })),
    fetchCubesWithRules: async () => [],
    fetchChores: async () => [],
  });
}
