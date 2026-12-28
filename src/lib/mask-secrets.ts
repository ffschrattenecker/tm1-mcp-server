import { z } from "zod";

// Credential redaction helpers shared by call-graph analysis and code search.
//
// Param-name regex: matches typical credential identifiers (case-insensitive).
// Kept conservative — false positives turn legitimate parameter values into
// "***" in audit reports, so we err on the side of obvious credential names.
export const SECRET_NAME_RE =
  /pass(?:wd|word)?|pwd|secret|token|api[_-]?key|(?:private|signing|encryption|access|ssl|tls|license|master)[_-]?key$|^key$|credential|auth/i;

export const MASK = "***";

// `maskSecrets` param text shared by every TI tool that takes it.
export const MASK_SECRETS_DESCRIPTION =
  "Redact credential literals to '***': the password arg of ODBCOpen() and quoted values assigned to credential-named identifiers (pPwd, sToken, …). Set false only when explicitly auditing credentials.";

// The `maskSecrets` input field. Each tool passes its own description, so the
// text the schema publishes stays exactly what the tool documents.
export function maskSecretsInput(description: string) {
  return z.boolean().optional().default(true).describe(description);
}

export function isSecretName(name: string): boolean {
  return SECRET_NAME_RE.test(name);
}

// Credential pair inside a connection string: `PWD=secret;`, `UID=admin;`.
//
// The value alternation is grammar-aware, and that is the whole point. ODBC
// lets a value be brace-quoted precisely so it may contain the delimiter:
// `PWD={abc;def};`. A plain `[^;]+` stops at the first inner `;`, masks `{abc`
// and leaves `def};` sitting in the output as cleartext — a partial leak that
// looks masked. Brace form is therefore matched FIRST and consumed whole.
//
// Both branches are single linear quantifiers over a negated class, so there is
// no nested backtracking to exploit.
const CONN_CREDENTIAL_RE =
  /\b(pwd|password|uid|user\s*id)(\s*=\s*)(\{[^}]{0,1024}\}|[^;'"\r\n]*)/gi;

// Request headers a server or gateway echoes in an error, as header lines or
// as JSON (`"cookie":"a=b"`, `["Cookie","a=b"]`, also escaped once more).
const HEADER_SEP = String.raw`["'\\\s:,[]{1,12}`;
const AUTH_HEADER_RE = new RegExp(
  String.raw`\b(Authorization${HEADER_SEP}(?:Bearer|Basic|CAMNamespace|CAMPassport)\s+)[^\s"'\\,;]+`,
  "gi",
);
// Every cookie value: behind a gateway the session is not only TM1SessionId.
const COOKIE_HEADER_RE = new RegExp(
  String.raw`\b((?:Set-)?Cookie${HEADER_SEP})([^\r\n"'\\]+)`,
  "gi",
);
// The session cookies by name, wherever they turn up. `paSession` is also a
// plausible TI variable, so `paSession = 'x'` stays: only a JSON key or a long
// unquoted value right after the "=" counts.
const SESSION_COOKIE_RE =
  /\b(TM1SessionId(?:_[^\s=;:"'\\]*)?["'\\]*\s*[:=]\s*["'\\]*|paSession(?:["'\\]{1,8}\s*:\s*["'\\]*|=(?=[^\s;,"'\\]{16})))[^\s;,"'\\}\]]+/gi;

// `https://user:password@host`. The scheme is bounded: unbounded, every letter
// of a long word starts a scan to its end.
const URL_USERINFO_RE =
  /\b([a-z][a-z0-9+.-]{0,31}:\/\/[^/\s:@]*:)([^/\s@]+)(@)/gi;

// `?access_token=…` in a URL inside code.
const URL_TOKEN_RE =
  /([?&]\w*(?:pass(?:wd|word)?|pwd|secret|token|api[_-]?key)=)[^&\s'"]+/gi;

const maskCookieHeader = (_m: string, prefix: string, cookies: string) =>
  prefix + cookies.replace(/=[^;,\s]+/g, `=${MASK}`);

// Credential pair in free text or JSON. In JSON inside JSON the quotes carry
// backslashes; such a value ends at a quote with as many as the opening one.
const KEY_VALUE_RE =
  /(\\{0,8}["']|)\b(\w*?(?:pass(?:wd|word)?|pwd|secret|token|api[_-]?key|credential|passport))\1(\s*[:=]\s*)((\\+)"(?:[^"\\]|\\+[^"\\]|(?!\5")\\+")*\5"|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;)}\]]+)/gi;

// Value-oriented sanitizer for arbitrary free text — error messages, server
// responses, log lines. Distinct from maskSecretsDeep, which is KEY-oriented
// and therefore blind to a credential embedded in a string: pino's redact
// config masks `{password: "x"}` but never
// `err.message = "ODBC failed: PWD=hunter2"`.
//
// Deliberately narrow: only credential pairs with an explicit key. Guessing at
// bare tokens would mangle legitimate error text and train readers to ignore
// the mask.
export function maskSecretValues(text: string): string {
  if (!text) return text;
  return text
    .replace(CONN_CREDENTIAL_RE, (_m, key, eq) => `${key}${eq}${MASK}`)
    .replace(AUTH_HEADER_RE, (_m, prefix) => `${prefix}${MASK}`)
    .replace(COOKIE_HEADER_RE, maskCookieHeader)
    .replace(SESSION_COOKIE_RE, (_m, prefix) => `${prefix}${MASK}`)
    .replace(URL_USERINFO_RE, (_m, pre, _sec, at) => `${pre}${MASK}${at}`)
    .replace(KEY_VALUE_RE, (_m, q, key, sep) => `${q}${key}${q}${sep}${MASK}`);
}

// Whether a caller may switch credential masking OFF.
//
// `maskSecrets: false` is a MODEL-controlled opt-out of a security control, so
// the operator has to allow it out-of-band. Default is deny, so the tool parameter
// degrades to "mask anyway" rather than failing the call: an audit that asked
// for unmasked output still gets its report, just redacted.
export function resolveMaskSecrets(requested: boolean | undefined): boolean {
  if (requested !== false) return true;
  return process.env.TM1_ALLOW_UNMASKED_SECRETS !== "true";
}

const TI_QUOTED = `(?:'(?:[^']|'')*'|"(?:[^"]|"")*")`;

// Mask the 3rd argument of ODBCOpen/ODBCOpenEx(dsn, user, password) and the
// 3rd+ args or password flags of ExecuteCommand, plus any quoted literal that
// follows a credential keyword.
export function maskCodeLine(line: string): string {
  let out = line;

  // ODBCOpen[Ex]('dsn','user','password')  → mask 3rd arg
  out = out.replace(
    new RegExp(
      `\\b(ODBCOpen(?:Ex)?\\s*\\(\\s*(?:${TI_QUOTED}|[^,]*)\\s*,\\s*(?:${TI_QUOTED}|[^,]*)\\s*,\\s*)${TI_QUOTED}`,
      "gi",
    ),
    (_m, prefix) => `${prefix}'${MASK}'`,
  );

  // <credentialKeyword> = 'value'  → mask the literal
  // Matches:  pPwd = 'foo'  | sPassword := "bar"  | gToken<-'baz'
  out = out.replace(
    new RegExp(
      `(\\b(?:[a-z_][a-z0-9_]*)?(?:pass(?:wd|word)?|pwd|secret|token|api[_-]?key|credential)[a-z0-9_]*\\s*(?:=|:=|<-)\\s*)${TI_QUOTED}`,
      "gi",
    ),
    (_m, prefix) => `${prefix}'${MASK}'`,
  );

  // ExecuteCommand password flags like `-p secret`, `--password=secret`
  out = out.replace(
    /(\bExecuteCommand\b[^\r\n]*?(?:--?pass(?:word)?|--?pwd)(?:\s*=\s*|\s+))([^\s'"`]+|'[^']*'|"[^"]*")/gi,
    (_m, prefix) => `${prefix}${MASK}`,
  );

  // Connection-string credential pairs embedded INSIDE a string literal, e.g.
  //   'Driver={SQL Server};Server=srv;UID=admin;PWD=hunter2;'
  // These slip past the arg-position and keyword-before-'=' passes because the
  // credential lives inside another literal (ODBCOpen 1st arg, or a conn string
  // assigned to a non-credential-named var). Mask just the VALUE, keep the key.
  // Value = bare token up to the next ';', quote, or line terminator (unquoted
  // conn-string syntax); the [^;'"\r\n]+ capture is a single linear quantifier
  // — no nested backtracking. Excluding \r\n keeps a trailing CR (CRLF line
  // ending) out of the match so masking a conn-string line never converts
  // CRLF→LF on the CRLF-sensitive .ti export.
  out = out.replace(CONN_CREDENTIAL_RE, (_m, key, eq) => `${key}${eq}${MASK}`);

  // Headers and URLs built for ExecuteHttpRequest or curl.
  out = out
    .replace(AUTH_HEADER_RE, (_m, prefix) => `${prefix}${MASK}`)
    .replace(COOKIE_HEADER_RE, maskCookieHeader)
    .replace(URL_USERINFO_RE, (_m, pre, _sec, at) => `${pre}${MASK}${at}`)
    .replace(URL_TOKEN_RE, (_m, prefix) => `${prefix}${MASK}`);

  return out;
}

// Mask credential literals across a whole (possibly multi-line) code blob by
// applying maskCodeLine to each line. Splits on "\n" only so CRLF/CR endings
// are preserved byte-for-byte (the trailing "\r" rides along on each line and
// is untouched by maskCodeLine).
export function maskCode(code: string): string {
  return code.split("\n").map(maskCodeLine).join("\n");
}

// Deep-mask an arbitrary JSON-ish value: any object entry whose KEY name looks
// like a credential (isSecretName) has its value replaced with MASK; primitives
// stay as-is and nested objects/arrays are walked recursively. Sanitizes raw
// config dumps (e.g. the full TM1 /Configuration object surfaced under
// `_raw`) before they leave the server, so a password sitting under
// Access.LDAP.Password or Access.Authentication.* never leaks unmasked.
export function maskSecretsDeep(value: unknown): unknown {
  if (typeof value === "string") {
    return maskSecretValues(value);
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((v) => maskSecretsDeep(v));
  }
  const obj = value as Record<string, unknown>;
  const namedSecret =
    typeof obj.Name === "string" && isSecretName(obj.Name) && "Value" in obj;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (k === "__proto__" || k === "constructor" || k === "prototype") {
      continue;
    }
    if (namedSecret && k === "Value") {
      out[k] = MASK;
    } else {
      out[k] = isSecretName(k) ? MASK : maskSecretsDeep(v);
    }
  }
  return out;
}
