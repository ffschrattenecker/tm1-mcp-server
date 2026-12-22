// MCP Tasks extension (`io.modelcontextprotocol/tasks`) backed by TM1's
// `/_async('id')` handles for `tm1_execute_process` and `tm1_execute_chore`.
//
// Why this matters over stateless HTTP: a long-running TI process or chore
// returns a durable MCP task handle (`resultType: "task", status: "working"`)
// backed by TM1's server-side `/_async('id')` operation, and subsequent
// `tasks/get` / `tasks/cancel` POSTs poll or cancel that TM1 operation without
// pinning an HTTP request open for minutes.
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type pino from "pino";
import { ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import type { ServerSettings } from "../config.js";
import type { ConnectionRegistry } from "../connections.js";
import { maskSecretValues } from "../lib/mask-secrets.js";
import {
  runWithTraceContext,
  traceLogBindings,
  type TraceContext,
} from "../lib/trace-context.js";
import {
  formatTm1ErrorResult,
  type McpToolResult,
} from "../tools/error-format.js";
import {
  narrowingHint,
  postProcessToolResult,
} from "../tools/with-annotations.js";
import { gateConnection, specFor } from "../tools/define-tool.js";
import { formatChoreExecutionResult } from "../tools/scheduling/execute-chore.js";
import { formatProcessExecutionResult } from "../tools/ti-development/execute-process.js";
import { TM1Error, TM1ErrorCode } from "../types.js";

export const TASKS_EXTENSION_ID = "io.modelcontextprotocol/tasks";

const DEFAULT_TASK_TTL_MS = 3_600_000;
const DEFAULT_POLL_INTERVAL_MS = 1000;
const MAX_TASKS = 500;
const SWEEP_INTERVAL_MS = 60_000;

const callerPrincipalStorage = new AsyncLocalStorage<string | undefined>();

export function runWithCallerPrincipal<T>(
  principal: string | undefined,
  fn: () => T,
): T {
  return callerPrincipalStorage.run(principal, fn);
}

function currentCallerPrincipal(): string | undefined {
  return callerPrincipalStorage.getStore();
}

export interface CreateTaskResult {
  resultType: "task";
  taskId: string;
  status: "working";
  statusMessage?: string;
  createdAt: string;
  lastUpdatedAt: string;
  ttlMs: number | null;
  pollIntervalMs?: number;
}

export type GetTaskResult =
  | {
      resultType: "complete";
      taskId: string;
      status: "working";
      statusMessage?: string;
      createdAt: string;
      lastUpdatedAt: string;
      ttlMs: number | null;
      pollIntervalMs?: number;
    }
  | {
      resultType: "complete";
      taskId: string;
      status: "completed";
      result: McpToolResult;
      statusMessage?: string;
      createdAt: string;
      lastUpdatedAt: string;
      ttlMs: number | null;
      pollIntervalMs?: number;
    }
  | {
      resultType: "complete";
      taskId: string;
      status: "failed";
      error: { code: number; message: string };
      statusMessage?: string;
      createdAt: string;
      lastUpdatedAt: string;
      ttlMs: number | null;
      pollIntervalMs?: number;
    }
  | {
      resultType: "complete";
      taskId: string;
      status: "cancelled";
      statusMessage?: string;
      createdAt: string;
      lastUpdatedAt: string;
      ttlMs: number | null;
      pollIntervalMs?: number;
    };

export interface CancelTaskResult {
  resultType: "complete";
}

type TaskKind =
  | {
      toolName: "tm1_execute_process";
      targetName: string;
    }
  | {
      toolName: "tm1_execute_chore";
      targetName: string;
      withReturn: boolean;
    };

interface TaskEntry {
  taskId: string;
  kind: TaskKind;
  connectionName: string;
  asyncId: string;
  path: string;
  status: "working" | "completed" | "failed" | "cancelled";
  statusMessage: string;
  includeLog: boolean;
  createdAt: string;
  lastUpdatedAt: string;
  ttlMs: number;
  expiresAt: number;
  pollIntervalMs: number;
  ownerPrincipal?: string | undefined;
  result?: McpToolResult;
  error?: { code: number; message: string };
  trace?: TraceContext;
}

export class Tm1TaskManager {
  private readonly tasks = new Map<string, TaskEntry>();
  private readonly inflightPolls = new Map<string, Promise<GetTaskResult>>();
  private readonly sweepTimer: ReturnType<typeof setInterval>;

  constructor(
    private readonly registry: ConnectionRegistry,
    private readonly settings: ServerSettings,
    private readonly logger: pino.Logger,
  ) {
    this.sweepTimer = setInterval(() => this.pruneExpired(), SWEEP_INTERVAL_MS);
    this.sweepTimer.unref();
  }

  dispose(): void {
    clearInterval(this.sweepTimer);
  }

  /** True if the client declared support for `io.modelcontextprotocol/tasks`. */
  static clientSupportsTasks(
    meta: Record<string, unknown> | undefined,
    params: Record<string, unknown> | undefined,
  ): boolean {
    if (params && "task" in params && params.task !== undefined) {
      return true;
    }
    const caps = meta?.["io.modelcontextprotocol/clientCapabilities"];
    if (!caps || typeof caps !== "object") return false;
    const exts = (caps as { extensions?: unknown }).extensions;
    if (!exts || typeof exts !== "object") return false;
    return TASKS_EXTENSION_ID in (exts as Record<string, unknown>);
  }

  private pruneExpired(): void {
    const now = Date.now();
    for (const [id, entry] of this.tasks) {
      if (now >= entry.expiresAt) {
        this.tasks.delete(id);
      }
    }
  }

  private ensureTaskCapacity(): void {
    this.pruneExpired();
    if (this.tasks.size < MAX_TASKS) return;
    for (const [id, entry] of this.tasks) {
      if (entry.status !== "working") {
        this.tasks.delete(id);
        if (this.tasks.size < MAX_TASKS) return;
      }
    }
    throw new TM1Error({
      code: TM1ErrorCode.VALIDATION_ERROR,
      message: `Task limit (${MAX_TASKS} active tasks) reached. Wait for existing tasks to finish or cancel them.`,
    });
  }

  private gateConnection(toolName: string, connection: string | undefined) {
    const info = this.registry.resolveInfo(connection);
    const spec = specFor(toolName);
    if (spec) return gateConnection(spec, info);
    return info;
  }

  private finalizeToolResult(
    toolName: string,
    raw: McpToolResult,
  ): McpToolResult {
    const processed = postProcessToolResult(toolName, raw, {
      responseMode: this.settings.responseMode,
      maxResponseChars: this.settings.maxResponseChars,
      sizeHint: narrowingHint(new Set()),
      logger: this.logger,
    });
    return processed ?? raw;
  }

  /**
   * Start `tm1_execute_process` or `tm1_execute_chore` as a task backed by
   * TM1 `/_async('id')`. Returns a `CreateTaskResult` when TM1 replies 202,
   * or an immediate `McpToolResult` when TM1 finishes synchronously.
   */
  async startToolTask(
    toolName: "tm1_execute_process" | "tm1_execute_chore",
    args: Record<string, unknown>,
    trace?: TraceContext,
  ): Promise<CreateTaskResult | McpToolResult> {
    this.pruneExpired();
    const callLogger = this.logger.child({
      tool: toolName,
      ...traceLogBindings(trace),
    });

    return runWithTraceContext(trace, async () => {
      try {
        this.ensureTaskCapacity();
        const connection = args.connection as string | undefined;
        const info = this.gateConnection(toolName, connection);
        const client = await this.registry.get(info.name);
        const timeoutMs =
          typeof args.timeoutMs === "number" ? args.timeoutMs : undefined;
        const ttlMs = timeoutMs ?? DEFAULT_TASK_TTL_MS;

        const includeLog = args.includeLog !== false;
        const startedAt = Date.now();

        if (toolName === "tm1_execute_process") {
          const processName = args.processName as string;
          const parameters = args.parameters as
            Record<string, string | number> | undefined;

          const started = await client.processes.startExecute(
            processName,
            parameters,
          );
          if (started.kind === "completed") {
            const raw = await formatProcessExecutionResult(
              started.result,
              client,
              includeLog ? { processName, startedAt } : undefined,
            );
            return this.finalizeToolResult(toolName, raw);
          }

          return this.recordWorkingTask({
            kind: { toolName, targetName: processName },
            connectionName: info.name,
            asyncId: started.asyncId,
            path: started.path,
            statusMessage: `Executing TI process '${processName}'`,
            includeLog,
            ttlMs,
            trace,
          });
        }

        // tm1_execute_chore
        const choreName = args.choreName as string;

        const started = await client.chores.startExecute(choreName);
        if (started.kind === "completed") {
          const raw = formatChoreExecutionResult(started.result);
          return this.finalizeToolResult(toolName, raw);
        }

        return this.recordWorkingTask({
          kind: {
            toolName,
            targetName: choreName,
            withReturn: started.withReturn,
          },
          connectionName: info.name,
          asyncId: started.asyncId,
          path: started.path,
          statusMessage: `Executing TM1 chore '${choreName}'`,
          includeLog,
          ttlMs,
          trace,
        });
      } catch (err) {
        callLogger.error({ err, tool: toolName }, "Task start failed");
        return formatTm1ErrorResult(err);
      }
    });
  }

  private recordWorkingTask(input: {
    kind: TaskKind;
    connectionName: string;
    asyncId: string;
    path: string;
    statusMessage: string;
    includeLog: boolean;
    ttlMs: number;
    trace?: TraceContext | undefined;
  }): CreateTaskResult {
    const taskId = randomUUID();
    const nowIso = new Date().toISOString();
    const entry: TaskEntry = {
      taskId,
      kind: input.kind,
      connectionName: input.connectionName,
      asyncId: input.asyncId,
      path: input.path,
      status: "working",
      statusMessage: input.statusMessage,
      includeLog: input.includeLog,
      createdAt: nowIso,
      lastUpdatedAt: nowIso,
      ttlMs: input.ttlMs,
      expiresAt: Date.now() + input.ttlMs,
      pollIntervalMs: DEFAULT_POLL_INTERVAL_MS,
      ownerPrincipal: currentCallerPrincipal(),
      ...(input.trace ? { trace: input.trace } : {}),
    };
    this.tasks.set(taskId, entry);
    return {
      resultType: "task",
      taskId,
      status: "working",
      statusMessage: entry.statusMessage,
      createdAt: entry.createdAt,
      lastUpdatedAt: entry.lastUpdatedAt,
      ttlMs: entry.ttlMs,
      pollIntervalMs: entry.pollIntervalMs,
    };
  }

  async getTask(
    taskId: string,
    signal?: AbortSignal,
    trace?: TraceContext,
  ): Promise<GetTaskResult> {
    this.pruneExpired();
    const entry = this.tasks.get(taskId);
    if (!entry || entry.ownerPrincipal !== currentCallerPrincipal()) {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        `Unknown or expired task: ${taskId}`,
      );
    }

    if (entry.status !== "working") {
      return this.snapshot(entry);
    }

    const existingPoll = this.inflightPolls.get(taskId);
    if (existingPoll) {
      return existingPoll;
    }

    const activeTrace = trace ?? entry.trace;
    const pollPromise = runWithTraceContext(activeTrace, async () => {
      try {
        const client = await this.registry.get(entry.connectionName);
        if (entry.kind.toolName === "tm1_execute_process") {
          const polled = await client.processes.pollExecute(
            entry.asyncId,
            entry.path,
            signal ? { signal } : undefined,
          );
          if (polled.kind === "working") {
            entry.lastUpdatedAt = new Date().toISOString();
            return this.snapshot(entry);
          }
          const raw = await formatProcessExecutionResult(
            polled.result,
            client,
            entry.includeLog
              ? {
                  processName: entry.kind.targetName,
                  startedAt: Date.parse(entry.createdAt),
                  signal,
                }
              : undefined,
          );
          entry.result = this.finalizeToolResult(entry.kind.toolName, raw);
          entry.status = "completed";
          entry.statusMessage = `Completed TI process '${entry.kind.targetName}'`;
          entry.lastUpdatedAt = new Date().toISOString();
          return this.snapshot(entry);
        }

        const polled = await client.chores.pollExecute(
          entry.asyncId,
          entry.path,
          entry.kind.withReturn,
          signal ? { signal } : undefined,
        );
        if (polled.kind === "working") {
          entry.lastUpdatedAt = new Date().toISOString();
          return this.snapshot(entry);
        }
        const raw = formatChoreExecutionResult(polled.result);
        entry.result = this.finalizeToolResult(entry.kind.toolName, raw);
        entry.status = "completed";
        entry.statusMessage = `Completed TM1 chore '${entry.kind.targetName}'`;
        entry.lastUpdatedAt = new Date().toISOString();
        return this.snapshot(entry);
      } catch (err) {
        const msg = maskSecretValues(
          err instanceof Error ? err.message : String(err),
        );
        entry.status = "failed";
        entry.error = { code: ProtocolErrorCode.InternalError, message: msg };
        entry.statusMessage = msg;
        entry.lastUpdatedAt = new Date().toISOString();
        return this.snapshot(entry);
      } finally {
        this.inflightPolls.delete(taskId);
      }
    });
    this.inflightPolls.set(taskId, pollPromise);
    return pollPromise;
  }

  async cancelTask(
    taskId: string,
    trace?: TraceContext,
  ): Promise<CancelTaskResult> {
    this.pruneExpired();
    const entry = this.tasks.get(taskId);
    if (!entry || entry.ownerPrincipal !== currentCallerPrincipal()) {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        `Unknown or expired task: ${taskId}`,
      );
    }
    if (entry.status === "cancelled") {
      return { resultType: "complete" };
    }
    if (entry.status !== "working") {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        `Cannot cancel task '${taskId}' in terminal status '${entry.status}'`,
      );
    }

    this.gateConnection(entry.kind.toolName, entry.connectionName);

    const activeTrace = trace ?? entry.trace;
    return runWithTraceContext(activeTrace, async () => {
      try {
        const client = await this.registry.get(entry.connectionName);
        const cancelled =
          entry.kind.toolName === "tm1_execute_process"
            ? await client.processes.cancelExecute(entry.asyncId, entry.path)
            : await client.chores.cancelExecute(entry.asyncId, entry.path);
        entry.status = "cancelled";
        entry.statusMessage = cancelled
          ? `Cancelled '${entry.kind.targetName}' on TM1`
          : `Cancel requested for '${entry.kind.targetName}' on TM1`;
        entry.lastUpdatedAt = new Date().toISOString();
        return { resultType: "complete" };
      } catch (err) {
        const msg = maskSecretValues(
          err instanceof Error ? err.message : String(err),
        );
        throw new ProtocolError(
          ProtocolErrorCode.InternalError,
          `Failed to cancel task '${taskId}': ${msg}`,
        );
      }
    });
  }

  private snapshot(entry: TaskEntry): GetTaskResult {
    const base = {
      resultType: "complete" as const,
      taskId: entry.taskId,
      statusMessage: entry.statusMessage,
      createdAt: entry.createdAt,
      lastUpdatedAt: entry.lastUpdatedAt,
      ttlMs: entry.ttlMs,
      pollIntervalMs: entry.pollIntervalMs,
    };
    switch (entry.status) {
      case "working":
        return { ...base, status: "working" };
      case "completed":
        return { ...base, status: "completed", result: entry.result! };
      case "failed":
        return { ...base, status: "failed", error: entry.error! };
      case "cancelled":
        return { ...base, status: "cancelled" };
    }
  }
}
