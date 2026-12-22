// The message-log lines of one TI run: what it wrote with LogOutput, the
// processes it called, and how each finished. TM1 returns none of this with
// the run, only a status code and the name of an error log.
import { abortableSleep } from "../../tm1-client/http-utils.js";
import { tm1NameEquals } from "../../lib/tm1-name.js";
import type { TM1Client } from "../../tm1-client.js";
import type { MessageLogEntry } from "../../types.js";
import { TM1Error, TM1ErrorCode } from "../../types.js";

const BUDGET_MS = 5000;
const RETRY_MS = 300;
// Room for a clock on the TM1 host that runs ahead of or behind ours.
const CLOCK_SKEW_MS = 60_000;
const MAX_ENTRIES = 1000;
const MAX_LINES = 100;
const MAX_LINE_CHARS = 500;

// Connections whose log was too large to scan in time: the next run would only
// wait for nothing again.
const TOO_SLOW = new WeakSet<TM1Client>();

const STARTED_RE = /^Process "(.+?)" executed by user /;
// TM1 restarts a run that lost a lock conflict, on the same thread.
const RESTARTING_RE = /rolling back due to lock/i;
const FINISHED_RE = /^Process "(.+?)":\s*finished /;

export type RunLog =
  | {
      totalLines: number;
      truncated: boolean;
      content: string;
      note?: string;
    }
  | { unavailable: string };

const isLineOf = (re: RegExp, e: MessageLogEntry, processName: string) => {
  const name = re.exec(e.message)?.[1];
  return name !== undefined && tm1NameEquals(name, processName);
};

/** The entries of the run that started nearest to `startedAt`, oldest first. */
export function selectRunEntries(
  entries: readonly MessageLogEntry[],
  processName: string,
  startedAt: number,
):
  | { entries: MessageLogEntry[]; finished: boolean; ambiguous: boolean }
  | undefined {
  const distance = (e: MessageLogEntry) =>
    Math.abs(Date.parse(e.timeStamp) - startedAt);
  const starts = entries.filter((e) => isLineOf(STARTED_RE, e, processName));
  if (starts.length === 0) return undefined;
  const start = starts.reduce((a, b) => (distance(b) < distance(a) ? b : a));

  const run: MessageLogEntry[] = [start];
  let end = -1;
  for (const e of entries.slice(entries.indexOf(start) + 1)) {
    if (e.threadId !== start.threadId) continue;
    // The thread went on to serve the next request.
    if (
      STARTED_RE.test(e.message) &&
      !RESTARTING_RE.test(run[run.length - 1]!.message)
    ) {
      break;
    }
    run.push(e);
    if (isLineOf(FINISHED_RE, e, processName)) end = run.length;
  }
  return {
    entries: end === -1 ? run : run.slice(0, end),
    finished: end !== -1,
    // Runs of the same process seconds apart cannot be told apart for certain.
    ambiguous: starts.some((e) => !run.includes(e) && distance(e) < 5000),
  };
}

function render(selected: NonNullable<ReturnType<typeof selectRunEntries>>) {
  const lines = selected.entries.map((e) =>
    `${e.timeStamp} ${e.level} ${e.logger}: ${e.message}`.slice(
      0,
      MAX_LINE_CHARS,
    ),
  );
  const notes = [
    ...(selected.finished ? [] : ["The end of the run was not logged yet."]),
    ...(selected.ambiguous
      ? ["The process ran more than once around this time; check the lines."]
      : []),
  ];
  return {
    totalLines: lines.length,
    truncated: lines.length > MAX_LINES,
    content: lines.slice(-MAX_LINES).join("\n"),
    ...(notes.length > 0 ? { note: notes.join(" ") } : {}),
  };
}

/**
 * Read the message log of a run that has just finished. v11 only (v12 writes
 * LogOutput to the process log, which the error log already covers). Never
 * throws, not even on abort: the run is over, and its outcome must not depend on
 * its log.
 */
export async function fetchRunLog(
  client: TM1Client,
  processName: string,
  startedAt: number,
  signal?: AbortSignal,
): Promise<RunLog | undefined> {
  if (client.version !== 11) return undefined;
  if (TOO_SLOW.has(client)) {
    return {
      unavailable:
        "Skipped: an earlier scan of this server's message log took too long. Use tm1_query_logs(logType='message') with a larger timeoutMs.",
    };
  }
  const deadline = Date.now() + BUDGET_MS;
  const since = new Date(startedAt - CLOCK_SKEW_MS)
    .toISOString()
    .replace(/\.\d+Z$/, "Z");
  let selected: ReturnType<typeof selectRunEntries>;
  try {
    // TM1 writes the log a moment after it answers, so the last lines of the
    // run can still be missing.
    for (;;) {
      const { entries } = await client.server.queryMessageLog({
        since,
        top: MAX_ENTRIES,
        skip: 0,
        order: "desc",
        request: {
          signal,
          cancellable: true,
          timeoutMs: Math.max(deadline - Date.now(), 1),
        },
      });
      selected =
        selectRunEntries(entries.reverse(), processName, startedAt) ?? selected;
      if (selected?.finished || Date.now() + RETRY_MS >= deadline) break;
      await abortableSleep(RETRY_MS, signal);
    }
  } catch (err) {
    if (!selected) {
      if (err instanceof TM1Error && err.code === TM1ErrorCode.LOCK_TIMEOUT) {
        TOO_SLOW.add(client);
      }
      return { unavailable: err instanceof Error ? err.message : String(err) };
    }
  }
  return selected
    ? render(selected)
    : {
        unavailable:
          "The run was not found in the message log. Use tm1_query_logs(logType='message').",
      };
}
