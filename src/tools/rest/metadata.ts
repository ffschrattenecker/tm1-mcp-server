// The server's own OData schema ($metadata), for the two moments a caller of
// tm1_rest_read needs it: before a request (path `$metadata/<Type>`), and after
// TM1 refused one over a name or option that does not exist.
import { TM1Error, TM1ErrorCode } from "../../types.js";
import type { TM1Client } from "../../tm1-client.js";
import type { ParsedPath } from "./guard.js";

const FETCH_TIMEOUT_MS = 10_000;

export interface TypeInfo {
  name: string;
  base?: string;
  /** Property name → type name; `[]` marks a collection. */
  properties: Record<string, string>;
  navigation: Record<string, string>;
}

export interface Schema {
  /** Lowercased type name → entity or complex type. */
  types: Map<string, TypeInfo>;
  enums: Map<string, string[]>;
  /** Prefix for its type names, e.g. `tm1` in `tm1.ElementType`. */
  alias: string;
  /** Lowercased root collection or singleton → its name and type. */
  roots: Map<string, { name: string; type: string }>;
}

const attr = (tag: string, name: string): string | undefined =>
  new RegExp(`\\b${name}="([^"]*)"`).exec(tag)?.[1];

/** `Collection(tm1.Element)` → `Element[]`, `Edm.String` → `String`. */
function typeName(raw: string): string {
  const inner = /^Collection\((.+)\)$/.exec(raw)?.[1];
  const last = (inner ?? raw).split(".").pop()!;
  return inner === undefined ? last : `${last}[]`;
}

export const bare = (type: string): string =>
  type.replace(/\[\]$/, "").toLowerCase();

export function parseMetadata(xml: string): Schema {
  const schema: Schema = {
    types: new Map(),
    enums: new Map(),
    alias: attr(/<Schema\s[^>]*>/.exec(xml)?.[0] ?? "", "Alias") ?? "tm1",
    roots: new Map(),
  };
  for (const m of xml.matchAll(
    /<(EntityType|ComplexType|EnumType)\s([^>]*?)(?:\/>|>([\s\S]*?)<\/\1>)/g,
  )) {
    const name = attr(m[2]!, "Name");
    if (name === undefined) continue;
    const body = m[3] ?? "";
    if (m[1] === "EnumType") {
      schema.enums.set(
        name,
        [...body.matchAll(/<Member\s([^>]*)>/g)].flatMap(
          (x) => attr(x[1]!, "Name") ?? [],
        ),
      );
      continue;
    }
    const base = attr(m[2]!, "BaseType");
    const type: TypeInfo = {
      name,
      ...(base !== undefined ? { base: typeName(base) } : {}),
      properties: {},
      navigation: {},
    };
    for (const p of body.matchAll(/<(Navigation)?Property\s([^>]*)>/g)) {
      const prop = attr(p[2]!, "Name");
      if (prop === undefined) continue;
      (p[1] ? type.navigation : type.properties)[prop] = typeName(
        attr(p[2]!, "Type") ?? "",
      );
    }
    schema.types.set(name.toLowerCase(), type);
  }
  for (const m of xml.matchAll(/<(?:EntitySet|Singleton)\s([^>]*)>/g)) {
    const name = attr(m[1]!, "Name");
    const type = attr(m[1]!, "EntityType") ?? attr(m[1]!, "Type");
    if (name !== undefined && type !== undefined) {
      schema.roots.set(name.toLowerCase(), { name, type: typeName(type) });
    }
  }
  return schema;
}

/** A type by its own name or that of its collection, inherited members included. */
export function resolveType(
  schema: Schema,
  name: string,
): TypeInfo | undefined {
  const key = name.toLowerCase();
  const own =
    schema.types.get(key) ??
    schema.types.get(bare(schema.roots.get(key)?.type ?? ""));
  if (!own) return undefined;
  const merged: TypeInfo = { ...own };
  const seen = new Set([own.name]);
  let base = own.base;
  while (base !== undefined && !seen.has(base)) {
    seen.add(base);
    const parent = schema.types.get(base.toLowerCase());
    if (!parent) break;
    merged.properties = { ...parent.properties, ...merged.properties };
    merged.navigation = { ...parent.navigation, ...merged.navigation };
    base = parent.base;
  }
  return merged;
}

const SCHEMAS = new WeakMap<TM1Client, Promise<Schema>>();

export function loadSchema(
  client: TM1Client,
  signal?: AbortSignal,
): Promise<Schema> {
  const cached = SCHEMAS.get(client);
  if (cached) return cached;
  const loading = client.rest
    .get("$metadata", { signal, timeoutMs: FETCH_TIMEOUT_MS })
    .then((body) => {
      const schema = parseMetadata(body.kind === "text" ? body.text : "");
      if (schema.types.size === 0) {
        throw new TM1Error({
          code: TM1ErrorCode.TM1_ERROR,
          message: "TM1 returned no usable $metadata document.",
        });
      }
      return schema;
    });
  SCHEMAS.set(client, loading);
  loading.catch(() => SCHEMAS.delete(client));
  return loading;
}

/** The type asked for by a `$metadata/<Type>` path, or undefined. */
export function metadataTypeOf(path: string): string | undefined {
  return /^\/?\$metadata\/(\w+)\/?$/.exec(path.trim())?.[1];
}

/** Properties, navigation properties and enum values of one type. */
export async function describeType(
  client: TM1Client,
  name: string,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const schema = await loadSchema(client, signal);
  const type = resolveType(schema, name);
  if (!type) {
    throw new TM1Error({
      code: TM1ErrorCode.NOT_FOUND,
      message: `The TM1 REST API has no type or collection '${name}'.`,
      hint: `Root collections: ${rootNames(schema)}. Types: ${[...schema.types.values()].map((t) => t.name).join(", ")}.`,
    });
  }
  const enums = Object.fromEntries(
    Object.values(type.properties).flatMap((t) => {
      const values = schema.enums.get(t.replace(/\[\]$/, ""));
      return values ? [[t.replace(/\[\]$/, ""), values]] : [];
    }),
  );
  return {
    type: type.name,
    properties: type.properties,
    navigation: type.navigation,
    ...(Object.keys(enums).length > 0 ? { enums } : {}),
    hint: "properties go in $select/$filter, navigation in $expand or as the next path segment.",
  };
}

const rootNames = (schema: Schema): string =>
  [...schema.roots.values()].map((r) => r.name).join(", ");

/** The type a path addresses, following navigation properties from the root. */
export function typeAtPath(
  schema: Schema,
  parsed: ParsedPath,
): TypeInfo | undefined {
  const [first, ...rest] = parsed.segments;
  let type = first && resolveType(schema, first.name);
  for (const segment of rest) {
    if (!type) return undefined;
    const members = { ...type.properties, ...type.navigation };
    const next = Object.entries(members).find(
      ([name]) => name.toLowerCase() === segment.name,
    )?.[1];
    type = next === undefined ? undefined : resolveType(schema, bare(next));
  }
  return type;
}

/**
 * What to change about a refused read, from the server's schema. Undefined when
 * the refusal is not about the request's shape (an object that does not exist,
 * a missing right) or the schema cannot be read.
 */
export async function readErrorHint(
  client: TM1Client,
  err: unknown,
  parsed: ParsedPath,
  signal?: AbortSignal,
): Promise<string | undefined> {
  if (
    !(err instanceof TM1Error) ||
    (err.httpStatus !== 400 && err.httpStatus !== 404) ||
    /can not be found in collection/i.test(err.message)
  ) {
    return undefined;
  }
  let schema: Schema;
  try {
    schema = await loadSchema(client, signal);
  } catch {
    return undefined;
  }

  const named = /\btype '?\\*"?'?(?:[\w.]*\.)?(\w+)/i.exec(err.message)?.[1];
  if (named === "EntityContainer") {
    return `Root collections: ${rootNames(schema)}.`;
  }
  const type =
    (named === undefined ? undefined : resolveType(schema, named)) ??
    typeAtPath(schema, parsed);
  if (!type) return undefined;

  const hints: string[] = [];
  if (/for \$expand query option/i.test(err.message)) {
    const complex = Object.entries(type.properties)
      .filter(([, t]) => schema.types.has(bare(t)))
      .map(([name]) => name);
    if (complex.length > 0) {
      hints.push(
        `${complex.join(", ")} ${complex.length > 1 ? "are properties" : "is a property"}, not navigation: put it in $select (e.g. $select=Name,${complex[0]}), not in $expand.`,
      );
    }
  }
  if (/\$filter/.test(err.message)) {
    if (/\sin\s*\(/i.test(parsed.query)) {
      hints.push("There is no 'in' operator: use Name eq 'a' or Name eq 'b'.");
    }
    if (/Attributes\//.test(parsed.query)) {
      hints.push(
        "An attribute whose name has spaces or special characters cannot be used in $filter: read $select=Name,Attributes and filter the result, or use tm1_execute_mdx_set.",
      );
    }
  }
  const nav = Object.entries(type.navigation).map(([n, t]) => `${n}: ${t}`);
  hints.push(
    `${type.name} has properties ${Object.keys(type.properties).join(", ") || "(none)"}` +
      (nav.length > 0 ? `; navigation ${nav.join(", ")}` : "") +
      `. Details: tm1_rest_read $metadata/${type.name}.`,
  );
  return hints.join(" ");
}
