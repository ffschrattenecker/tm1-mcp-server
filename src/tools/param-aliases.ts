// Common guesses for a parameter name, resolved to the tool's own name for it.
//
// Models reach for `name` or `query` before they have read the schema. The
// rejection names the accepted parameters, but costs a round trip. A guess is
// renamed only when it can mean exactly one parameter the tool accepts and that
// parameter was not passed as well; anything else is still rejected.

const NAME_TARGETS = [
  "processName",
  "cubeName",
  "dimensionName",
  "choreName",
  "viewName",
  "sandboxName",
  "fileName",
  "filename",
];

const SEARCH_TARGETS = ["searchTerm", "pattern", "search"];

const ALIASES: Readonly<Record<string, readonly string[]>> = {
  name: NAME_TARGETS,
  process: ["processName"],
  cube: ["cubeName"],
  dimension: ["dimensionName"],
  hierarchy: ["hierarchyName"],
  chore: ["choreName"],
  view: ["viewName"],
  sandbox: ["sandboxName"],
  query: [...SEARCH_TARGETS, "mdx"],
  searchTerm: SEARCH_TARGETS,
  pattern: SEARCH_TARGETS,
  search: SEARCH_TARGETS,
};

function camelCase(key: string): string {
  return key.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());
}

function targetOf(
  key: string,
  accepted: ReadonlySet<string>,
): string | undefined {
  const camel = camelCase(key);
  if (accepted.has(camel)) return camel;
  if (!Object.hasOwn(ALIASES, camel)) return undefined;
  const hits = ALIASES[camel]!.filter((t) => accepted.has(t));
  return hits.length === 1 ? hits[0] : undefined;
}

/** `args` with unambiguous aliases renamed; the same object when none apply. */
export function resolveParamAliases(
  args: unknown,
  accepted: ReadonlySet<string>,
): unknown {
  if (args === null || typeof args !== "object" || Array.isArray(args)) {
    return args;
  }
  const given = args as Record<string, unknown>;
  const renamed = new Map<string, string>();
  const claimed = new Set<string>();
  for (const key of Object.keys(given)) {
    if (accepted.has(key)) continue;
    const target = targetOf(key, accepted);
    if (target === undefined) continue;
    // Two spellings of one parameter: which value counts is a guess.
    if (Object.hasOwn(given, target) || claimed.has(target)) return args;
    renamed.set(key, target);
    claimed.add(target);
  }
  if (renamed.size === 0) return args;
  return Object.fromEntries(
    Object.entries(given).map(([k, v]) => [renamed.get(k) ?? k, v]),
  );
}
