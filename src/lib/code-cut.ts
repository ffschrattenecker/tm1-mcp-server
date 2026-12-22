// Line slices of TI code, and cutting a process that is over the response
// limit down to what fits.
import { splitLines } from "./rules-text.js";
import { TI_TABS, type TiTab } from "../schemas/processes.js";

/** Starts the comment left where lines are missing. */
export const CUT_MARK = "# [tm1-mcp-server: lines ";

// Room for the marker line and its codeCut entry.
const CUT_OVERHEAD = 200;
const HINT_OVERHEAD = 400;

const size = (v: unknown): number => JSON.stringify(v).length;

/** The longest run of leading lines whose JSON form fits `maxChars`. */
function linesThatFit(lines: readonly string[], maxChars: number): number {
  let used = 0;
  let n = 0;
  for (const line of lines) {
    used += size(line);
    if (used > maxChars) break;
    n++;
  }
  return n;
}

/**
 * Shorten the code tabs of a tm1_get_process payload until it fits. Small tabs
 * stay whole, large ones share the rest and end in a marker naming the lines
 * left out. Unchanged when it fits, or when the code is not what is too large.
 */
export function cutCode(
  payload: Record<string, unknown>,
  maxChars: number,
): Record<string, unknown> {
  if (size(payload) <= maxChars) return payload;
  const tabs = TI_TABS.filter((t) => typeof payload[t] === "string").sort(
    (a, b) => size(payload[a]) - size(payload[b]),
  );
  const code = tabs.reduce((n, t) => n + size(payload[t]), 0);
  let budget = maxChars - (size(payload) - code) - HINT_OVERHEAD;
  const from = Array.isArray(payload.lineRange)
    ? (payload.lineRange[0] as number)
    : 1;

  const cut: Array<{ tab: TiTab; shown: [number, number]; to: number }> = [];
  const out = { ...payload };
  tabs.forEach((tab, i) => {
    const text = payload[tab] as string;
    const share = Math.floor(budget / (tabs.length - i));
    if (size(text) <= share) {
      budget -= size(text);
      return;
    }
    const lines = splitLines(text);
    const n = linesThatFit(lines, share - CUT_OVERHEAD);
    const last = from + lines.length - 1;
    out[tab] = [
      ...lines.slice(0, n),
      `${CUT_MARK}${from + n}-${last} left out, response limit]`,
    ].join("\n");
    cut.push({ tab, shown: [from, from + n - 1], to: last });
    budget -= size(out[tab]);
  });
  if (cut.length === 0 || cut.every((c) => c.shown[1] < c.shown[0])) {
    return payload;
  }
  return {
    codeCut: cut,
    ...out,
    hint: [
      `The code is over the response limit and was cut. Read the rest with ${cut
        .map((c) => `tabs=['${c.tab}'], lineRange=[${c.shown[1] + 1}, ${c.to}]`)
        .join(" and ")}. Do not write a cut tab back.`,
      ...(typeof payload.hint === "string" ? [payload.hint] : []),
    ].join(" "),
  };
}
