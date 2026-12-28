import { describe, it, expect, afterEach } from "vitest";
import {
  isSecretName,
  maskCode,
  maskCodeLine,
  maskSecretValues,
  resolveMaskSecrets,
  MASK,
} from "../../src/lib/mask-secrets.js";

describe("isSecretName", () => {
  it.each([
    ["pPwd", true],
    ["pPassword", true],
    ["sSecret", true],
    ["gApiKey", true],
    ["api_key", true],
    ["api-key", true],
    ["AuthToken", true],
    ["credential", true],
    ["pCubeName", false],
    ["dimensionName", false],
    ["sFile", false],
    ["userId", false],
  ])("isSecretName(%s) -> %s", (name, expected) => {
    expect(isSecretName(name)).toBe(expected);
  });
});

describe("maskCodeLine", () => {
  it("masks ODBCOpen 3rd argument", () => {
    const out = maskCodeLine("ODBCOpen('DSN', 'admin', 'Sup3rSecret!');");
    expect(out).toBe(`ODBCOpen('DSN', 'admin', '${MASK}');`);
  });

  it("masks quoted assignment after credential keyword", () => {
    const out = maskCodeLine("pPwd = 'plain-text';");
    expect(out).toContain(MASK);
    expect(out).not.toContain("plain-text");
  });

  it("masks double-quoted token assignment", () => {
    const out = maskCodeLine('sToken := "abc123";');
    expect(out).toContain(MASK);
    expect(out).not.toContain("abc123");
  });

  it("does not touch non-credential lines", () => {
    const line = "sCubeName = 'Sales';";
    expect(maskCodeLine(line)).toBe(line);
  });

  it("preserves first two ODBCOpen args", () => {
    const out = maskCodeLine("ODBCOpen('MyDSN', 'svc_user', 'topSecret');");
    expect(out).toContain("'MyDSN'");
    expect(out).toContain("'svc_user'");
    expect(out).not.toContain("topSecret");
  });

  it("masks conn-string creds in DSN-less ODBCOpen first arg (bypass #1)", () => {
    const out = maskCodeLine(
      "ODBCOpen('Driver={SQL Server};Server=srv;UID=admin;PWD=hunter2;', '', '');",
    );
    expect(out).not.toContain("hunter2");
    expect(out).not.toContain("admin");
    expect(out).toContain("PWD=***");
    expect(out).toContain("UID=***");
  });

  it("masks conn-string creds assigned to non-credential var (bypass #2)", () => {
    const out = maskCodeLine(
      "sConn = 'Provider=SQLOLEDB;Server=srv;UID=admin;PWD=hunter2;';",
    );
    expect(out).not.toContain("hunter2");
    expect(out).not.toContain("admin");
    expect(out).toContain("PWD=***");
    expect(out).toContain("UID=***");
  });
});

describe("maskCode", () => {
  it("masks credential literals across every line of a multi-line blob", () => {
    const code = [
      "sMsg = 'start';",
      "ODBCOpen('SalesDSN', 'svc_user', 'S3cr3t_Pw!');",
      "pPwd = 'anotherSecret';",
    ].join("\n");
    const out = maskCode(code);
    expect(out).not.toContain("S3cr3t_Pw!");
    expect(out).not.toContain("anotherSecret");
    expect(out).toContain(MASK);
    // Non-credential line untouched.
    expect(out).toContain("sMsg = 'start';");
  });

  it("preserves CRLF line endings byte-for-byte", () => {
    const code = "a = 1;\r\nODBCOpen('D', 'u', 'pw');\r\nb = 2;";
    const out = maskCode(code);
    expect(out).toContain("\r\n");
    expect(out).not.toContain("'pw'");
  });

  it("does not swallow the trailing \\r when masking a bare conn-string credential pair on a CRLF line", () => {
    // Regression: the value capture in maskCodeLine's conn-string pass used to
    // be an unbounded [^;'"]+, which greedily consumed the trailing \r of a
    // CRLF-terminated line into the masked-away value, silently converting
    // that line's ending from CRLF to LF (byte-identity break on .ti export).
    const code = "sConn = PWD=hunter2\r\nb = 2;";
    const out = maskCode(code);
    expect(out).not.toContain("hunter2");
    expect(out).toContain("\r\n");
    // The masked line itself must still end in \r right before the split \n.
    const maskedLine = out.split("\n")[0];
    expect(maskedLine.endsWith("\r")).toBe(true);
  });
});

// ODBC connection strings are masked by maskCodeLine directly: TM1 has no
// datasource field that carries one (measured 2026-08-18 — see CHANGELOG), so
// the only place a conn string reaches us is inside TI code.
describe("maskCodeLine — ODBC connection strings", () => {
  it("masks PWD and UID values, keeps non-credential pairs", () => {
    const out = maskCodeLine(
      "Driver={SQL Server};Server=srv01;UID=admin;PWD=hunter2;Database=Sales",
    );
    expect(out).not.toContain("hunter2");
    expect(out).not.toContain("admin");
    expect(out).toBe(
      `Driver={SQL Server};Server=srv01;UID=${MASK};PWD=${MASK};Database=Sales`,
    );
  });

  it("masks Password= and User Id= variants case-insensitively", () => {
    const out = maskCodeLine("server=s;user id=svc;password=S3cr3t!;");
    expect(out).not.toContain("svc");
    expect(out).not.toContain("S3cr3t!");
  });

  it("leaves credential-free connection strings unchanged", () => {
    const conn =
      "Driver={SQL Server};Server=srv01;Database=Sales;Trusted_Connection=yes";
    expect(maskCodeLine(conn)).toBe(conn);
  });
});

describe("v12 credential names", () => {
  it("treats v12 secret fields as secrets", () => {
    expect(isSecretName("clientSecret")).toBe(true);
    expect(isSecretName("accessToken")).toBe(true);
    expect(isSecretName("apiKey")).toBe(true);
    expect(isSecretName("TM1_CLIENT_SECRET")).toBe(true);
  });

  it("does not mask the non-secret client id", () => {
    expect(isSecretName("clientId")).toBe(false);
  });
});

// S6: ODBC brace-quotes a value precisely so it MAY contain the delimiter.
// A value regex that stops at the first ';' masked "{abc" and left "def};"
// in the output — a partial leak that looks masked.
describe("maskCodeLine — brace-quoted connection-string values", () => {
  it("masks a braced value containing the delimiter whole", () => {
    const out = maskCodeLine("Driver={SQL};UID=admin;PWD={abc;def};");
    expect(out).not.toContain("abc");
    expect(out).not.toContain("def");
    expect(out).toContain(`PWD=${MASK}`);
  });

  it("still masks the plain form", () => {
    expect(maskCodeLine("PWD=hunter2;")).toBe(`PWD=${MASK};`);
  });

  it("leaves a non-credential braced value alone", () => {
    expect(maskCodeLine("Driver={SQL Server};")).toContain("{SQL Server}");
  });
});

// S4/S5: pino's redact is KEY-based, so it masks {password: "x"} but never a
// credential embedded in a message string. Those strings are exactly what TM1
// returns on an ODBC failure, and they went to the log and back to the client.
describe("maskSecretValues — value-oriented masking of free text", () => {
  it.each([
    ["ODBC connect failed: PWD=hunter2", "hunter2"],
    ["login rejected (UID=admin;PWD={a;b})", "a;b"],
    ["auth error: token=abc123 rejected", "abc123"],
    ["Password: 'geheim' was refused", "geheim"],
    ['{"DataSourcePassword":"s3cr3t"}', "s3cr3t"],
    ["clientSecret=xyz789", "xyz789"],
    ["client_secret: 'xyz789'", "xyz789"],
    ["access_token=eyJabc", "eyJabc"],
    ["camPassport=AAA111", "AAA111"],
  ])("removes the credential from %o", (input, secret) => {
    const out = maskSecretValues(input);
    expect(out).not.toContain(secret);
    expect(out).toContain(MASK);
  });

  it.each([
    "TokenCount = 5",
    "MaxPasswordAge=90",
    "PasswordMinLength: 8",
    "sTokenizer = 'x'",
    "PasswordPolicy=strict",
  ])("leaves non-credential key %o unmasked", (input) => {
    expect(maskSecretValues(input)).toBe(input);
  });

  it("leaves ordinary error text untouched", () => {
    const msg = "'CUBE_X' can not be found in collection of type 'Cube'.";
    expect(maskSecretValues(msg)).toBe(msg);
  });

  it("is idempotent — masking twice changes nothing", () => {
    const once = maskSecretValues("PWD=hunter2");
    expect(maskSecretValues(once)).toBe(once);
  });

  it("handles empty input", () => {
    expect(maskSecretValues("")).toBe("");
  });
});

// S8: `maskSecrets:false` is a MODEL-controlled opt-out of a security control.
// The operator has to allow it out-of-band; default is deny.
describe("maskSecretValues — request headers echoed by a server", () => {
  const COOKIE =
    "TM1SessionId=s3ss10n-0123456789; TM1SessionId_Plan=s3ss10n-0123456789; paSession=s3ss10n-0123456789; lb=s3ss10n-0123456789";
  const headers = {
    cookie: COOKIE,
    authorization: "Basic s3ss10n-0123456789==",
  };

  it.each([
    [
      "header lines",
      `Cookie: ${COOKIE}\r\nAuthorization: Basic s3ss10n-0123456789==`,
    ],
    ["JSON", JSON.stringify({ headers })],
    ["indented JSON", JSON.stringify({ headers }, null, 2)],
    ["JSON inside JSON", JSON.stringify({ m: JSON.stringify({ headers }) })],
    ["raw header list", JSON.stringify(Object.entries(headers).flat())],
    [
      "Set-Cookie list",
      JSON.stringify({ "set-cookie": COOKIE.split("; ").slice(0, 3) }),
    ],
    [
      "parsed cookies",
      JSON.stringify({
        TM1SessionId: "s3ss10n-0123456789",
        paSession: "s3ss10n-0123456789",
      }),
    ],
    ["a bare cookie", "session TM1SessionId=s3ss10n-0123456789 is unknown"],
  ])("masks them in %s", (_form, text) => {
    const masked = maskSecretValues(text);
    expect(masked).not.toContain("s3ss10n");
    expect(masked).toContain("***");
    expect(maskSecretValues(masked)).toBe(masked);
  });

  it("keeps the rest of the error readable", () => {
    const text = JSON.stringify({ status: 500, headers, reason: "disk full" });
    expect(JSON.parse(maskSecretValues(text))).toMatchObject({
      status: 500,
      reason: "disk full",
    });
  });

  it.each([
    "no TM1SessionId cookie found in response",
    "Cookie: header is missing",
    "Authorization failed for user admin",
  ])("leaves %j alone", (text) => {
    expect(maskSecretValues(text)).toBe(text);
  });

  it("stays fast on long hostile input", () => {
    const started = performance.now();
    for (const part of [
      "cookie:",
      "cookie=a",
      "TM1SessionId_",
      'Authorization"',
    ])
      maskSecretValues(part.repeat(20_000));
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

describe("maskSecretValues — nested JSON and TI code", () => {
  it.each(["hunter2", 'hun"ter2', "hunter2\\"])(
    "masks the password %j in a login body quoted inside JSON",
    (password) => {
      const body = JSON.stringify({ User: "admin", Password: password });
      const text = JSON.stringify({ reason: "bad", body, status: 400 });
      const masked = maskSecretValues(text);
      expect(masked).not.toMatch(/hun|ter2/);
      expect(JSON.parse(masked)).toMatchObject({ reason: "bad", status: 400 });
    },
  );

  it.each([
    "paSession = 'x';",
    "paSession='x';",
    "paSession=1;",
    "sCookie = 'a=b';",
  ])("leaves the TI statement %j alone", (code) => {
    expect(maskCode(maskSecretValues(code))).toBe(code);
  });

  it.each([
    ["sUrl = 'https://admin:hunter2@erp/api';", "'https://admin:***@erp/api'"],
    ["sHdr = 'Authorization: Basic hunter2';", "'Authorization: Basic ***'"],
    ["sHdr = 'Cookie: sid=hunter2; a=hunter2';", "'Cookie: sid=***; a=***'"],
    ["sUrl = 'https://h/x?access_token=hunter2&y=1';", "access_token=***&y=1'"],
  ])("maskCode masks %s", (code, expected) => {
    expect(maskCode(code)).toContain(expected);
    expect(maskCode(code)).not.toContain("hunter2");
  });

  it.each(["a", "tokentoken", "pwd={;", "http://a:", '\\"token'])(
    "maskSecretValues stays fast on 100 kB of %j",
    (part) => {
      const started = performance.now();
      maskSecretValues(part.repeat(Math.ceil(100_000 / part.length)));
      expect(performance.now() - started).toBeLessThan(1000);
    },
  );
});

describe("resolveMaskSecrets — the opt-out needs operator consent", () => {
  const original = process.env.TM1_ALLOW_UNMASKED_SECRETS;
  afterEach(() => {
    if (original === undefined) delete process.env.TM1_ALLOW_UNMASKED_SECRETS;
    else process.env.TM1_ALLOW_UNMASKED_SECRETS = original;
  });

  it("masks when asked to mask", () => {
    expect(resolveMaskSecrets(true)).toBe(true);
    expect(resolveMaskSecrets(undefined)).toBe(true);
  });

  it("masks ANYWAY when the model asks not to and the operator did not allow it", () => {
    delete process.env.TM1_ALLOW_UNMASKED_SECRETS;
    expect(resolveMaskSecrets(false)).toBe(true);
  });

  it("honours the opt-out only with explicit operator consent", () => {
    process.env.TM1_ALLOW_UNMASKED_SECRETS = "true";
    expect(resolveMaskSecrets(false)).toBe(false);
    // …and still masks when nobody asked for raw output.
    expect(resolveMaskSecrets(true)).toBe(true);
  });

  it("treats any value other than the exact string 'true' as deny", () => {
    process.env.TM1_ALLOW_UNMASKED_SECRETS = "1";
    expect(resolveMaskSecrets(false)).toBe(true);
  });
});
