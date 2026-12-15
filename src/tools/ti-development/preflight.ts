// Install-time helpers shared by every tool that writes process code:
// tm1_upsert_process, tm1_import_pro_file, tm1_import_process_from_git and
// tm1_install_pro_bundle.
//
// Opt-in syntax preflight delegates directly to TM1's native tm1.CompileProcess.
import type { TM1Client } from "../../tm1-client.js";
import {
  assertNoReservedVariables,
  type ProcessUpdate,
} from "../../tm1-client/services/process-service.js";
import type { TiTab } from "../../schemas/processes.js";
import type {
  DataSource,
  ProcessParameter,
  ProcessVariable,
} from "../../types.js";
import { TM1Error, TM1ErrorCode } from "../../types.js";
import { lintReport } from "../../lib/complexity/antipatterns.js";
import { withToolHint } from "../error-format.js";

export interface PreflightPayload {
  name: string;
  prolog: string;
  metadata: string;
  data: string;
  epilog: string;
  parameters?: ProcessParameter[];
  variables?: ProcessVariable[];
  dataSource?: DataSource;
}

export interface PreflightFailure {
  stage: "preflight";
  check: "syntax";
  processName: string;
  code: typeof TM1ErrorCode.VALIDATION_ERROR;
  message: string;
  hint: string;
  errors: Array<{
    procedure?: string | undefined;
    lineNumber?: number | undefined;
    message: string;
  }>;
}

/** Undefined when the payload passes TM1's native syntax check. */
export async function runPreflight(
  tm1Client: TM1Client,
  p: PreflightPayload,
): Promise<PreflightFailure | undefined> {
  const check = await tm1Client.processes.check(p);
  if (!check.success) {
    return {
      stage: "preflight",
      check: "syntax",
      processName: p.name,
      code: TM1ErrorCode.VALIDATION_ERROR,
      message: `Preflight syntax check failed: ${check.errors.length} error(s).`,
      hint: "Fix the lines in errors[] (procedure + lineNumber), or pass preflight:false to skip the syntax check.",
      errors: check.errors,
    };
  }
  return undefined;
}

export interface LintChecks {
  findings: Array<{
    tab: string;
    line: number;
    rule: string;
    severity: "error" | "warn" | "info";
    snippet: string;
    hint: string;
  }>;
  unparsedTabs: string[];
}

/**
 * Offline lint of code for tm1_check_process_code. Advisory: never changes
 * `ok`. On a fragment (`partial`), dead-assignment is dropped because the
 * read may sit in a tab that was not passed.
 */
export function lintCode(
  name: string,
  tabs: Partial<Record<TiTab, string | undefined>>,
  partial = false,
): LintChecks {
  const r = lintReport(name, {
    prolog: tabs.prolog ?? "",
    metadata: tabs.metadata ?? "",
    data: tabs.data ?? "",
    epilog: tabs.epilog ?? "",
  });
  return {
    findings: r.findings
      .filter((f) => !(partial && f.rule === "dead-assignment"))
      .map((f) => ({
        tab: f.tab,
        line: f.line,
        rule: f.rule,
        severity: f.severity,
        snippet: f.snippet,
        hint: f.hint,
      })),
    unparsedTabs: r.unparsedTabs,
  };
}

export interface PreflightChecks {
  ok: boolean;
  syntax: {
    ok: boolean;
    errors: Array<{
      procedure?: string | undefined;
      lineNumber?: number | undefined;
      message: string;
    }>;
  };
}

/** Native TM1 syntax check for dryRun previews. */
export async function runChecks(
  tm1Client: TM1Client,
  p: PreflightPayload,
): Promise<PreflightChecks> {
  const check = await tm1Client.processes.check(p);
  return {
    ok: check.success,
    syntax: { ok: check.success, errors: check.errors },
  };
}

function createHint(n: string): string {
  return `Process create failed mid-import. Name '${n}' may already exist (mode=create would have caught — likely race) or contain invalid characters. Verify state with tm1_rest_read Processes('${n}')?$select=Name before retry.`;
}

function updateHint(n: string, exists: boolean, dsType?: string): string {
  const dsNote = dsType
    ? ` (datasource type=${dsType}: verify credentials/path, ASCII file existence, ODBC DSN or dataSourcePassword, view name)`
    : "";
  return `Process update failed after '${n}' was ${exists ? "located" : "created"}${dsNote}. ${
    exists
      ? "The process on the server is unchanged (single atomic PATCH)."
      : `An empty process shell exists on the server. Re-run with mode=update once root cause is fixed, or tm1_rest_write DELETE Processes('${n}') to roll back.`
  }`;
}

/**
 * Create (when new), then apply the full update in a single atomic PATCH.
 * The caller runs the mode gate first. Reserved variable names are rejected
 * before create, so they cannot leave an empty shell behind.
 */
export async function writeInstall(
  processes: TM1Client["processes"],
  processName: string,
  patch: ProcessUpdate,
  opts: {
    exists: boolean;
    withHints?: boolean;
  },
): Promise<{ created: boolean; updated: boolean }> {
  if (patch.variables !== undefined) assertNoReservedVariables(patch.variables);
  const hasPatch = Object.values(patch).some((v) => v !== undefined);
  let created = false;
  if (!opts.exists) {
    const p = processes.create(processName);
    await (opts.withHints ? withToolHint(p, createHint(processName)) : p);
    created = true;
  }
  let updated = false;
  if (hasPatch) {
    const p = processes.update(processName, patch);
    await (opts.withHints
      ? withToolHint(
          p,
          updateHint(processName, opts.exists, patch.dataSource?.type),
        )
      : p);
    updated = true;
  }
  return { created, updated };
}

// The error a create/update mode refuses, or undefined when the install may run.
export function deployModeError(
  mode: "create" | "update" | "upsert",
  exists: boolean,
  processName: string,
): TM1Error | undefined {
  if (mode === "create" && exists)
    return new TM1Error({
      code: TM1ErrorCode.CONFLICT,
      message: `Process '${processName}' already exists; mode=create`,
    });
  if (mode === "update" && !exists)
    return new TM1Error({
      code: TM1ErrorCode.NOT_FOUND,
      message: `Process '${processName}' does not exist; mode=update`,
    });
  return undefined;
}
