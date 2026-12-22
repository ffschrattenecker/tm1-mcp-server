import { z } from "zod";
import { invalidateCallgraphCache } from "../../lib/callgraph/tm1-adapter.js";
import {
  DataSourceInputSchema,
  ProcessParameterSchema,
  ProcessVariablesInputSchema,
  TI_TABS,
} from "../../schemas/processes.js";
import { IDEMPOTENT_DESTRUCTIVE } from "../annotations.js";
import { defineTool } from "../define-tool.js";
import { CUT_MARK } from "../../lib/code-cut.js";
import {
  deployModeError,
  runChecks,
  runPreflight,
  writeInstall,
  type PreflightPayload,
} from "./preflight.js";
import type { ProcessUpdate } from "../../tm1-client/services/process-service.js";
import { diffDs, diffParams, diffVars } from "./diff-processes.js";
import { normalizeText, tabCodeDiff } from "../../lib/line-diff.js";
import {
  TM1Error,
  TM1ErrorCode,
  type DataSource,
  type ProcessCode,
} from "../../types.js";
import { maskCode } from "../../lib/mask-secrets.js";
import { jsonError, jsonResult } from "../format.js";

export const registerUpsertProcess = defineTool({
  name: "tm1_upsert_process",
  description: [
    "Create or update a TI process from structured JSON (code tabs, parameters, variables, datasource; pairs with tm1_get_process).",
    "Applies all supplied fields in a single atomic PATCH (for a new process, creates the shell first then PATCHes it).",
  ],
  keywords: [
    "create process",
    "update process",
    "edit process",
    "save process",
  ],
  annotations: IDEMPOTENT_DESTRUCTIVE,
  input: {
    processName: z.string(),
    prolog: z.string().optional(),
    metadata: z.string().optional(),
    data: z.string().optional(),
    epilog: z.string().optional(),
    parameters: z.array(ProcessParameterSchema).optional(),
    variables: ProcessVariablesInputSchema.optional().describe(
      "Replaces the complete variable list; [] removes every variable.",
    ),
    variablesUIData: z
      .array(z.string())
      .optional()
      .describe(
        "Raw per-column layout (VariablesUIData), one entry per source column including ignored ones, sent verbatim. Take it from tm1_rest_read Processes('P')?$select=VariablesUIData or an export; do not construct entries. Omitted: the server keeps its current layout.",
      ),
    // Strict, so a misspelled datasource field is rejected instead of silently dropped.
    dataSource: DataSourceInputSchema.strict().optional(),
    hasSecurityAccess: z
      .boolean()
      .optional()
      .describe(
        "When set, applies the process's HasSecurityAccess flag in the atomic PATCH.",
      ),
    mode: z.enum(["create", "update", "upsert"]).optional().default("upsert"),
    copyFrom: z
      .string()
      .optional()
      .describe(
        "Optional source process name to clone into processName as-is (never overwrites an existing target). Cannot be combined with dryRun or any code, parameter, variable, datasource or security field.",
      ),
    preflight: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "Before writing, run TM1's native syntax check (tm1.CompileProcess) on the process as it will be after this call (omitted tabs, parameters and variables keep their installed values) and abort on syntax error. Default false.",
      ),
    autoCompile: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "After deploy, run tm1.Compile and include the result in the response (compile: {ok, errorCount, errors}). Off by default — compile holds a brief lock on the process and serializes badly under bulk-deploy.",
      ),
    dryRun: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "Write nothing. Run TM1's native syntax check on the process as it would be after this call and diff it against the installed version (credentials masked).",
      ),
  },
  handler: async (
    {
      processName,
      prolog,
      metadata,
      data,
      epilog,
      parameters,
      variables,
      variablesUIData,
      dataSource,
      hasSecurityAccess,
      mode,
      copyFrom,
      preflight,
      autoCompile,
      dryRun,
    },
    tm1Client,
  ) => {
    const trail: string[] = [];
    if ([prolog, metadata, data, epilog].some((c) => c?.includes(CUT_MARK))) {
      throw new TM1Error({
        code: TM1ErrorCode.VALIDATION_ERROR,
        message:
          "The code holds a marker for lines tm1_get_process left out; writing it would delete them.",
        hint: "Read the missing lines with tm1_get_process(tabs, lineRange) and pass the full tab.",
      });
    }
    if (copyFrom !== undefined) {
      const conflicting = Object.entries({
        dryRun: dryRun || undefined,
        prolog,
        metadata,
        data,
        epilog,
        parameters,
        variables,
        variablesUIData,
        dataSource,
        hasSecurityAccess,
      })
        .filter(([, v]) => v !== undefined)
        .map(([k]) => k);
      if (conflicting.length > 0) {
        throw new TM1Error({
          code: TM1ErrorCode.VALIDATION_ERROR,
          message: `copyFrom clones as-is and cannot be combined with ${conflicting.join(", ")}; copy first, then call again without copyFrom to edit.`,
        });
      }
    }
    const exists = await tm1Client.processes.exists(processName);
    if (copyFrom !== undefined) {
      if (exists) {
        throw new TM1Error({
          code: TM1ErrorCode.CONFLICT,
          message: `Process '${processName}' already exists; copyFrom never overwrites.`,
          hint: "Pick a new processName, or omit copyFrom to update the existing process.",
        });
      }
      await tm1Client.processes.copy(copyFrom, processName);
      invalidateCallgraphCache(tm1Client.connectionId);
      return jsonResult({
        success: true,
        sourceName: copyFrom,
        targetName: processName,
        processName,
        action: "copied",
      });
    }
    const modeError = deployModeError(mode, exists, processName);
    if (modeError) throw modeError;

    // The process as it will stand after this call, not the fields the
    // caller happened to send: an omitted tab keeps its installed code.
    const resolve = async (): Promise<PreflightPayload> => {
      const current = exists
        ? await tm1Client.processes.getCode(processName)
        : { prolog: "", metadata: "", data: "", epilog: "" };
      return {
        name: processName,
        prolog: prolog ?? current.prolog,
        metadata: metadata ?? current.metadata,
        data: data ?? current.data,
        epilog: epilog ?? current.epilog,
        parameters:
          parameters ??
          (exists ? await tm1Client.processes.getParameters(processName) : []),
        variables:
          variables !== undefined
            ? variables
            : exists
              ? await tm1Client.processes.getVariables(processName)
              : [],
        ...(dataSource !== undefined ? { dataSource } : {}),
      };
    };

    if (dryRun) {
      const payload = await resolve();
      const [checks, installed, installedParams] = await Promise.all([
        runChecks(tm1Client, payload),
        exists
          ? tm1Client.processes.getCode(processName)
          : Promise.resolve({ prolog: "", metadata: "", data: "", epilog: "" }),
        exists
          ? tm1Client.processes.getParameters(processName)
          : Promise.resolve([]),
      ]);
      const tabs = Object.fromEntries(
        TI_TABS.map((t) => [
          t,
          tabCodeDiff(maskCode(installed[t] ?? ""), maskCode(payload[t]), 3),
        ]),
      );
      const params = diffParams(installedParams, payload.parameters ?? []);
      // Variables and datasource change only when the caller sends them; a
      // datasource swap must not come back as "identical".
      const sendsVars = variables !== undefined;
      const [installedVars, installedDs] = await Promise.all([
        sendsVars && exists
          ? tm1Client.processes.getVariableLayout(processName)
          : Promise.resolve({ variables: [] }),
        dataSource !== undefined && exists
          ? tm1Client.processes.getDataSource(processName)
          : Promise.resolve({} as DataSource),
      ]);
      const vars = sendsVars
        ? diffVars(installedVars.variables, variables)
        : undefined;
      const ds =
        dataSource !== undefined
          ? // ProcessService.update PATCHes only the fields sent; the rest stay.
            diffDs(installedDs, {
              ...installedDs,
              ...dataSource,
            })
          : undefined;
      const identical =
        Object.values(tabs).every((t) => t.identical) &&
        params.identical &&
        (vars?.identical ?? true) &&
        (ds?.identical ?? true);
      return jsonResult({
        processName,
        dryRun: true,
        action: exists ? "wouldUpdate" : "wouldCreate",
        appliedSteps: [],
        overwritesExisting: exists,
        checks,
        diff: {
          identical,
          tabs,
          parameters: params,
          ...(vars ? { variables: vars } : {}),
          ...(ds ? { dataSource: ds } : {}),
        },
      });
    }

    if (preflight) {
      const failure = await runPreflight(tm1Client, await resolve());
      if (failure) return jsonError(failure);
    }

    let warning: string | undefined;
    // A Variables PATCH alone leaves the server's VariablesUIData in place
    // (measured on 11.8 and 12.5). When the new variable count no longer
    // matches the kept layout's non-ignored columns, the ignore markers
    // point at the wrong columns — say so rather than guess a layout.
    if (exists && variables !== undefined && variablesUIData === undefined) {
      const layout = await tm1Client.processes.getVariableLayout(processName);
      const kept = layout.variablesUIData?.length ?? 0;
      const used = kept - layout.ignoredColumns.length;
      if (kept > 0 && used !== variables.length) {
        warning = `VariablesUIData left as on the server: it describes ${used} used and ${layout.ignoredColumns.length} ignored column(s), but ${variables.length} variable(s) were written. Pass variablesUIData to replace the column layout.`;
      }
    }

    const codePatch: Partial<ProcessCode> = {
      ...(prolog !== undefined ? { prolog } : {}),
      ...(metadata !== undefined ? { metadata } : {}),
      ...(data !== undefined ? { data } : {}),
      ...(epilog !== undefined ? { epilog } : {}),
    };
    const hasCode = Object.keys(codePatch).length > 0;
    const patch: ProcessUpdate = {
      ...(hasCode ? { code: codePatch } : {}),
      ...(parameters !== undefined ? { parameters } : {}),
      ...(variables !== undefined ? { variables } : {}),
      ...(variablesUIData !== undefined ? { variablesUIData } : {}),
      ...(dataSource !== undefined ? { dataSource } : {}),
      ...(hasSecurityAccess !== undefined ? { hasSecurityAccess } : {}),
    };
    const updatedParts: string[] = [
      ...(hasCode ? ["code"] : []),
      ...(parameters !== undefined ? ["parameters"] : []),
      ...(variables !== undefined ? ["variables"] : []),
      ...(variablesUIData !== undefined ? ["variablesUIData"] : []),
      ...(dataSource !== undefined ? ["dataSource"] : []),
      ...(hasSecurityAccess !== undefined ? ["hasSecurityAccess"] : []),
    ];

    const { created, updated } = await writeInstall(
      tm1Client.processes,
      processName,
      patch,
      { exists },
    );
    if (created) trail.push("createProcess");
    if (updated) trail.push("updateProcess");

    // Process body/parameters/datasource may have changed call sites — drop the
    // 60s callgraph TTL so the next analysis sees fresh references instead of stale graph.
    const { cleared: callgraphEntriesCleared } = invalidateCallgraphCache(
      tm1Client.connectionId,
    );

    // Read the code back: TM1 stores what REST sent, so a mismatch means the
    // write did not land as sent. Saves the caller a get_process turn.
    const sent = { prolog, metadata, data, epilog };
    const sentTabs = TI_TABS.filter((t) => sent[t] !== undefined);
    let verified:
      { codeMatches: boolean; mismatchedTabs: string[] } | undefined;
    if (sentTabs.length > 0) {
      const stored = await tm1Client.processes.getCode(processName);
      const mismatchedTabs = sentTabs.filter(
        (t) => normalizeText(stored[t] ?? "") !== normalizeText(sent[t] ?? ""),
      );
      verified = { codeMatches: mismatchedTabs.length === 0, mismatchedTabs };
    }

    let compile:
      { ok: boolean; errorCount: number; errors: unknown[] } | undefined;
    if (autoCompile) {
      const result = await tm1Client.processes.compile(processName);
      compile = {
        ok: result.success,
        errorCount: result.errors.length,
        errors: result.errors,
      };
      trail.push("compileProcess");
    }

    return jsonResult({
      processName,
      action: exists ? "updated" : "created",
      appliedSteps: trail,
      updatedParts,
      callgraphEntriesCleared,
      ...(verified !== undefined ? { verified } : {}),
      ...(compile !== undefined ? { compile } : {}),
      ...(warning !== undefined ? { warning } : {}),
    });
  },
});
