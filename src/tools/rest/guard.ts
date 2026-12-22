// Path normalization and secret-masking classification for tm1_rest_read /
// tm1_rest_write. Pure: no I/O, no client.
//
// Validates that caller-supplied paths are plain relative OData paths (no
// absolute URLs, traversal, control characters, or double-encoding), keeps
// tm1_rest_read strictly read-only, and flags secret/TI-code paths so
// ./shape.ts masks sensitive values in the response.
import { isSecretName } from "../../lib/mask-secrets.js";
import { TM1Error, TM1ErrorCode } from "../../types.js";

export type WriteMethod = "POST" | "PATCH" | "PUT" | "DELETE";
type RestMethod = "GET" | WriteMethod;

/** One path segment, e.g. `Elements('a/b')` or `tm1.Compile`. */
interface Segment {
  /** Lowercased, trimmed name before any `(`, e.g. `elements`, `tm1.compile`. */
  name: string;
  /** Last dotted component of `name`: the operation name without namespace. */
  op: string;
  /** Decoded key: quotes stripped, `''` unescaped. Numeric keys stay strings. */
  key?: string;
}

export interface ParsedPath {
  /** What gets sent, relative to /api/v1/ (raw, leading `/` dropped). */
  send: string;
  segments: Segment[];
  /** Decoded query string without the `?`, "" when there is none. */
  query: string;
}

export interface RestPlan {
  method: RestMethod;
  /** Path relative to /api/v1/, safe to hand to RestService. */
  path: string;
  body?: unknown;
  /** The response may be bare TI code: mask it as code (see ./shape.ts). */
  maskCode?: boolean;
  /**
   * The path names a secret property (`DataSource/password`): the response
   * is the bare secret, with no secret-named key around it (see ./shape.ts).
   */
  maskSecret?: boolean;
}

function invalid(message: string, hint: string): TM1Error {
  return new TM1Error({ code: TM1ErrorCode.VALIDATION_ERROR, message, hint });
}

function refuse(message: string, hint: string): TM1Error {
  return new TM1Error({
    code: TM1ErrorCode.UNSUPPORTED_OPERATION,
    message: `${message} Nothing was sent.`,
    hint,
  });
}

// Strict: a `%` that starts no valid escape is refused, since TM1 would
// reject it too and the caller should send `%25`.
function decodeOnce(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    throw invalid(
      "Path has a malformed percent-escape.",
      "Encode a literal '%' as %25.",
    );
  }
}

function decodePath(raw: string): string {
  const path = decodeOnce(raw);
  if (/%[0-9a-f]{2}/i.test(path)) {
    throw invalid(
      "Path is percent-encoded more than once.",
      "Send the path encoded once (or not at all); a literal '%' in a name is %25.",
    );
  }
  return path;
}

// Split on `/` outside quotes and parentheses: `Elements('a/b')` is one
// segment. `''` inside a quoted key toggles out and straight back in.
function splitSegments(path: string): string[] {
  const out: string[] = [];
  let cur = "";
  let inQuote = false;
  let depth = 0;
  for (const ch of path) {
    if (ch === "'") inQuote = !inQuote;
    else if (!inQuote && ch === "(") depth++;
    else if (!inQuote && ch === ")") depth--;
    if (depth < 0) break;
    if (ch === "/" && !inQuote && depth === 0) {
      out.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (inQuote || depth !== 0) {
    throw invalid(
      "Path has an unclosed quote or parenthesis.",
      "OData keys use single quotes with '' for a literal quote, e.g. Cubes('My''Cube').",
    );
  }
  out.push(cur);
  return out;
}

function unquoteKey(raw: string): string {
  return raw.startsWith("'") && raw.endsWith("'") && raw.length >= 2
    ? raw.slice(1, -1).replace(/''/g, "'")
    : raw;
}

function parseSegment(seg: string): Segment {
  if (seg === "") {
    throw invalid(
      "Path has an empty segment (//).",
      "Drop the extra slash, e.g. Cubes('Sales')/Dimensions.",
    );
  }
  const m = /^([^(]+)\(([\s\S]*)\)$/.exec(seg);
  if (!m && seg.includes("(")) {
    throw invalid(
      `Malformed path segment "${seg}".`,
      "Keys go in parentheses at the end of a segment: Cubes('Name').",
    );
  }
  const name = (m ? m[1]! : seg).trim().toLowerCase();
  if (!/^[a-z0-9_.$]+$/.test(name)) {
    throw invalid(
      `Path segment name "${name}" has characters no TM1 entity set or action uses.`,
      "Segment names are ASCII letters, digits, '_', '.' and '$'; object names go in keys: Cubes('My Cube').",
    );
  }
  const op = name.slice(name.lastIndexOf(".") + 1);
  return m ? { name, op, key: unquoteKey(m[2]!.trim()) } : { name, op };
}

/**
 * Normalize and tokenize a caller-supplied path. Throws VALIDATION_ERROR for
 * anything that is not a plain relative OData path.
 */
export function parsePath(raw: string): ParsedPath {
  let send = raw.trim();
  if (send === "") {
    throw invalid("path is empty.", "Pass a path such as Cubes?$select=Name.");
  }
  if (send.includes("#")) {
    throw invalid("Path contains '#'.", "Encode a '#' inside a name as %23.");
  }
  if (send.startsWith("/")) send = send.slice(1);
  send = send.replace(/^api\/v1\//i, "");

  const qAt = send.indexOf("?");
  const rawPath = qAt === -1 ? send : send.slice(0, qAt);
  const rawQuery = qAt === -1 ? "" : send.slice(qAt + 1);
  if (/%2f/i.test(rawPath)) {
    throw invalid(
      "Path contains an encoded slash (%2F).",
      "Use literal '/' between OData segments.",
    );
  }
  const path = decodePath(rawPath);
  const query = decodeOnce(rawQuery);
  const whole = `${path}?${query}`;

  if (/^[a-z][a-z0-9+.-]*:/i.test(path) || path.startsWith("/")) {
    throw invalid(
      "path must be relative to /api/v1/, not an absolute URL.",
      "Pass e.g. Dimensions('Region')/Hierarchies('Region')/Elements?$top=50.",
    );
  }
  if (/^api\//i.test(path)) {
    throw invalid(
      "path must be relative to /api/v1/.",
      "Pass e.g. Cubes?$select=Name, not /api/v1/Cubes.",
    );
  }
  if (/[\p{Cc}\p{Cf}]/u.test(whole)) {
    throw invalid(
      "Path contains control or invisible formatting characters.",
      "Remove them; TM1 object names do not contain any.",
    );
  }
  if (whole.includes("\\")) {
    throw invalid("Path contains a backslash.", "Use '/' between segments.");
  }
  if (path.includes("..")) {
    throw invalid(
      "Path contains '..'.",
      "Address the object directly; relative segments are not allowed.",
    );
  }

  const parts = splitSegments(path.endsWith("/") ? path.slice(0, -1) : path);
  return { send, segments: parts.map(parseSegment), query };
}

const has = (p: ParsedPath, pred: (s: Segment) => boolean): boolean =>
  p.segments.some(pred);

function isCompile(p: ParsedPath): boolean {
  const [a, b] = p.segments;
  return (
    p.segments.length === 2 &&
    a!.name === "processes" &&
    a!.key !== undefined &&
    b!.name === "tm1.compile" &&
    b!.key === undefined
  );
}

function isStorageOrder(p: ParsedPath): boolean {
  const [a, b] = p.segments;
  return (
    p.segments.length === 2 &&
    a!.name === "cubes" &&
    a!.key !== undefined &&
    b!.op === "dimensionsstorageorder"
  );
}

const namesSecret = (p: ParsedPath): boolean =>
  has(p, (s) => isSecretName(s.op));

function withMasks(plan: RestPlan, p: ParsedPath, code: boolean): RestPlan {
  return {
    ...plan,
    ...(code ? { maskCode: true } : {}),
    ...(namesSecret(p) ? { maskSecret: true } : {}),
  };
}

function parseBody(body: unknown): unknown {
  if (typeof body !== "string") return body;
  try {
    return JSON.parse(body) as unknown;
  } catch {
    throw invalid(
      "body is a string that is not valid JSON.",
      'Pass body as a JSON object, e.g. { "Active": true }.',
    );
  }
}

/**
 * Plan a tm1_rest_read call. GET for everything except the read-only POST
 * `Processes('P')/tm1.Compile`. Mutating actions and `$batch` are refused
 * because tm1_rest_read is exposed in readonly mode.
 */
export function planRead(rawPath: string): RestPlan {
  const p = parsePath(rawPath);
  if (has(p, (s) => s.name === "$batch")) {
    throw refuse(
      "$batch is not allowed on tm1_rest_read.",
      "Use tm1_rest_write for $batch requests.",
    );
  }
  if (has(p, (s) => s.name === "$entity")) {
    throw refuse(
      "$entity indirection is not allowed on tm1_rest_read.",
      "Address the target entity directly instead of via $entity?$id=....",
    );
  }
  if (isCompile(p)) {
    if (p.query !== "") {
      throw invalid(
        "tm1.Compile takes no query options.",
        "Pass exactly Processes('Name')/tm1.Compile.",
      );
    }
    return { method: "POST", path: p.send };
  }
  const code = has(
    p,
    (s) => s.name.startsWith("process") || s.name.endsWith("procedure"),
  );
  if (isStorageOrder(p)) return { method: "GET", path: p.send };
  const action = p.segments.find((s) => s.name.includes("."));
  if (action) {
    throw refuse(
      `tm1_rest_read only reads; ${action.name} is an action.`,
      "Use tm1_rest_write for actions (the only read-only one here is Processes('P')/tm1.Compile).",
    );
  }
  return withMasks({ method: "GET", path: p.send }, p, code);
}

/**
 * Plan a tm1_rest_write call: validates the relative path and JSON body,
 * and flags secret paths for response masking.
 */
export function planWrite(
  method: WriteMethod,
  rawPath: string,
  rawBody?: unknown,
): RestPlan {
  const p = parsePath(rawPath);
  const body = parseBody(rawBody);
  if (method === "DELETE" && body !== undefined) {
    throw invalid("DELETE takes no body.", "Drop body.");
  }
  return withMasks(
    body === undefined
      ? { method, path: p.send }
      : { method, path: p.send, body },
    p,
    false,
  );
}
