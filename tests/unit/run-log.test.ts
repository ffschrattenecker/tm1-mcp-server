import { describe, it, expect } from "vitest";
import {
  fetchRunLog,
  selectRunEntries,
} from "../../src/tools/ti-development/run-log.js";
import { ServerService } from "../../src/tm1-client/services/server-service.js";
import type { TM1HttpClient } from "../../src/tm1-client/http.js";
import { TM1Error, TM1ErrorCode } from "../../src/types.js";
import type { MessageLogEntry } from "../../src/types.js";
import type { TM1Client } from "../../src/tm1-client.js";

const T0 = Date.parse("2026-01-01T10:00:00Z");
const entry = (ms: number, message: string, threadId = 1): MessageLogEntry => ({
  timeStamp: new Date(T0 + ms).toISOString(),
  level: "Info",
  logger: "TM1.Process",
  message,
  threadId,
});
const start = (ms: number, name = "P", thread = 1) =>
  entry(ms, `Process "${name}" executed by user "u"`, thread);
const end = (ms: number, name = "P", thread = 1) =>
  entry(ms, `Process "${name}":  finished executing normally`, thread);

describe("selectRunEntries", () => {
  it("keeps the run's thread from its start to its finish", () => {
    const r = selectRunEntries(
      [
        start(-20_000),
        end(-19_000),
        start(5),
        entry(6, "hello"),
        entry(7, "someone else", 2),
        end(8, "Child"),
        end(9),
        entry(10, "later request"),
      ],
      "p",
      T0,
    );
    expect(r?.entries.map((e) => e.message)).toEqual([
      start(5).message,
      "hello",
      end(8, "Child").message,
      end(9).message,
    ]);
    expect(r).toMatchObject({ finished: true, ambiguous: false });
  });

  it("follows a run that TM1 restarted after a lock conflict", () => {
    const entries = [
      start(0),
      entry(1, 'Process "P": Execution rolling back due to lock exception'),
      start(3000),
      end(3001),
    ];
    expect(selectRunEntries(entries, "P", T0)).toEqual({
      entries,
      finished: true,
      ambiguous: false,
    });
  });

  it("flags parallel runs and a run whose end is not logged yet", () => {
    expect(
      selectRunEntries([start(0), start(900, "P", 2)], "P", T0),
    ).toMatchObject({ finished: false, ambiguous: true });
    expect(selectRunEntries([end(0)], "P", T0)).toBeUndefined();
  });
});

describe("fetchRunLog", () => {
  const client = (queryMessageLog: unknown, version = 11) =>
    ({ version, server: { queryMessageLog } }) as unknown as TM1Client;

  it("keeps lines written in the millisecond the run started", async () => {
    const wire = (ID: number, ms: number, Message: string) => ({
      ID,
      ThreadID: 1,
      TimeStamp: new Date(T0 + ms).toISOString(),
      Message,
    });
    // As TM1 answers $orderby=TimeStamp desc: equal times stay oldest first.
    const server = new ServerService({
      version: 11,
      request: async () => ({
        value: [
          wire(3, 1500, end(0).message),
          wire(1, 0, start(0).message),
          wire(2, 0, "from LogOutput"),
        ],
      }),
    } as unknown as TM1HttpClient);
    const log = await fetchRunLog(
      { version: 11, server } as unknown as TM1Client,
      "P",
      T0,
    );
    expect(log).toMatchObject({ totalLines: 3 });
    expect((log as { content: string }).content).toContain("from LogOutput");
  });

  it("waits for the last lines, which TM1 logs after it answered", async () => {
    let calls = 0;
    const log = await fetchRunLog(
      client(async () => ({
        entries: (++calls === 1
          ? [start(0)]
          : [start(0), entry(1, "hi"), end(2)]
        ).reverse(),
      })),
      "P",
      T0,
    );
    expect(calls).toBe(2);
    expect(log).toMatchObject({ totalLines: 3, truncated: false });
    expect(log).not.toHaveProperty("note");
  });

  it("gives up on a log too large to scan, once per connection", async () => {
    let calls = 0;
    const c = client(async () => {
      calls++;
      throw new TM1Error({
        code: TM1ErrorCode.LOCK_TIMEOUT,
        message: "timed out",
      });
    });
    expect(await fetchRunLog(c, "P", T0)).toEqual({ unavailable: "timed out" });
    expect(await fetchRunLog(c, "P", T0)).toHaveProperty("unavailable");
    expect(calls).toBe(1);
  });

  it("does not throw when the caller aborts: the run is already over", async () => {
    const c = client(async () => {
      throw new DOMException("aborted", "AbortError");
    });
    expect(await fetchRunLog(c, "P", T0, AbortSignal.abort())).toEqual({
      unavailable: "aborted",
    });
  });

  it("has nothing to add on v12", async () => {
    expect(await fetchRunLog(client(undefined, 12), "P", T0)).toBeUndefined();
  });
});
