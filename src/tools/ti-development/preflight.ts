// Install-time helpers shared by every tool that writes process code:
// tm1_upsert_process, tm1_import_pro_file, tm1_import_process_from_git and
// tm1_install_pro_bundle.
//
// Opt-in syntax preflight delegates directly to TM1's native tm1.CompileProcess.
import type { TM1Client } from "../../tm1-client.js";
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

export interface DeployParts {
  parameters: ProcessParameter[];
  variables: ProcessVariable[];
  variablesUIData?: string[];
  dataSource: DataSource;
  uiData?: string;
  hasSecurityAccess?: boolean;
}

function withHint(p: Promise<void>, hint: string | undefined): Promise<void> {
  return hint === undefined ? p : withToolHint(p, hint);
}

/**
 * Deploy steps after the code is written: parameters, variables, datasource,
 * then deploy meta. The file is the whole truth, so an empty list or a None
 * source is sent too; TM1 applies both (measured on 11.8 and 12.5). With
 * `skipEmptyIfNew`, a process this call creates skips the empty steps.
 * Variables without a column layout keep the server's layout; with one they
 * replace it. A POST does not create UIData and a PATCH without it leaves it
 * alone, so deploy meta is sent only when one of its fields is set.
 */
async function applyDeployParts(
  processes: TM1Client["processes"],
  processName: string,
  parts: DeployParts,
  opts: {
    exists: boolean;
    skipEmptyIfNew?: boolean;
    hints?: ReturnType<typeof installHints> | undefined;
  },
): Promise<void> {
  const all = opts.exists || !opts.skipEmptyIfNew;
  const hints = opts.hints;
  if (all || parts.parameters.length > 0) {
    await withHint(
      processes.updateParameters(processName, parts.parameters),
      hints?.parameters,
    );
  }
  if (
    all ||
    parts.variables.length > 0 ||
    parts.variablesUIData !== undefined
  ) {
    await withHint(
      processes.updateVariables(
        processName,
        parts.variables,
        parts.variablesUIData,
      ),
      hints?.variables,
    );
  }
  if (all || parts.dataSource.type !== "None") {
    await withHint(
      processes.updateDataSource(processName, parts.dataSource),
      hints?.dataSource,
    );
  }
  if (parts.uiData !== undefined || parts.hasSecurityAccess !== undefined) {
    await withHint(
      processes.updateDeployMeta(processName, {
        uiData: parts.uiData,
        hasSecurityAccess: parts.hasSecurityAccess,
      }),
      hints?.deployMeta,
    );
  }
}

// Hint per install step; each names the state a failure leaves behind.
export function installHints(n: string, exists: boolean, dsType: string) {
  return {
    create: `Process create failed mid-import. Name '${n}' may already exist (mode=create would have caught — likely race) or contain invalid characters. Verify state with tm1_rest_read Processes('${n}')?$select=Name before retry.`,
    code: `Code update failed after process '${n}' was ${exists ? "located" : "created"}. PARTIAL APPLY: the process shell exists but tabs are stale/empty. Re-run with mode=update once root cause fixed, or tm1_rest_write DELETE Processes('${n}') to roll back.`,
    parameters: `Parameter update failed for '${n}'. Code applied but parameters missing. tm1_upsert_process with mode=update + parameters=[...] to recover.`,
    variables: `Variable update failed for '${n}'. Code+parameters applied but variables missing. tm1_upsert_process with mode=update + variables=[...] to recover.`,
    dataSource: `Datasource update failed for '${n}' (type=${dsType}). Code+params+vars applied. Verify datasource credentials/path (ASCII file existence, ODBC DSN or dataSourcePassword, view name) and re-run with mode=update, or tm1_upsert_process with mode=update + dataSource={...}.`,
    deployMeta: `HasSecurityAccess/UIData update failed for '${n}'. Code+params+vars+datasource applied. Re-run with mode=update once root cause fixed.`,
  };
}

// Create (when new), write the code, then the deploy parts. The caller runs
// the mode, confirm and backup gates first. No hints: errors pass through.
export async function writeInstall(
  processes: TM1Client["processes"],
  processName: string,
  def: DeployParts & Record<TiTab, string>,
  opts: {
    exists: boolean;
    skipEmptyIfNew?: boolean;
    hints?: ReturnType<typeof installHints>;
    writeCode?: () => Promise<void>;
  },
): Promise<void> {
  if (!opts.exists)
    await withHint(processes.create(processName), opts.hints?.create);
  await withHint(
    opts.writeCode?.() ?? processes.updateCode(processName, def),
    opts.hints?.code,
  );
  await applyDeployParts(processes, processName, def, {
    exists: opts.exists,
    skipEmptyIfNew: opts.skipEmptyIfNew ?? false,
    hints: opts.hints,
  });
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
