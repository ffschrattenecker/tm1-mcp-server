// What to change about a refused MDX. TM1 names the member it did not find but
// not the dimension, and points at a syntax error without saying that the
// function before it does not exist.
import { TM1Error } from "../../types.js";
import type { TM1Client } from "../../tm1-client.js";
import { escapeMdxName } from "../../lib/mdx.js";
import { tm1NameEquals, tm1NameKey } from "../../lib/tm1-name.js";
import { odataKey } from "../../tm1-client/services/odata-page.js";

const BUDGET_MS = 5_000;
const MAX_CHECKED = 5;
const MAX_NAMES = 5;

const BRACKETED = String.raw`\[(?:[^\]]|\]\])*\]`;
// A string literal is matched first, so brackets inside it are not references.
const REFERENCE = new RegExp(
  String.raw`"(?:[^"]|"")*"|${BRACKETED}(?:\s*\.\s*${BRACKETED})*`,
  "g",
);

const unbracket = (s: string): string => s.slice(1, -1).replace(/\]\]/g, "]");

const MEMBER_MISSING = /"(.+)"\s*:\s*member not found/;

interface Place {
  dimension: string;
  hierarchy: string;
}

const label = (p: Place): string =>
  tm1NameEquals(p.dimension, p.hierarchy)
    ? `dimension '${p.dimension}'`
    : `hierarchy '${p.dimension}:${p.hierarchy}'`;

/** The hierarchies in which the query looks for a member of this name. */
export function placesOf(mdx: string, member: string): Place[] {
  const places = new Map<string, Place>();
  for (const [ref] of mdx.matchAll(REFERENCE)) {
    if (ref.startsWith('"')) continue;
    const parts = (ref.match(new RegExp(BRACKETED, "g")) ?? []).map(unbracket);
    if (parts.length < 2 || !tm1NameEquals(parts.at(-1)!, member)) continue;
    const dimension = parts[0]!;
    const hierarchy = parts.length > 2 ? parts[1]! : dimension;
    places.set(`${tm1NameKey(dimension)}\n${tm1NameKey(hierarchy)}`, {
      dimension,
      hierarchy,
    });
  }
  return [...places.values()];
}

async function isMissing(
  client: TM1Client,
  place: Place,
  member: string,
  signal: AbortSignal,
): Promise<boolean> {
  const ref = [place.dimension, place.hierarchy, member]
    .map((n) => `[${escapeMdxName(n)}]`)
    .join(".");
  try {
    await client.cells.executeMdxSet(`{${ref}}`, {
      top: 1,
      request: { signal },
    });
    return false;
  } catch (err) {
    if (err instanceof TM1Error && MEMBER_MISSING.test(err.message))
      return true;
    throw err;
  }
}

/** Names to use instead: similar ones, else the hierarchy's top elements. */
async function alternatives(
  client: TM1Client,
  place: Place,
  member: string,
  signal: AbortSignal,
): Promise<string> {
  const { elements } = await client.elements.searchElements(
    place.dimension,
    place.hierarchy,
    member,
    MAX_NAMES,
  );
  if (elements.length > 0) {
    return ` Similar: ${elements.map((e) => e.name).join(", ")}.`;
  }
  const body = await client.rest.get(
    `Dimensions('${odataKey(place.dimension)}')/Hierarchies('${odataKey(place.hierarchy)}')/Elements?$select=Name&$filter=not Parents/any()&$orderby=Level desc,Index&$top=${MAX_NAMES}`,
    { signal },
  );
  const roots =
    body.kind === "json"
      ? ((body.json as { value?: Array<{ Name: string }> }).value ?? [])
      : [];
  return roots.length > 0
    ? ` Its top elements: ${roots.map((r) => r.Name).join(", ")}.`
    : "";
}

async function missingMemberHint(
  client: TM1Client,
  mdx: string,
  member: string,
  signal: AbortSignal,
): Promise<string | undefined> {
  const places = placesOf(mdx, member);
  if (places.length === 0) return undefined;
  const search = "Find the name with tm1_search_elements.";
  const unsure = `'${member}' is looked up in ${places.map(label).join(", ")}; at least one of them does not have it. ${search}`;
  try {
    let missing = places;
    if (places.length > 1) {
      if (places.length > MAX_CHECKED) return unsure;
      missing = [];
      for (const place of places) {
        if (await isMissing(client, place, member, signal)) missing.push(place);
      }
      if (missing.length === 0) return unsure;
    }
    const lines: string[] = [];
    for (const place of missing) {
      const names = await alternatives(client, place, member, signal).catch(
        () => "",
      );
      lines.push(`'${member}' does not exist in ${label(place)}.${names}`);
    }
    return `${lines.join(" ")} ${search}`;
  } catch {
    return unsure;
  }
}

async function cubeDimensionsHint(
  client: TM1Client,
  mdx: string,
): Promise<string | undefined> {
  const from = new RegExp(String.raw`\bFROM\s+(${BRACKETED})`, "i").exec(mdx);
  if (!from) return undefined;
  const cube = unbracket(from[1]!);
  const dimensions = await client.cubes.getDimensionNames(cube);
  return `Cube '${cube}' has the dimensions ${dimensions.join(", ")}. Write members as [Dimension].[Member].`;
}

async function hintFor(
  client: TM1Client,
  mdx: string,
  message: string,
  signal: AbortSignal,
): Promise<string | undefined> {
  const position = /character position (\d+)/.exec(message)?.[1];
  if (position !== undefined) {
    return /\bABS\s*\(\s*$/i.test(mdx.slice(0, Number(position)))
      ? "TM1 MDX has no ABS function. Test both signs instead: ([Dim].[Member]) > 5 OR ([Dim].[Member]) < -5."
      : undefined;
  }
  const member = MEMBER_MISSING.exec(message)?.[1];
  if (member !== undefined) {
    return missingMemberHint(client, mdx, member, signal);
  }
  return /object not found|Dimension not in cube|Cannot resolve dimension/i.test(
    message,
  )
    ? cubeDimensionsHint(client, mdx)
    : undefined;
}

/**
 * Await an MDX call; when TM1 refuses the query and the reason can be worked
 * out, put it into the error's hint. The extra reads take 5s at most.
 */
export async function withMdxHint<T>(
  call: Promise<T>,
  client: TM1Client,
  mdx: string,
  signal?: AbortSignal,
): Promise<T> {
  try {
    return await call;
  } catch (err) {
    if (
      err instanceof TM1Error &&
      err.httpStatus === 400 &&
      err.hintOverride === undefined
    ) {
      const budget = AbortSignal.timeout(BUDGET_MS);
      const limit = signal ? AbortSignal.any([signal, budget]) : budget;
      const expired = new Promise<undefined>((resolve) => {
        limit.addEventListener("abort", () => resolve(undefined), {
          once: true,
        });
      });
      const hint = hintFor(client, mdx, err.message, limit).catch(
        () => undefined,
      );
      err.hintOverride = await Promise.race([hint, expired]);
    }
    throw err;
  }
}
