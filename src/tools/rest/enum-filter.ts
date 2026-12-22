// TM1 accepts an enum property compared with a plain string
// (`Type eq 'Consolidated'`) and matches nothing, without an error (seen on
// 11.8). The literal needs its type: `Type eq tm1.ElementType'Consolidated'`.
// This adds the type from the server's own schema, so the empty answer of a
// tm1_rest_read filter means "none".
import { TM1Error, TM1ErrorCode } from "../../types.js";
import type { ParsedPath } from "./guard.js";
import {
  bare,
  resolveType,
  typeAtPath,
  type Schema,
  type TypeInfo,
} from "./metadata.js";

const COMPARED = /([\w./]+)\s+(?:eq|ne)\s+$/;

/** False when no property other than Name is compared with a string. */
export function mayCompareEnum(query: string): boolean {
  return [...query.matchAll(/(\w+)\s+(?:eq|ne)\s+'/g)].some(
    (m) => m[1] !== "Name",
  );
}

const memberType = (type: TypeInfo, name: string): string | undefined =>
  type.properties[name] ?? type.navigation[name];

/** The type behind a property path; a leading lambda variable is skipped. */
function follow(
  schema: Schema,
  from: TypeInfo | undefined,
  segments: string[],
): TypeInfo | undefined {
  let type = from;
  segments.forEach((segment, i) => {
    if (!type) return;
    if (segment.includes(".")) {
      type = resolveType(schema, segment.split(".").pop()!);
      return;
    }
    const next = memberType(type, segment);
    if (next !== undefined) type = resolveType(schema, bare(next));
    else if (i > 0 || segments.length === 1) type = undefined;
  });
  return type;
}

/** The type that names inside `word(` belong to. */
function typeInside(
  schema: Schema,
  type: TypeInfo | undefined,
  word: string | undefined,
): TypeInfo | undefined {
  if (word === undefined || /^(?:and|or|not)$/.test(word)) return type;
  const segments = word.split("/");
  if (/^(?:any|all)$/.test(segments.at(-1)!)) segments.pop();
  return follow(schema, type, segments);
}

function enumOf(
  schema: Schema,
  type: TypeInfo | undefined,
  path: string,
): { name: string; values: string[] } | undefined {
  const segments = path.split("/");
  const property = segments.pop()!;
  // `e/Type` inside a lambda: `e` is the element itself.
  const owner =
    segments.length === 1 &&
    type &&
    memberType(type, segments[0]!) === undefined
      ? type
      : follow(schema, type, segments);
  const name = owner?.properties[property];
  const values = name === undefined ? undefined : schema.enums.get(name);
  return values && { name: name!, values };
}

/**
 * The path to send, with every string compared to an enum property typed.
 * Throws for a value the enum does not have: TM1 would answer it with nothing.
 */
export function typeEnumLiterals(schema: Schema, parsed: ParsedPath): string {
  const at = parsed.send.indexOf("?");
  if (at === -1) return parsed.send;
  // One unit per decoded character, so the rest of the query goes out exactly
  // as it was encoded.
  const units =
    parsed.send
      .slice(at + 1)
      .match(/%[0-7][0-9a-f]|%[c-f][0-9a-f](?:%[89ab][0-9a-f])+|[\s\S]/giu) ??
    [];
  const chars = units.map((u) => (u.length > 2 ? decodeURIComponent(u) : u));

  const segments = parsed.segments.filter((s) => s.name !== "$count");
  const scopes = [typeAtPath(schema, { ...parsed, segments })];
  let seen = "";
  let out = "";
  for (let i = 0; i < units.length; i++) {
    const ch = chars[i]!;
    if (ch !== "'") {
      if (ch === "(") {
        const word = /([\w./]+)$/.exec(seen)?.[1];
        scopes.push(typeInside(schema, scopes.at(-1), word));
      } else if (ch === ")" && scopes.length > 1) {
        scopes.pop();
      }
      seen += ch;
      out += units[i]!;
      continue;
    }
    let end = i + 1;
    while (end < chars.length) {
      if (chars[end] !== "'") end++;
      else if (chars[end + 1] === "'") end += 2;
      else break;
    }
    const compared = COMPARED.exec(seen)?.[1];
    const type =
      compared === undefined
        ? undefined
        : enumOf(schema, scopes.at(-1), compared);
    if (type) {
      const given = chars.slice(i + 1, end).join("");
      const value = type.values.find(
        (v) => v.toLowerCase() === given.toLowerCase(),
      );
      if (value === undefined) {
        throw new TM1Error({
          code: TM1ErrorCode.VALIDATION_ERROR,
          message: `'${given}' is not a value of ${type.name}, so the filter on ${compared} would match nothing.`,
          hint: `${type.name} values: ${type.values.join(", ")}.`,
        });
      }
      out += `${schema.alias}.${type.name}'${value}'`;
    } else {
      out += units.slice(i, end + 1).join("");
    }
    seen += "''";
    i = end;
  }
  return parsed.send.slice(0, at + 1) + out;
}
