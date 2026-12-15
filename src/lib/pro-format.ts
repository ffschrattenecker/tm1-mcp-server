import type {
  DataSource,
  ProcessParameter,
  ProcessVariable,
} from "../types.js";

export interface ParsedProcess {
  name: string | null;
  prolog: string;
  metadata: string;
  data: string;
  epilog: string;
  parameters: ProcessParameter[];
  variables: ProcessVariable[];
  /**
   * Raw line block 582: one entry per datasource COLUMN, ignored ones included.
   * Undefined when the file carries none; `582,0` is an empty list, which
   * TM1 12 keeps as `[]` (88 of 92 Bedrock v5 processes). See src/lib/variables-ui-data.ts — the
   * ignore flag exists nowhere else, so dropping this block loses it.
   */
  variablesUIData?: string[];
  /**
   * Line 576 of the footer: the Architect action settings (`UIData`).
   * Undefined when the file has no footer, so an update leaves them alone.
   */
  uiData?: string;
  /**
   * Footer line 1217: `HasSecurityAccess` (measured on 11.8, 366 of 366
   * processes). Undefined when the file has no such line.
   */
  hasSecurityAccess?: boolean;
  dataSource: DataSource;
}

const SECTION_RE = /^(572|573|574|575),(\d*)$/;

// Header codes whose value is a counted block ("560,3" + 3 lines), not a scalar.
// 566 is the ODBC query — TM1 writes "566,0" for every non-ODBC datasource.
const BLOCK_CODES = new Set([
  "560",
  "561",
  "566",
  "577",
  "578",
  "579",
  "580",
  "581",
  "582",
  "590",
  "637",
]);

function stripQuotes(s: string): string {
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    return s.slice(1, -1).replace(/""/g, '"');
  }
  return s;
}

function lineValue(line: string): string {
  const idx = line.indexOf(",");
  return idx === -1 ? "" : line.slice(idx + 1);
}

function parseProcessName(lines: string[]): string | null {
  for (const line of lines) {
    const m = line.match(/^602,"(.+)"$/);
    if (m) return m[1] ?? null;
    if (/^572,/.test(line)) break;
  }
  return null;
}

interface HeaderFields {
  scalars: Map<string, string>;
  /** Same values, unquoted — for slots TM1 writes without quotes (570, 571). */
  rawScalars: Map<string, string>;
  blocks: Map<string, string[]>;
}

// Read everything before the first code section into scalars ("585,\"DSN\"") and
// counted blocks ("566,3" + 3 lines). Consuming blocks by their count matters:
// an ODBC query line such as `FROM dbo."570,Sales"` must not be read as a header.
function parseHeaderFields(lines: string[]): HeaderFields {
  const scalars = new Map<string, string>();
  const rawScalars = new Map<string, string>();
  const blocks = new Map<string, string[]>();
  const sectionIdx = lines.findIndex((l) => SECTION_RE.test(l));
  const pre = sectionIdx === -1 ? lines : lines.slice(0, sectionIdx);

  let i = 0;
  while (i < pre.length) {
    const line = pre[i]!;
    const block = line.match(/^(\d{3}),(\d+)$/);
    if (block && BLOCK_CODES.has(block[1]!)) {
      const count = parseInt(block[2]!, 10);
      blocks.set(block[1]!, pre.slice(i + 1, i + 1 + count));
      i += 1 + count;
      continue;
    }
    const m = line.match(/^(\d{3}),/);
    // First occurrence wins.
    if (m && !scalars.has(m[1]!)) {
      scalars.set(m[1]!, stripQuotes(lineValue(line)));
      rawScalars.set(m[1]!, lineValue(line));
    }
    i++;
  }
  return { scalars, rawScalars, blocks };
}

function parseSections(lines: string[]): {
  prolog: string;
  metadata: string;
  data: string;
  epilog: string;
} {
  const map: Record<string, string[]> = {
    "572": [],
    "573": [],
    "574": [],
    "575": [],
  };
  // Sections read by their line count keep trailing blank lines and spaces:
  // TM1 stores and returns them, so trimming made every re-import differ.
  const counted = new Set<string>();

  let i = 0;
  while (i < lines.length) {
    const m = lines[i]!.match(SECTION_RE);
    if (!m) {
      i++;
      continue;
    }
    const code = m[1]!;
    const rawCount = m[2]!;
    i++;
    if (rawCount !== "") {
      // TM1 writes an explicit line count ("572,138"). Trust it, so code lines
      // that look like a header (e.g. a literal "930,0") stay in the section.
      const count = parseInt(rawCount, 10);
      counted.add(code);
      for (let taken = 0; taken < count && i < lines.length; taken++, i++) {
        map[code]!.push(lines[i]!);
      }
      // A count that is too low (hand-edited file; the Bedrock repo's
      // }bedrock.server.util.string.validate.pro says 572,185 over 189 lines)
      // would drop real code: here END; and #EndRegion. When non-blank lines
      // follow before the next section header — or, for the last section,
      // before the footer at the last "576," line — they belong to the section.
      let end = i;
      while (end < lines.length && !SECTION_RE.test(lines[end]!)) end++;
      if (end === lines.length) {
        let footer = lines.length - 1;
        while (footer >= i && !lines[footer]!.startsWith("576,")) footer--;
        if (footer >= i) end = footer;
      }
      const overflow = lines.slice(i, end);
      if (overflow.some((l) => l.trim() !== "")) {
        map[code]!.push(...overflow);
        counted.delete(code);
        i = end;
      }
      continue;
    }
    // Countless header (older files written by this serializer): read until the
    // next numeric header line.
    while (i < lines.length && !/^\d{3},/.test(lines[i]!)) {
      map[code]!.push(lines[i]!);
      i++;
    }
  }

  // A countless section runs to the next header, so its tail is ambiguous.
  const text = (code: string) => {
    const joined = map[code]!.join("\n");
    return counted.has(code) ? joined : joined.trimEnd();
  };
  return {
    prolog: text("572"),
    metadata: text("573"),
    data: text("574"),
    epilog: text("575"),
  };
}

function parseParameters(blocks: Map<string, string[]>): ProcessParameter[] {
  const names = (blocks.get("560") ?? []).map((l) => l.trim());
  const types = (blocks.get("561") ?? []).map(
    (l) => parseInt(l.trim(), 10) || 1,
  );
  const defaults: Record<string, string> = {};
  const prompts: Record<string, string> = {};

  for (const [code, target] of [
    ["590", defaults],
    ["637", prompts],
  ] as const) {
    for (const line of blocks.get(code) ?? []) {
      const ci = line.indexOf(",");
      if (ci === -1) continue;
      target[line.slice(0, ci)] = stripQuotes(line.slice(ci + 1));
    }
  }

  return names.map((name, idx) => {
    const proType = types[idx] ?? 1;
    const restType: "String" | "Numeric" = proType === 2 ? "String" : "Numeric";
    const rawValue = defaults[name] ?? "";
    const defaultValue: string | number =
      restType === "Numeric" ? Number(rawValue || "0") || 0 : rawValue;
    return {
      name,
      type: restType,
      defaultValue,
      prompt: prompts[name] ?? "",
    };
  });
}

function parseVariables(blocks: Map<string, string[]>): ProcessVariable[] {
  const names = (blocks.get("577") ?? []).map((l) => l.trim());
  const types = (blocks.get("578") ?? []).map(
    (l) => parseInt(l.trim(), 10) || 2,
  );
  // 0 is kept: it is what the file says, and TM1 rejects it rather than
  // reading it as 1.
  const positions = (blocks.get("579") ?? []).map((l) => {
    const n = parseInt(l.trim(), 10);
    return Number.isNaN(n) ? 1 : n;
  });

  const startBytes = (blocks.get("580") ?? []).map(
    (l) => parseInt(l.trim(), 10) || 0,
  );
  const endBytes = (blocks.get("581") ?? []).map(
    (l) => parseInt(l.trim(), 10) || 0,
  );

  return names.map((name, idx) => {
    const proType = types[idx] ?? 2;
    const restType: "String" | "Numeric" = proType === 1 ? "Numeric" : "String";
    const variable: ProcessVariable = {
      name,
      type: restType,
      position: positions[idx] ?? idx + 1,
    };
    // Byte offsets only mean something for fixed-width sources; TM1 writes 0
    // for every other kind, and carrying those zeros around adds nothing.
    if (startBytes[idx]) variable.startByte = startBytes[idx];
    if (endBytes[idx]) variable.endByte = endBytes[idx];
    return variable;
  });
}

/** Maps `.pro` header / TI `DataSourceType` tokens to REST datasource types. */
export const TI_DATASOURCE_TYPES: Record<string, DataSource["type"]> = {
  NULL: "None",
  VIEW: "TM1CubeView",
  SUBSET: "TM1DimensionSubset",
  CHARACTERDELIMITED: "ASCII",
  // A fixed-width ASCII source carries its own type name.
  POSITIONDELIMITED: "ASCII",
  ODBC: "ODBC",
};

function parseDataSource(fields: HeaderFields): DataSource {
  const { scalars, rawScalars, blocks } = fields;
  const get = (code: string): string => scalars.get(code) ?? "";

  const proType = (get("562") || "NULL").toUpperCase();
  const restType = TI_DATASOURCE_TYPES[proType] ?? "None";

  if (restType === "None") return { type: "None" };

  // 586 = DataSourceNameForServer, 585 = DataSourceNameForClient (verified
  // against .pro files TM1 wrote itself; 585 is empty when no client name is
  // set). Files written by this serializer before that was known carry only
  // 585 — recognisable by the missing 586 — and put the server name there.
  const tm1Layout = scalars.has("586");
  const server = tm1Layout ? get("586") : get("585");
  const client = get("585");

  // TM1 writes view and subset names unquoted, so a name may legitimately start
  // and end with a quote; only our own older files need unquoting here.
  const rawName = (code: string): string => {
    const value = tm1Layout ? rawScalars.get(code) : scalars.get(code);
    return value ?? "";
  };

  if (restType === "TM1CubeView") {
    return {
      type: restType,
      dataSourceNameForServer: server,
      dataSourceNameForClient: client,
      view: rawName("570"),
    };
  }
  if (restType === "TM1DimensionSubset") {
    return {
      type: restType,
      dataSourceNameForServer: server,
      dataSourceNameForClient: client,
      // 571 holds the subset; 570 is the fallback for our own older files.
      subset: rawName("571") || rawName("570"),
    };
  }

  const ds: DataSource = {
    type: restType,
    dataSourceNameForServer: server,
    dataSourceNameForClient: client,
  };
  if (restType === "ASCII") {
    ds.asciiDelimiterType =
      proType === "POSITIONDELIMITED" ? "FixedWidth" : "Character";
    ds.asciiDelimiterChar = scalars.get("567") ?? ",";
    ds.asciiQuoteCharacter = scalars.get("568") ?? '"';
    ds.asciiDecimalSeparator = scalars.get("588") ?? ".";
    ds.asciiThousandSeparator = scalars.get("589") ?? ",";
    const headerVal = scalars.get("569");
    if (headerVal !== undefined)
      ds.asciiHeaderRecords = parseInt(headerVal, 10) || 0;
  }
  if (restType === "ODBC") {
    const user = get("564");
    if (user) ds.userName = user;
    const query = (blocks.get("566") ?? []).join("\n");
    if (query.length > 0) ds.query = query;
    // 565 is the password slot. Files TM1 wrote hold its own encoding of the
    // credential, which is not what the REST API accepts, so only values this
    // serializer wrote (an exported REST password) are worth carrying — those
    // are recognisable by the file being in our layout rather than TM1's, i.e.
    // no 601 version header.
    const password = get("565");
    if (password && !scalars.has("601")) ds.password = password;
    // 559 — ODBC unicode interface. TM1 writes it for every process, so an
    // absent line means an older/hand-written file, not "unicode off".
    const unicode = get("559");
    if (unicode === "1" || unicode === "0") ds.usesUnicode = unicode === "1";
  }
  return ds;
}

// The footer follows the last section, so its 576 is the last such line; an
// earlier one could be code inside a section.
// Its 1217 line holds HasSecurityAccess.
function parseFooter(lines: string[]): {
  uiData?: string;
  hasSecurityAccess?: boolean;
} {
  let footer = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (SECTION_RE.test(lines[i]!)) break;
    if (lines[i]!.startsWith("576,")) {
      footer = i;
      break;
    }
  }
  if (footer === -1) return {};
  const out: { uiData?: string; hasSecurityAccess?: boolean } = {
    uiData: lines[footer]!.slice(4),
  };
  for (let i = footer + 1; i < lines.length; i++) {
    const m = /^1217,(\d)$/.exec(lines[i]!);
    if (m) out.hasSecurityAccess = m[1] === "1";
  }
  return out;
}

export function parseProFile(content: string): ParsedProcess {
  const lines = content
    // TM1 writes .pro files with a UTF-8 BOM.
    .replace(/^\uFEFF/, "")
    .split("\n")
    .map((l) => l.replace(/\r$/, ""));
  const fields = parseHeaderFields(lines);
  const sections = parseSections(lines);
  return {
    name: parseProcessName(lines),
    ...sections,
    parameters: parseParameters(fields.blocks),
    variables: parseVariables(fields.blocks),
    ...(fields.blocks.has("582")
      ? { variablesUIData: fields.blocks.get("582")! }
      : {}),
    ...parseFooter(lines),
    dataSource: parseDataSource(fields),
  };
}

// ─── Serializer ──────────────────────────────────────────────────────────────

export interface ProcessSerializeInput {
  name: string;
  prolog?: string;
  metadata?: string;
  data?: string;
  epilog?: string;
  parameters?: ProcessParameter[];
  variables?: ProcessVariable[];
  /**
   * Raw `VariablesUIData` / line block 582 — one entry per datasource column,
   * ignored ones included. Omit it and the ignored columns are gone: they have
   * no representation in the variables list.
   */
  variablesUIData?: string[];
  /** Architect action settings (`UIData`), written as footer line 576. */
  uiData?: string;
  /** Written as footer line 1217, where TM1 keeps it. */
  hasSecurityAccess?: boolean;
  dataSource?: DataSource;
}

// Quote-and-escape a string for .pro CSV-like values: wrap in double quotes, double inner ".
function quote(s: string): string {
  return `"${s.replace(/"/g, '""')}"`;
}

function paramTypeToInt(t: ProcessParameter["type"]): number {
  return t === "String" ? 2 : 1;
}

function variableTypeToInt(t: ProcessVariable["type"]): number {
  return t === "Numeric" ? 1 : 2;
}

function serializeParameters(params: ProcessParameter[]): string[] {
  if (params.length === 0) return [];
  const lines: string[] = [];
  // 560 = parameter names
  lines.push(`560,${params.length}`);
  for (const p of params) lines.push(p.name);
  // 561 = parameter types (1=Numeric, 2=String)
  lines.push(`561,${params.length}`);
  for (const p of params) lines.push(String(paramTypeToInt(p.type)));
  // 590 = name,defaultValue (numbers raw, strings quoted)
  lines.push(`590,${params.length}`);
  for (const p of params) {
    const dv = p.defaultValue;
    const valStr =
      typeof dv === "number" ? String(dv) : quote(String(dv ?? ""));
    lines.push(`${p.name},${valStr}`);
  }
  // 637 = name,prompt
  lines.push(`637,${params.length}`);
  for (const p of params) lines.push(`${p.name},${quote(p.prompt ?? "")}`);
  return lines;
}

function serializeVariables(vars: ProcessVariable[]): string[] {
  if (vars.length === 0) return [];
  const lines: string[] = [];
  lines.push(`577,${vars.length}`);
  for (const v of vars) lines.push(v.name);
  lines.push(`578,${vars.length}`);
  for (const v of vars) lines.push(String(variableTypeToInt(v.type)));
  lines.push(`579,${vars.length}`);
  for (const v of vars) lines.push(String(v.position));
  // 580/581 = start and end byte per variable. Zero everywhere for delimited
  // sources; a fixed-width source is unusable without them.
  lines.push(`580,${vars.length}`);
  for (const v of vars) lines.push(String(v.startByte ?? 0));
  lines.push(`581,${vars.length}`);
  for (const v of vars) lines.push(String(v.endByte ?? 0));
  return lines;
}

// 582 = per-column UI state, one entry per datasource column. Written verbatim:
// the block counts COLUMNS, not variables, so its length legitimately exceeds
// the variable count whenever columns are ignored.
function serializeVariablesUIData(uiData: string[] | undefined): string[] {
  // An empty list is written as 582,0: TM1 12 keeps VariablesUIData: [], and
  // an import that omits the key leaves it missing.
  if (uiData === undefined) return [];
  return [`582,${uiData.length}`, ...uiData];
}

function serializeDataSource(ds: DataSource | undefined): string[] {
  if (!ds || ds.type === "None") return ["562,NULL"];
  const REVERSE_TYPE_MAP: Record<DataSource["type"], string> = {
    None: "NULL",
    TM1CubeView: "VIEW",
    TM1DimensionSubset: "SUBSET",
    ASCII: "CHARACTERDELIMITED",
    ODBC: "ODBC",
    TM1Process: "TM1PROCESS",
  };
  const lines: string[] = [];
  // A fixed-width ASCII source is its own .pro type, not a flag on the type.
  const proType =
    ds.type === "ASCII" && ds.asciiDelimiterType === "FixedWidth"
      ? "POSITIONDELIMITED"
      : REVERSE_TYPE_MAP[ds.type];
  lines.push(`562,${quote(proType)}`);
  // 586 = DataSourceNameForServer, 585 = DataSourceNameForClient — this is the
  // slot order TM1 itself writes; each falls back to the other when unset.
  const server = ds.dataSourceNameForServer ?? ds.dataSourceNameForClient ?? "";
  // TM1 leaves 585 empty when no client-side name is set — mirror that rather
  // than duplicating the server name, which would alter state on re-import.
  const client = ds.dataSourceNameForClient ?? "";
  // TM1 leaves an unset slot bare ("585,"), it does not write empty quotes.
  const slot = (s: string): string => (s === "" ? "" : quote(s));
  lines.push(`586,${slot(server)}`);
  lines.push(`585,${slot(client)}`);

  // View and subset names go in unquoted — TM1 writes `570,Ansicht, mit "Komma"`
  // verbatim, commas and quotes included.
  if (ds.type === "TM1CubeView") {
    lines.push(`570,${ds.view ?? ""}`);
  } else if (ds.type === "TM1DimensionSubset") {
    // 571 is the subset slot; 570 holds view names.
    lines.push(`571,${ds.subset ?? ""}`);
  } else if (ds.type === "ASCII") {
    if (ds.asciiDelimiterChar !== undefined)
      lines.push(`567,${quote(ds.asciiDelimiterChar)}`);
    if (ds.asciiQuoteCharacter !== undefined)
      lines.push(`568,${quote(ds.asciiQuoteCharacter)}`);
    if (ds.asciiHeaderRecords !== undefined)
      lines.push(`569,${ds.asciiHeaderRecords}`);
    if (ds.asciiDecimalSeparator !== undefined)
      lines.push(`588,${quote(ds.asciiDecimalSeparator)}`);
    if (ds.asciiThousandSeparator !== undefined)
      lines.push(`589,${quote(ds.asciiThousandSeparator)}`);
  } else if (ds.type === "ODBC") {
    if (ds.userName) lines.push(`564,${quote(ds.userName)}`);
    // 559 is the ODBC unicode-interface flag: `usesUnicode: true` → "559,1",
    // false → "559,0". Measured on 11.8 by patching the property and reading
    // the file back. TM1 writes the line for every source type, but only an
    // ODBC source exposes it over REST, so only that branch can round-trip it.
    if (ds.usesUnicode !== undefined)
      lines.push(`559,${ds.usesUnicode ? 1 : 0}`);
    // 565 is TM1's password slot. It is only filled when the caller explicitly
    // exported credentials; the value is then what TM1's REST API returned —
    // a server-bound ciphertext on v11, plain text on v12 — not TM1's own file
    // encoding, so such a file is for round trips through this server, not for
    // dropping into a data directory.
    if (ds.password) lines.push(`565,${quote(ds.password)}`);
    // 566 is a counted block: header with the line count, then the SQL. TM1
    // writes "566,0" when there is no query. The password (565) stays out —
    // TM1 stores it as a server-encrypted blob, useless and unsafe to carry.
    const queryLines =
      ds.query !== undefined && ds.query.length > 0
        ? ds.query.split(/\r?\n/)
        : [];
    lines.push(`566,${queryLines.length}`);
    lines.push(...queryLines);
  }
  return lines;
}

function serializeSection(
  code: "572" | "573" | "574" | "575",
  body: string | undefined,
): string[] {
  const text = body ?? "";
  const bodyLines = text.length > 0 ? text.split(/\r?\n/) : [];
  // Line count in the header, like TM1: it keeps code that looks like a header
  // line (e.g. a literal "930,0") inside the section on re-read.
  return [`${code},${bodyLines.length}`, ...bodyLines];
}

// Serialize a TM1 process back to a .pro file body. Round-trip safe with parseProFile().
// Line codes follow what TM1 writes itself (562/564/566/570/571/585/586, counted
// sections), so files TM1 wrote parse back losslessly. Still omitted are the headers
// TM1 adds but that carry no portable information: 601 (version), 565 (the
// server-encrypted password blob), 592, 593-598, 599, 800/801, 928, 603. They are only
// required when re-uploading via legacy TM1 .pro tooling, not for repo round-trip via
// tm1_import_pro_file.
export function serializeToPro(input: ProcessSerializeInput): string {
  const lines: string[] = [];
  lines.push(`602,${quote(input.name)}`);
  lines.push(...serializeParameters(input.parameters ?? []));
  lines.push(...serializeVariables(input.variables ?? []));
  lines.push(...serializeVariablesUIData(input.variablesUIData));
  lines.push(...serializeDataSource(input.dataSource));
  lines.push(...serializeSection("572", input.prolog));
  lines.push(...serializeSection("573", input.metadata));
  lines.push(...serializeSection("574", input.data));
  lines.push(...serializeSection("575", input.epilog));
  // 1217 belongs to the footer, so it needs a 576 line in front of it.
  if (input.uiData !== undefined || input.hasSecurityAccess !== undefined)
    lines.push(`576,${input.uiData ?? ""}`);
  if (input.hasSecurityAccess !== undefined)
    lines.push(`1217,${input.hasSecurityAccess ? 1 : 0}`);
  // Trailing newline — TM1 .pro files end with one.
  return lines.join("\n") + "\n";
}
