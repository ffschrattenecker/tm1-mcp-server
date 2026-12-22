// ── Error codes ──────────────────────────────────────────────────────────────
import { NAME } from "./version.js";

export const TM1ErrorCode = {
  CONNECTION_FAILED: "CONNECTION_FAILED",
  LOCK_TIMEOUT: "LOCK_TIMEOUT",
  AUTH_FAILED: "AUTH_FAILED",
  PERMISSION_DENIED: "PERMISSION_DENIED",
  NOT_FOUND: "NOT_FOUND",
  CONFLICT: "CONFLICT",
  VALIDATION_ERROR: "VALIDATION_ERROR",
  TM1_ERROR: "TM1_ERROR",
  UNSUPPORTED_OPERATION: "UNSUPPORTED_OPERATION",
  RESPONSE_TOO_LARGE: "RESPONSE_TOO_LARGE",
} as const;

export type TM1ErrorCode = (typeof TM1ErrorCode)[keyof typeof TM1ErrorCode];

// ── TM1Error ─────────────────────────────────────────────────────────────────

export class TM1Error extends Error {
  readonly code: TM1ErrorCode;
  readonly httpStatus?: number | undefined;
  readonly endpoint?: string | undefined;
  readonly details?: string | undefined;
  // Optional tool-context override. When set, takes precedence over
  // hintForCode(). Tools attach this via attachHint() to provide
  // operation-specific next steps (G4 from MCP best-practices review).
  hintOverride?: string | undefined;
  // Set on a timeout of a cancellable request: whether TM1 confirmed the
  // cancel of the server-side operation.
  readonly cancelled?: boolean | undefined;
  // The `/_async` operation of a run that may still be going: what
  // tm1_run_status takes to pick it up again.
  readonly runId?: string | undefined;

  constructor(opts: {
    code: TM1ErrorCode;
    message: string;
    httpStatus?: number | undefined;
    endpoint?: string | undefined;
    details?: string | undefined;
    hint?: string | undefined;
    cancelled?: boolean | undefined;
    runId?: string | undefined;
  }) {
    super(opts.message);
    this.name = "TM1Error";
    this.code = opts.code;
    this.httpStatus = opts.httpStatus;
    this.endpoint = opts.endpoint;
    this.details = opts.details;
    this.hintOverride = opts.hint;
    this.cancelled = opts.cancelled;
    this.runId = opts.runId;
  }

  // Actionable next-step suggestion for an LLM agent. Tool-context override
  // wins over the generic code-derived hint.
  get hint(): string {
    return this.hintOverride ?? hintForCode(this.code);
  }

  toErrorPayload(): {
    code: TM1ErrorCode;
    message: string;
    httpStatus?: number | undefined;
    endpoint?: string | undefined;
    details?: string | undefined;
    cancelled?: boolean | undefined;
    runId?: string | undefined;
    hint: string;
  } {
    return {
      code: this.code,
      message: this.message,
      ...(this.httpStatus !== undefined && { httpStatus: this.httpStatus }),
      ...(this.endpoint !== undefined && { endpoint: this.endpoint }),
      ...(this.details !== undefined && { details: this.details }),
      ...(this.cancelled !== undefined && { cancelled: this.cancelled }),
      ...(this.runId !== undefined && { runId: this.runId }),
      hint: this.hint,
    };
  }
}

// eslint-disable-next-line @typescript-eslint/no-redundant-type-constituents -- accepts known codes + arbitrary strings for extensibility
export function hintForCode(code: TM1ErrorCode | string): string {
  switch (code) {
    case TM1ErrorCode.AUTH_FAILED:
      return `TM1 rejected the credentials. Fix TM1_USER and the password: in the connection's .env, or in the OS keychain (\`npx -y ${NAME} secrets set <connection>\`) when it sets TM1_SECRETS=keychain. A rejected login is not retried, so restart the MCP server afterwards.`;
    case TM1ErrorCode.PERMISSION_DENIED:
      return `Caller lacks rights for this object/operation. Inspect membership with tm1_rest_read ActiveUser/Groups?$select=Name; assign with tm1_rest_write POST Users('<user>')/Groups/$ref and body {"@odata.id":"Groups('<group>')"}.`;
    case TM1ErrorCode.NOT_FOUND:
      return "Object does not exist. List the available names with tm1_rest_read (e.g. Cubes?$select=Name) before retrying; names are case- and space-insensitive in TM1.";
    case TM1ErrorCode.CONFLICT:
      return "Object already exists or version mismatch. Read its current state with tm1_rest_read, then retry.";
    case TM1ErrorCode.VALIDATION_ERROR:
      return "Input failed validation. Inspect the `details` field for the offending value and correct it.";
    case TM1ErrorCode.UNSUPPORTED_OPERATION:
      return "TM1 server version may not support this. Call tm1_get_server_state to check the version.";
    case TM1ErrorCode.CONNECTION_FAILED:
      return "TM1 server unreachable. Verify TM1_BASE_URL/TM1_HOST/TM1_PORT and that the service is running.";
    case TM1ErrorCode.LOCK_TIMEOUT:
      return "Request timed out — TM1 server may be waiting on an exclusive lock held by another session. Read Threads (v11) or Jobs (v12) with tm1_rest_read to diagnose. Retry after the blocking operation completes.";
    case TM1ErrorCode.RESPONSE_TOO_LARGE:
      return "The result exceeds the response limit (TM1_MAX_RESPONSE_CHARS). Re-issue a narrower call: page with offset/limit, filter, or use the tool's summary mode.";
    case TM1ErrorCode.TM1_ERROR:
      return "Generic TM1 error. Inspect `details` for the raw server message.";
    default:
      return "Unexpected error. Inspect `message`/`details` and retry with corrected input.";
  }
}

// ── Domain models ────────────────────────────────────────────────────────────

import type {
  CellMetadataProperty,
  DataSource,
  ProcessParameter,
  ProcessVariable,
} from "./schemas/index.js";

export type {
  CellMetadataProperty,
  DataSource,
  ProcessParameter,
  ProcessVariable,
};

export type CellValue = string | number | null;

export interface CellItem {
  value: CellValue;
  formattedValue: string;
  ruleDerived?: boolean;
  updateable?: boolean;
  updateableBitmask?: number;
  hasPicklist?: boolean;
}

export interface MdxSetMember {
  name: string;
  uniqueName?: string;
  type?: string;
  level?: number;
  attributes?: Record<string, unknown>;
}

export interface MdxSetTuple {
  ordinal: number;
  members: MdxSetMember[];
}

export interface MdxAxis {
  tuples: Array<{
    members: Array<{ name: string; hierarchyName: string }>;
  }>;
}

export interface FedCellDescriptor {
  cube: string;
  tuple: string[];
  fed: boolean;
}

export interface Cube {
  name: string;
  dimensions: string[];
  hasRules?: boolean;
}

export interface Dimension {
  name: string;
  hierarchies: string[];
  elementCounts?: Record<string, number>;
}

export interface HierarchyElement {
  name: string;
  type: "Numeric" | "String" | "Consolidated";
  level: number;
  parents: string[];
  children: Array<{ name: string; weight: number }>;
}

export interface ErrorLogFile {
  filename: string;
}

export interface ActivityLocks {
  read: number;
  intentWrite: number;
  write: number;
}

export interface ActivityItem {
  id: string;
  kind: "thread" | "job";
  user: string | null;
  state: string;
  operation: string;
  context?: string;
  threadType?: string;
  objectType?: string;
  objectName?: string;
  elapsedTime?: string;
  waitTime?: string;
  elapsedSeconds?: number;
  waitSeconds?: number;
  locks?: ActivityLocks;
  waitingOn?: string[];
  info?: string;
  sessionId?: string;
}

export interface SessionItem {
  id: string;
  user: string | null;
  friendlyName?: string;
  active?: boolean;
  context?: string;
}

export interface TransactionLogEntry {
  id?: number;
  changeSetId?: string;
  timeStamp: string;
  user: string;
  cube: string;
  tuple: string[];
  oldValue: CellValue;
  newValue: CellValue;
}

export interface MessageLogEntry {
  id?: number;
  timeStamp: string;
  level: string;
  logger: string;
  message: string;
  threadId?: number;
  sessionId?: number;
}

export interface IgnoredColumn {
  position: number;
  name?: string;
}

export interface Process {
  name: string;
  parameters: ProcessParameter[];
}

export interface ProcessCode {
  prolog: string;
  metadata: string;
  data: string;
  epilog: string;
}

export interface SandboxInfo {
  name: string;
  includeInSandboxDimension: boolean | null;
  isActive: boolean | null;
  isLoaded: boolean | null;
  isQueued: boolean | null;
}

export interface ElementDetails {
  name: string;
  type: string;
  level: number;
  parents?: string[];
  children?: string[];
  /** Weights other than 1, by child. */
  weights?: Record<string, number>;
  /** Set when `children` was cut. */
  moreChildren?: true;
  attributes?: Record<string, unknown>;
}

export interface SandboxDifference {
  coordinates: string[];
  base: number | string | null;
  sandbox: number | string | null;
  change?: number;
}

export interface Chore {
  name: string;
  active: boolean;
  startTime: string;
  frequency: string;
  processes: Array<{
    name: string;
    parameters: Record<string, string | number>;
  }>;
}

export interface Client {
  Name: string;
  FriendlyName?: string;
  Type?: string;
  Enabled?: boolean;
  Groups?: Array<{ Name: string }>;
}

export type SecurityRight =
  "NONE" | "READ" | "WRITE" | "RESERVE" | "LOCK" | "ADMIN" | "UNRESTRICTED";

export interface ObjectSecurityRight {
  objectName: string;
  effective: SecurityRight;
  grantedBy: string[];
  byGroup: Record<string, string>;
  cellSecurityActive?: boolean;
  securityOverlayActive?: boolean;
}

export interface Subset {
  name: string;
  dimensionName: string;
  hierarchyName: string;
  private: boolean;
  expression?: string | undefined;
  elements: string[];
  alias?: string | undefined;
}

export interface ViewAxisSubsetRef {
  dimensionName?: string | undefined;
  hierarchyName?: string | undefined;
  subsetName?: string | undefined;
  expression?: string | undefined;
}

// NOT derived from a Zod schema, on purpose. The similarly-named schemas in
// src/tools/schemas/ describe a DIFFERENT payload, not the same one written
// twice — merging them would force one side to carry the other's fields:
//   MdxResult / ViewResult  the client returns the whole cellset; the tools
//                           publish a paginated envelope (items/offset/has_more)
//                           because a wide view cannot cross the wire whole.
//   CubeRules               the client returns the rule text; the tool schema is
//                           an analysis payload (line/feeder counts, refs).
//   ServerInfo              the tool schema keeps every section `z.unknown()`
//                           and passthrough, since the sections differ per TM1
//                           build; typing it here would be a lie in one place
//                           or the other.
// Anything else belongs in src/schemas/ — see the single-source test in
// tests/unit/schema-single-source.test.ts.
export interface MdxResult {
  cells: CellItem[];
  axes: MdxAxis[];
  totalCellCount: number;
}

// Feeder / calculation tracing (tm1.CheckFeeders / TraceFeeders /
// TraceCellCalculation, all v11; bound to Cube, keyed by element tuple).

export interface FeederTraceResult {
  fedCells: FedCellDescriptor[];
  statements: string[];
}

export interface CalculationTraceNode {
  type?: string;
  status?: string;
  value: CellValue;
  cube?: string;
  tuple?: string[];
  statements?: string[];
  components?: CalculationTraceNode[];
  /** Set when children were cut off by maxDepth / maxComponents. */
  truncated?: boolean;
}

export interface ViewResult {
  cubeName: string;
  viewName: string;
  private?: boolean;
  cells: CellItem[];
  axes: MdxAxis[];
  totalCellCount: number;
}

interface ViewTitleRef extends ViewAxisSubsetRef {
  selectedElement?: string | undefined;
}

interface NativeViewDefinition {
  titles: ViewTitleRef[];
  columns: ViewAxisSubsetRef[];
  rows: ViewAxisSubsetRef[];
}

export interface ViewDefinition {
  cubeName: string;
  viewName: string;
  private: boolean;
  type: "MDX" | "Native";
  mdx?: string;
  native?: NativeViewDefinition;
}

/**
 * Result of a TI execution. A discriminated union rather than a flat record so
 * the states the server cannot be in are not expressible: `{success: true,
 * processErrorStatus: "Aborted"}` does not typecheck.
 *
 * `success` and `outcome` are literal-typed per variant, so they cannot drift
 * apart; either one narrows the union.
 */
export type ProcessResult =
  | {
      success: true;
      outcome: "succeeded";
      /**
       * Pinned: the only status a successful run can carry.
       *
       * NOT a guarantee that the process reached its intended end. `ProcessBreak`
       * also comes back as `CompletedSuccessfully` (verified live on 11.8), so a
       * run that bailed out of its data loop halfway is indistinguishable here.
       * TM1 gives us nothing to detect it with; read this as "TM1 raised no
       * objection and committed", not as "the process did all its work".
       */
      processErrorStatus: "CompletedSuccessfully";
      errorLogFile?: string | undefined;
    }
  | {
      success: false;
      outcome: "completed_with_errors";
      /**
       * TM1's status code: `CompletedWithMessages`, `QuitCalled` or
       * `HasMinorErrors`. **The changes this run made were COMMITTED** — do not
       * retry blindly; check what it already wrote first.
       */
      processErrorStatus: string;
      errorLogFile?: string | undefined;
    }
  | {
      success: false;
      outcome: "rolled_back";
      /** TM1's status code: `Aborted` or `RollbackCalled`. Nothing was committed. */
      processErrorStatus: string;
      errorLogFile?: string | undefined;
    }
  | {
      success: false;
      outcome: "indeterminate";
      /** Says why the outcome is unknown — the only channel for that here. */
      processErrorStatus: string;
      errorLogFile?: string | undefined;
    };

/**
 * Status text used when TM1 answers an execution without a
 * `ProcessExecuteStatusCode`. Carries its own guidance because `ProcessResult`
 * has no hint field and this string is what reaches the model.
 */
export const PROCESS_STATUS_UNKNOWN =
  "Unknown: TM1 returned no ProcessExecuteStatusCode — the run may have completed, partially completed, or never started. Verify server state (error logs, target cube) before re-running.";

/**
 * Result of a chore run. Same discriminated-union shape as `ProcessResult` so
 * neither `success` nor `outcome` can drift from the status.
 *
 * `statusUnavailable` is the one field with no `ProcessResult` counterpart: on
 * a server without `tm1.ExecuteWithReturn` on Chore (v11 entirely, and v12
 * before 12.5.0) the chore still RUNS, but the API reports nothing back. That
 * is not a failure and not a success — it is the absence of an answer, and it
 * has to be distinguishable from both.
 */
export type ChoreResult =
  | {
      success: true;
      outcome: "succeeded";
      /** Pinned: the only status a clean chore run carries. */
      choreErrorStatus: "CompletedSuccessfully";
      /**
       * Always present on v12 — a chore writes a `ChoreLog_*.jsonl` even when
       * nothing went wrong, so unlike a process's error log its PRESENCE says
       * nothing about the outcome. Read the status, not this field.
       */
      errorLogFile?: string | undefined;
      statusUnavailable?: false | undefined;
    }
  | {
      success: false;
      outcome: "completed_with_errors";
      /**
       * TM1's status code, in practice `CompletedWithMessages`. **The chore's
       * writes were COMMITTED, including those of the step that failed** —
       * measured, and the opposite of what the same TI does standalone. Do not
       * re-run blindly.
       */
      choreErrorStatus: string;
      errorLogFile?: string | undefined;
      statusUnavailable?: false | undefined;
    }
  | {
      success: false;
      outcome: "rolled_back";
      /**
       * TM1's status code, in practice `ProcessRollbackCalled`. HOW MUCH was
       * discarded depends on the chore's `ExecutionMode`: `SingleCommit`
       * discards everything the chore had written up to that point,
       * `MultipleCommit` only the rolling-back step. Later steps still run and
       * still commit under both.
       */
      choreErrorStatus: string;
      errorLogFile?: string | undefined;
      statusUnavailable?: false | undefined;
    }
  | {
      success: false;
      outcome: "indeterminate";
      /** Says why the outcome is unknown — the only channel for that here. */
      choreErrorStatus: string;
      errorLogFile?: string | undefined;
      /**
       * true = this server cannot report chore status at all (no
       * `tm1.ExecuteWithReturn` on Chore). The chore ran; nothing is known
       * about how it ended. Distinct from "ran and the answer was unreadable".
       */
      statusUnavailable?: boolean | undefined;
    };

/**
 * Status text for a chore that ran on a server which cannot report back.
 */
export const CHORE_STATUS_UNAVAILABLE =
  "Unknown: this TM1 build has no tm1.ExecuteWithReturn on Chore (v11, and v12 before 12.5.0), so the chore was started and no status was returned. It may have completed, partially completed, or failed. Check the chore's steps with tm1_rest_read MessageLogEntries (v11) or the target cubes before re-running.";

/**
 * Status text used when a server that DOES support the action answers without
 * a `ChoreExecuteStatusCode`.
 */
export const CHORE_STATUS_UNKNOWN =
  "Unknown: TM1 returned no ChoreExecuteStatusCode — the chore may have completed, partially completed, or never started. Verify server state before re-running.";

export interface ElementCreate {
  name: string;
  type: "Numeric" | "String" | "Consolidated";
  components?: Array<{ name: string; weight: number }> | undefined;
}

// ── Domain models ─────────────────────────────────────────────────────────────

export interface RuleSyntaxError {
  message: string;
  lineNumber?: number;
}

export interface CubeRules {
  cubeName: string;
  rulesText: string;
  skipCheck: boolean;
  /**
   * Ordered dimension names. Only present when the rules were fetched with
   * `withDimensions` — otherwise the caller never asked and the server never
   * expanded them.
   */
  dimensions?: string[];
}

export interface ChoreStep {
  process: string;
  parameters: Array<{ name: string; value: string | number }>;
}

export interface ChoreFrequency {
  days: number;
  hours: number;
  minutes: number;
  seconds: number;
}

export interface ServerInfo {
  serverName: string;
  productVersion: string;
  productEdition?: string | undefined;
  adminHost?: string | undefined;
  dataDirectory?: string | undefined;
  timeZoneId?: string | undefined;
  integratedSecurityMode?: string | undefined;
  extra: Record<string, unknown>;
}

export interface CompileResult {
  success: boolean;
  errors: Array<{
    lineNumber?: number | undefined;
    procedure?: string | undefined;
    message: string;
  }>;
}

export interface ProcessCheckInput {
  name?: string;
  prolog?: string;
  metadata?: string;
  data?: string;
  epilog?: string;
  parameters?: ProcessParameter[];
  variables?: ProcessVariable[];
  dataSource?: DataSource;
}

export interface CubeView {
  name: string;
  mdx?: string | undefined;
  private: boolean;
}
