// Helpers for tm1_error_logs: filename parsing, tail/byte truncation, and the
// sibling-log lookup shared by mode='get' and mode='diagnose'.
import { maskSecretValues } from "../../lib/mask-secrets.js";
import type { ServerService } from "../../tm1-client/services/server-service.js";

const TS_RE = /(\d{14})/;

export function tailLines(
  content: string,
  n: number,
): { body: string; truncated: boolean; totalLines: number } {
  const trimmed = content.replace(/[\r\n]+$/, "");
  const lines = trimmed.split(/\r?\n/);
  if (lines.length <= n) {
    return { body: trimmed, truncated: false, totalLines: lines.length };
  }
  return {
    body: lines.slice(-n).join("\n"),
    truncated: true,
    totalLines: lines.length,
  };
}

export function truncateTail(
  content: string,
  maxBytes: number,
): { body: string; truncated: boolean } {
  const totalBytes = Buffer.byteLength(content, "utf8");
  if (totalBytes <= maxBytes) return { body: content, truncated: false };
  return {
    body: Buffer.from(content, "utf8").subarray(-maxBytes).toString("utf8"),
    truncated: true,
  };
}

export function tsFromFilename(filename: string): number | null {
  const m = filename.match(TS_RE);
  if (!m) return null;
  const s = m[1]!;
  const ms = Date.UTC(
    Number(s.slice(0, 4)),
    Number(s.slice(4, 6)) - 1,
    Number(s.slice(6, 8)),
    Number(s.slice(8, 10)),
    Number(s.slice(10, 12)),
    Number(s.slice(12, 14)),
  );
  return Number.isFinite(ms) ? ms : null;
}

export function parseLogName(filename: string): {
  process: string | null;
  ts: string | null;
} {
  const v12 = filename.match(/^ProcessLog_(\d{14})_\d+_(.+)\.jsonl$/i);
  if (v12) return { ts: v12[1]!, process: v12[2]! };
  const modern = filename.match(/^TM1ProcessError_(\d{14})_\d+_(.+)\.log$/i);
  if (modern) {
    const proc = modern[2]!.replace(/_(?=[a-z0-9]*\d)[a-z0-9]{8,}$/, "");
    return { ts: modern[1]!, process: proc };
  }
  const legacy = filename.match(/^(.+)_(\d{8,14})\.log$/i);
  if (legacy) return { ts: legacy[2]!, process: legacy[1]! };
  return { process: null, ts: null };
}

export function formatTs(ts: string | null): string | null {
  if (!ts || ts.length < 8) return null;
  return `${ts.slice(0, 4)}-${ts.slice(4, 6)}-${ts.slice(6, 8)}T${ts.slice(8, 10) || "00"}:${ts.slice(10, 12) || "00"}:${ts.slice(12, 14) || "00"}`;
}

export function spanDays(firstTs: string, lastTs: string): number {
  const toDate = (ts: string) => {
    const iso = formatTs(ts);
    return iso ? new Date(iso) : null;
  };
  const a = toDate(firstTs);
  const b = toDate(lastTs);
  if (!a || !b || Number.isNaN(a.getTime()) || Number.isNaN(b.getTime()))
    return 1;
  return Math.max(1, Math.floor((b.getTime() - a.getTime()) / 86_400_000) + 1);
}

export type RelatedLogEntry =
  | {
      filename: string;
      deltaSec: number;
      totalBytes: number;
      returnedBytes: number;
      truncated: boolean;
      content: string;
    }
  | { filename: string; deltaSec: number; error: string };

export async function fetchRelatedLogs(
  server: Pick<ServerService, "getErrorLogContent">,
  allFiles: ReadonlyArray<{ filename: string }>,
  source: { filename: string; ts: number },
  opts: { windowSec: number; maxFiles: number; maxBytes: number },
): Promise<{ found: number; files: RelatedLogEntry[] }> {
  const windowMs = opts.windowSec * 1000;
  const candidates = allFiles
    .filter((f) => f.filename !== source.filename)
    .map((f) => ({ filename: f.filename, ts: tsFromFilename(f.filename) }))
    .filter((f): f is { filename: string; ts: number } => f.ts !== null)
    .filter((f) => Math.abs(f.ts - source.ts) <= windowMs)
    .sort((a, b) => Math.abs(a.ts - source.ts) - Math.abs(b.ts - source.ts));

  const files = await Promise.all(
    candidates.slice(0, opts.maxFiles).map(async ({ filename, ts }) => {
      const deltaSec = Math.round((ts - source.ts) / 1000);
      try {
        const raw = maskSecretValues(await server.getErrorLogContent(filename));
        const { body, truncated } = truncateTail(raw, opts.maxBytes);
        return {
          filename,
          deltaSec,
          totalBytes: Buffer.byteLength(raw, "utf8"),
          returnedBytes: Buffer.byteLength(body, "utf8"),
          truncated,
          content: body,
        };
      } catch (e) {
        return {
          filename,
          deltaSec,
          error: maskSecretValues((e as Error).message),
        };
      }
    }),
  );
  return { found: candidates.length, files };
}
