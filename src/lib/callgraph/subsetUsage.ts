// Pure per-process scan classifying how each subset handle is USED in a process's TI.
// Feeds element usage classification (source / write / zero-out / indeterminate).
// NOT a datasource check — the process datasource lives in dsList and is joined at
// query time in traceDataFlow.

import {
  buildProcessEnv,
  resolveExpression,
  type ProcessEnv,
} from "./variableEnv.js";
import {
  matchParen,
  neutralizeLine,
  quotedLiteral,
  normalizeTiSource,
  splitTopLevel,
} from "../ti-lex.js";
import { classifyAccess } from "./callGraph.js";
import { tm1NameEquals, tm1NameKey } from "../tm1-name.js";

interface ViewUsage {
  view?: string | undefined;
  cube?: string | undefined;
  zeroOut: boolean;
}
export interface SubsetUsage {
  subset: string;
  resolved: boolean;
  views: ViewUsage[];
  loopRead: boolean;
  loopWrite: boolean;
  loopZero: boolean;
}

const CALL_RE = /\b([A-Za-z_]\w*)\s*\(/gi;

function resolveArg(
  raw: string | undefined,
  env: ProcessEnv,
): { value?: string; resolved: boolean } {
  if (raw === undefined) return { resolved: false };
  const lit = quotedLiteral(raw);
  if (lit !== null) return { value: lit, resolved: true };
  const b = resolveExpression(raw, env);
  if (b.kind === "literal") return { value: b.value, resolved: true };
  return { resolved: false };
}

export function extractSubsetUsage(
  text: string,
  env?: ProcessEnv,
): Map<string, SubsetUsage> {
  const { text: normalized, lines } = normalizeTiSource(text);
  const baseEnv = env ?? buildProcessEnv(normalized, []);
  const usage = new Map<string, SubsetUsage>();
  const viewToSubsets = new Map<string, string[]>(); // tm1NameKey "cube view" -> subset tm1NameKey keys
  let synth = 0;

  const getBucket = (
    subLc: string,
    subName: string | undefined,
    resolved: boolean,
  ): SubsetUsage => {
    let u = usage.get(subLc);
    if (!u) {
      u = {
        subset: subName ?? "",
        resolved,
        views: [],
        loopRead: false,
        loopWrite: false,
        loopZero: false,
      };
      usage.set(subLc, u);
    }
    if (!resolved) u.resolved = false;
    return u;
  };

  // Process-wide read/write presence (loose loop-body heuristic — see plan note).
  let hasCellRead = false;
  let hasCellWrite = false;
  let hasZeroWrite = false;
  const iteratedSubsets = new Map<string, string>();

  for (const line of lines) {
    const scanLine = neutralizeLine(line);
    let m: RegExpExecArray | null;
    CALL_RE.lastIndex = 0;
    while ((m = CALL_RE.exec(scanLine)) !== null) {
      const fn = m[1]!.toLowerCase();
      const open = m.index + m[0].length - 1;
      const close = matchParen(line, open);
      const args =
        close === -1
          ? []
          : splitTopLevel(line.slice(open + 1, close), ",").filter(
              (a) => a !== "",
            );

      if (fn === "viewsubsetassign") {
        const cube = resolveArg(args[0], baseEnv);
        const view = resolveArg(args[1], baseEnv);
        const sub = resolveArg(args[3], baseEnv);
        const subLc =
          sub.value !== undefined
            ? tm1NameKey(sub.value)
            : `__unresolved_${synth++}`;
        const u = getBucket(subLc, sub.value, sub.resolved && view.resolved);
        u.views.push({ view: view.value, cube: cube.value, zeroOut: false });
        if (view.resolved && cube.value !== undefined) {
          const vk = `${tm1NameKey(cube.value)} ${tm1NameKey(view.value!)}`;
          const arr = viewToSubsets.get(vk) ?? [];
          arr.push(subLc);
          viewToSubsets.set(vk, arr);
        }
      } else if (fn === "viewzeroout") {
        const cube = resolveArg(args[0], baseEnv);
        const view = resolveArg(args[1], baseEnv);
        if (cube.resolved && view.resolved) {
          const vk = `${tm1NameKey(cube.value!)} ${tm1NameKey(view.value!)}`;
          for (const subLc of viewToSubsets.get(vk) ?? []) {
            const u = usage.get(subLc);
            if (u)
              for (const v of u.views) {
                if (
                  v.cube !== undefined &&
                  v.view !== undefined &&
                  tm1NameEquals(v.cube, cube.value!) &&
                  tm1NameEquals(v.view, view.value!)
                )
                  v.zeroOut = true;
              }
          }
        }
      } else if (fn === "subsetgetelementname" || fn === "subsetgetsize") {
        const sub = resolveArg(args[0], baseEnv);
        if (sub.resolved && sub.value !== undefined) {
          const subKey = tm1NameKey(sub.value);
          if (!iteratedSubsets.has(subKey))
            iteratedSubsets.set(subKey, sub.value);
        }
      } else {
        const access = classifyAccess(fn, "process");
        if (access === "read") hasCellRead = true;
        else if (access === "write") {
          hasCellWrite = true;
          if (
            (fn === "cellputn" || fn === "cellincrementn") &&
            isLiteralZero(args[0])
          )
            hasZeroWrite = true;
        }
      }
    }
  }

  // Attribute the process-wide loop read/write to each iterated subset (loose heuristic).
  for (const [subLc, subName] of iteratedSubsets) {
    const u = getBucket(subLc, subName, true);
    if (hasCellRead) u.loopRead = true;
    if (hasCellWrite) u.loopWrite = true;
    if (hasZeroWrite) u.loopZero = true;
  }

  return usage;
}

function isLiteralZero(raw: string | undefined): boolean {
  return raw !== undefined && raw.trim() === "0";
}
