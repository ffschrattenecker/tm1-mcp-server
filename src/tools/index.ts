import type { McpServer } from "@modelcontextprotocol/server";
import type { ClientSource, ToolRegistrar } from "./define-tool.js";
import type { ToolsetName } from "./toolsets.js";

// Metadata tools (3)
import { registerGetElements } from "./metadata/get-elements.js";
import { registerResolveDefaultMembers } from "./metadata/resolve-default-members.js";
import { registerSearchElements } from "./metadata/search-elements.js";

// Cell data tools (9)
import { registerCellSnapshot } from "./celldata/cell-snapshot.js";
import { registerExecuteMdx } from "./celldata/execute-mdx.js";
import { registerExecuteMdxSet } from "./celldata/execute-mdx-set.js";
import { registerGetView } from "./celldata/get-view.js";
import { registerSampleCells } from "./celldata/sample-cells.js";
import { registerWriteCells } from "./celldata/write-cells.js";
import { registerTraceFeeders } from "./celldata/trace-feeders.js";
import { registerTraceCellCalculation } from "./celldata/trace-cell-calculation.js";
import { registerCheckWritableCoords } from "./celldata/check-writable-coords.js";

// TI development tools (8)
import { registerExecuteProcess } from "./ti-development/execute-process.js";
import { registerGetProcess } from "./ti-development/get-process.js";
import { registerCheckProcessCode } from "./ti-development/check-process-code.js";
import { registerSearchCode } from "./ti-development/search-code.js";
import { registerDiffProcesses } from "./ti-development/diff-processes.js";
import { registerUpsertProcess } from "./ti-development/upsert-process.js";
import { registerExportProcess } from "./ti-development/export-process.js";
import { registerImportProcess } from "./ti-development/import-process.js";

// Dimension management tools (3)
import { registerDeleteElements } from "./dimension-management/delete-elements.js";
import { registerBulkUpsertElements } from "./dimension-management/bulk-upsert-elements.js";
import { registerUpdateElementAttributeValue } from "./dimension-management/update-element-attribute-value.js";

// Model building tools (6)
import { registerGetCubeRules } from "./model-building/get-cube-rules.js";
import { registerSetCubeRules } from "./model-building/set-cube-rules.js";
import { registerReorderCubeDimensions } from "./model-building/reorder-cube-dimensions.js";
import { registerClearCube } from "./model-building/clear-cube.js";
import { registerCheckCubeRule } from "./model-building/check-cube-rule.js";
import { registerSearchRules } from "./model-building/search-rules.js";

// Scheduling tools (2)
import { registerExecuteChore } from "./scheduling/execute-chore.js";
import { registerUpdateChore } from "./scheduling/update-chore.js";

// Operations tools (9)
import { registerListConnections } from "./operations/list-connections.js";
import { registerGetServerState } from "./operations/get-server-state.js";
import { registerGetActivity } from "./operations/get-activity.js";
import { registerInspectSecurity } from "./operations/inspect-security.js";
import { registerErrorLogs } from "./operations/error-logs.js";
import { registerGetCubeStats } from "./operations/get-cube-stats.js";
import { registerQueryLogs } from "./operations/query-logs.js";
import { registerSaveData } from "./operations/save-data.js";
import { registerRunStatus } from "./operations/run-status.js";

// File operations tools (2)
import { registerFilesRead } from "./fileops/files-read.js";
import { registerFilesWrite } from "./fileops/files-write.js";

// Generic REST tools (2)
import { registerRestRead } from "./rest/rest-read.js";
import { registerRestWrite } from "./rest/rest-write.js";

// Analysis tools (10)
import { registerAnalyzeCallgraph } from "./analysis/analyze-callgraph.js";
import { registerAnalyzeObjectUsage } from "./analysis/analyze-object-usage.js";
import { registerTraceDataFlow } from "./analysis/trace-data-flow.js";
import { registerDiffCubeRules } from "./analysis/diff-cube-rules.js";
import { registerDiffHierarchy } from "./analysis/diff-hierarchy.js";
import { registerCompareEnvironments } from "./analysis/compare-environments.js";
import { registerCheckV12Readiness } from "./analysis/check-v12-readiness.js";
import { registerAuditNaming } from "./analysis/audit-naming.js";
import { registerAuditComplexity } from "./analysis/audit-complexity.js";
import { registerAuditFeeders } from "./analysis/audit-feeders.js";

// Sandbox tools (4)
import { registerListSandboxes } from "./sandboxes/list-sandboxes.js";
import { registerManageSandbox } from "./sandboxes/manage-sandbox.js";
import { registerCompareSandbox } from "./sandboxes/compare-sandbox.js";
import { registerPublishSandbox } from "./sandboxes/publish-sandbox.js";

const TOOLSET_GROUPS: ReadonlyArray<{
  toolset: ToolsetName;
  registrars: readonly ToolRegistrar[];
}> = [
  {
    toolset: "metadata",
    registrars: [
      registerGetElements,
      registerSearchElements,
      registerResolveDefaultMembers,
    ],
  },
  {
    toolset: "celldata",
    registrars: [
      registerExecuteMdx,
      registerExecuteMdxSet,
      registerGetView,
      registerSampleCells,
      registerCellSnapshot,
      registerWriteCells,
      registerTraceFeeders,
      registerTraceCellCalculation,
      registerCheckWritableCoords,
    ],
  },
  {
    toolset: "ti-development",
    registrars: [
      registerExecuteProcess,
      registerGetProcess,
      registerCheckProcessCode,
      registerSearchCode,
      registerDiffProcesses,
      registerUpsertProcess,
      registerExportProcess,
      registerImportProcess,
    ],
  },
  {
    toolset: "dimension-management",
    registrars: [
      registerBulkUpsertElements,
      registerDeleteElements,
      registerUpdateElementAttributeValue,
    ],
  },
  {
    toolset: "model-building",
    registrars: [
      registerGetCubeRules,
      registerSetCubeRules,
      registerClearCube,
      registerCheckCubeRule,
      registerSearchRules,
      registerReorderCubeDimensions,
    ],
  },
  {
    toolset: "scheduling",
    registrars: [registerExecuteChore, registerUpdateChore],
  },
  {
    toolset: "operations",
    registrars: [
      registerListConnections,
      registerGetServerState,
      registerGetActivity,
      registerInspectSecurity,
      registerErrorLogs,
      registerGetCubeStats,
      registerQueryLogs,
      registerRunStatus,
      registerSaveData,
    ],
  },
  {
    toolset: "fileops",
    registrars: [registerFilesRead, registerFilesWrite],
  },
  {
    toolset: "rest",
    registrars: [registerRestRead, registerRestWrite],
  },
  {
    toolset: "analysis",
    registrars: [
      registerAnalyzeCallgraph,
      registerAnalyzeObjectUsage,
      registerTraceDataFlow,
      registerDiffCubeRules,
      registerDiffHierarchy,
      registerCompareEnvironments,
      registerCheckV12Readiness,
      registerAuditNaming,
      registerAuditComplexity,
      registerAuditFeeders,
    ],
  },
  {
    toolset: "sandboxes",
    registrars: [
      registerListSandboxes,
      registerManageSandbox,
      registerCompareSandbox,
      registerPublishSandbox,
    ],
  },
];

export function registerAllTools(
  server: McpServer,
  source: ClientSource,
  toolsets?: ReadonlySet<ToolsetName>,
  onToolset?: (toolset: ToolsetName) => void,
): void {
  for (const group of TOOLSET_GROUPS) {
    if (toolsets && !toolsets.has(group.toolset)) {
      if (group.toolset === "operations") {
        onToolset?.("operations");
        registerListConnections(server, source);
      }
      continue;
    }
    onToolset?.(group.toolset);
    for (const register of group.registrars) register(server, source);
  }
}
