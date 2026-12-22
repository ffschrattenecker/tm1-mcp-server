// Element domain service. Owns the OData calls under
// /api/v1/Dimensions('{d}')/Hierarchies('{h}')/Elements(...) — create, update,
// delete, move, bulk upsert, ElementAttribute definition CRUD, plus the
// element-attribute VALUE read/write that goes through the
// `}ElementAttributes_{Dim}` control cube. Those last two methods route
// through CellService for the underlying MDX read and cellset PATCH.
//
// See docs/ARCHITECTURE.md for the layering.
import { TM1Error, TM1ErrorCode } from "../../types.js";
import type { CellValue, ElementCreate, ElementDetails } from "../../types.js";
import type { TM1HttpClient } from "../http.js";
import type {
  BatchRequest,
  BatchService,
  BatchSubResult,
} from "./batch-service.js";
import type { CellService } from "./cell-service.js";
import { escapeOdataLiteral, odataKey } from "./odata-page.js";
import { escapeMdxName } from "../../lib/mdx.js";
import { tm1NameEquals, tm1NameKey } from "../../lib/tm1-name.js";

/** Options for {@link ElementService.bulkUpsert}. */
export interface BulkUpsertOptions {
  allowStructureLoss?: boolean;
  dryRun?: boolean;
}

/** Read-only preview returned when `bulkUpsert` is called with `dryRun: true`. */
export interface BulkUpsertPlan {
  create: string[];
  update: string[];
  typeChanges: Array<{ name: string; from: string; to: string }>;
  childrenReplaced: Array<{
    parent: string;
    existing: string[];
    dropped: string[];
  }>;
}

export interface BulkUpsertResult {
  typeChanges: Array<{ name: string; from: string; to: string }>;
  plan?: BulkUpsertPlan;
}

/** Outcome of one element in {@link ElementService.deleteMany}. */
export interface ElementDeleteResult {
  elementName: string;
  deleted: boolean;
  error?: { code: string; message: string };
}

// Names per `consolidatedAmong` request. Keeps the generated $filter well
// inside any proxy URL limit while still costing one round-trip for the
// element count a normal write carries.
const CONSOLIDATED_PROBE_CHUNK = 50;

// TM1 may report an element's Type as the enum name ("Numeric"|"String"|
// "Consolidated") or its ordinal (1|2|3). Normalize to the name so callers can
// compare against ElementCreate.type regardless of representation.
function normalizeElementType(t: number | string): string {
  switch (t) {
    case 1:
    case "1":
      return "Numeric";
    case 2:
    case "2":
      return "String";
    case 3:
    case "3":
      return "Consolidated";
    default:
      return String(t);
  }
}

/**
 * Reject with the first failure in ELEMENT order (not response order), so the
 * error a caller sees is the same one the per-request path would surface.
 * Successful sub-requests in the same batch stay committed — TM1's $batch is
 * non-atomic — exactly as the per-request fallback already leaves
 * earlier writes committed when a later one fails.
 */
function throwFirstFailure(
  results: BatchSubResult[],
  indexOf: (id: string) => number,
): void {
  let firstIndex = Number.POSITIVE_INFINITY;
  let firstError: TM1Error | undefined;
  for (const r of results) {
    if (r.ok) continue;
    const i = indexOf(r.id);
    if (i < firstIndex) {
      firstIndex = i;
      firstError = r.error;
    }
  }
  if (firstError) throw firstError;
}

export interface ElementDetailOptions {
  parents: boolean;
  attributes: boolean;
  /** Only these attributes, spelt as stored. Default: all with a value. */
  attributeNames?: readonly string[];
  /** Children listed per element; 0 = none. */
  maxChildren: number;
}

interface RawElementDetails {
  Name: string;
  Type: number | string;
  Level: number;
  Attributes?: Record<string, unknown>;
  Parents?: Array<{ Name: string }>;
  Edges?: Array<{ ComponentName: string; Weight: number }>;
}

const ELEMENT_TYPE_CODES = { Numeric: 1, String: 2, Consolidated: 3 } as const;

function detailQuery(want: ElementDetailOptions): string {
  const expand = [
    ...(want.parents ? ["Parents($select=Name)"] : []),
    // One more than asked for, to tell a cut list from a complete one.
    ...(want.maxChildren > 0
      ? [`Edges($select=ComponentName,Weight;$top=${want.maxChildren + 1})`]
      : []),
  ];
  return (
    `$select=Name,Type,Level${want.attributes ? ",Attributes" : ""}` +
    (expand.length > 0 ? `&$expand=${expand.join(",")}` : "")
  );
}

function toElementDetails(
  raw: RawElementDetails,
  want: ElementDetailOptions,
): ElementDetails {
  const edges = want.maxChildren > 0 ? (raw.Edges ?? []) : [];
  const shown = edges.slice(0, want.maxChildren);
  const weighted = shown.filter((e) => e.Weight !== 1);
  return {
    name: raw.Name,
    type: normalizeElementType(raw.Type),
    level: raw.Level,
    ...(want.parents
      ? { parents: (raw.Parents ?? []).map((p) => p.Name) }
      : {}),
    ...(shown.length > 0
      ? { children: shown.map((e) => e.ComponentName) }
      : {}),
    ...(weighted.length > 0
      ? {
          weights: Object.fromEntries(
            weighted.map((e) => [e.ComponentName, e.Weight]),
          ),
        }
      : {}),
    ...(edges.length > shown.length ? { moreChildren: true as const } : {}),
    ...(want.attributes
      ? {
          attributes: Object.fromEntries(
            Object.entries(raw.Attributes ?? {}).filter(([name, value]) =>
              want.attributeNames
                ? want.attributeNames.includes(name)
                : // TM1 fills Caption with the name when it has no value.
                  !(name === "Caption" && value === raw.Name),
            ),
          ),
        }
      : {}),
  };
}

export class ElementService {
  constructor(
    private readonly http: TM1HttpClient,
    private readonly cells: CellService,
    private readonly batch: BatchService,
  ) {}

  /**
   * Delete many elements of one hierarchy, one DELETE per element via `$batch`.
   *
   * Never all-or-nothing: TM1's `$batch` is non-atomic, so each element gets
   * its own result and one missing name does not stop the rest. A systemic
   * failure (auth, transport) still aborts the call.
   */
  async deleteMany(
    dimensionName: string,
    hierarchyName: string,
    elementNames: string[],
  ): Promise<ElementDeleteResult[]> {
    const pathOf = (name: string) =>
      `/api/v1/Dimensions('${odataKey(dimensionName)}')/Hierarchies('${odataKey(hierarchyName)}')/Elements('${odataKey(name)}')`;
    const failed = (elementName: string, e: TM1Error): ElementDeleteResult => ({
      elementName,
      deleted: false,
      error: { code: e.code, message: e.message },
    });
    const results = await this.batch.execute(
      elementNames.map((name, i): BatchRequest => ({
        id: `d${i}`,
        method: "DELETE",
        path: pathOf(name),
      })),
    );
    const byIndex = new Map(results.map((r) => [Number(r.id.slice(1)), r]));
    return elementNames.map((elementName, i): ElementDeleteResult => {
      const r = byIndex.get(i);
      if (r === undefined)
        return failed(
          elementName,
          new TM1Error({
            code: TM1ErrorCode.TM1_ERROR,
            message: "No sub-response for this element in the $batch reply.",
          }),
        );
      return r.ok
        ? { elementName, deleted: true }
        : failed(elementName, r.error);
    });
  }

  /**
   * Scan element names in a hierarchy with a hard cap, paginating server-side.
   *
   * A single bulk Elements fetch can exceed V8's max string length on large
   * dimensions (response.text() buffers the whole body into one string), so
   * this probes the total via $count on the first page, then pages by
   * `pageSize` until either `maxScan` names are collected or the hierarchy is
   * exhausted. Callers learn the true `total` and whether the scan was
   * `truncated` — never a silent skip. Owns the V8-string-limit workaround so
   * tools don't reimplement raw OData paging.
   *
   * `opts.filter` narrows the scan to names matching an OData predicate, and
   * changes what the numbers mean: the server then evaluates every element and
   * returns only the matches, so `scanned` becomes the hierarchy total (the
   * server checked all of it) and `truncated` reports a capped MATCH set
   * rather than a partial walk. That is the difference between an audit that
   * examines the first 100k names and one that examines the dimension —
   * see src/lib/naming/odata-filter.ts.
   *
   * GET /api/v1/Dimensions('{d}')/Hierarchies('{h}')/Elements?$select=Name&$orderby=Name
   */
  async scanElementNames(
    dimensionName: string,
    hierarchyName: string,
    opts: {
      pageSize: number;
      maxScan: number;
      filter?: string;
      /**
       * Hierarchy size, when the caller already knows it. With a filter the
       * response counts MATCHES, so the scope figure would otherwise cost an
       * extra request per hierarchy — and the dimension listing can carry it
       * for free via a nested $count.
       */
      scopeTotal?: number;
    },
  ): Promise<{
    names: string[];
    total: number;
    scanned: number;
    truncated: boolean;
  }> {
    const { pageSize, maxScan, filter, scopeTotal } = opts;
    const hierarchyPath = `/api/v1/Dimensions('${odataKey(dimensionName)}')/Hierarchies('${odataKey(hierarchyName)}')`;
    // $orderby is mandatory with $skip — see odata-page.ts.
    const basePath =
      `${hierarchyPath}/Elements?$select=Name&$orderby=Name&$top=${pageSize}` +
      (filter ? `&$filter=${encodeURIComponent(filter)}` : "");

    // First page carries $count=true so we learn the total in one round-trip
    // without the /$count endpoint (TM1 v11 returns text/plain there and
    // rejects the Accept: application/json the shared HTTP client sends).
    const firstPage = await this.http.request<{
      "@odata.count"?: number;
      value: Array<{ Name: string }>;
    }>("GET", `${basePath}&$skip=0&$count=true`);

    const total = firstPage["@odata.count"] ?? firstPage.value.length;
    const scanLimit = Math.min(total, maxScan);
    const names: string[] = [];

    const firstSliceEnd = Math.min(firstPage.value.length, scanLimit);
    for (let i = 0; i < firstSliceEnd; i++) {
      names.push(firstPage.value[i]!.Name);
    }
    let skip = firstPage.value.length;
    let lastPageSize = firstPage.value.length;
    while (lastPageSize === pageSize && names.length < scanLimit) {
      const page = await this.http.request<{ value: Array<{ Name: string }> }>(
        "GET",
        `${basePath}&$skip=${skip}`,
      );
      const remaining = scanLimit - names.length;
      const sliceEnd = Math.min(page.value.length, remaining);
      for (let i = 0; i < sliceEnd; i++) {
        names.push(page.value[i]!.Name);
      }
      lastPageSize = page.value.length;
      skip += page.value.length;
    }

    if (filter === undefined) {
      return {
        names,
        total,
        scanned: names.length,
        truncated: total > maxScan,
      };
    }

    // With a filter, `total` above counted the MATCHES. The caller still wants
    // to report how large the hierarchy was; when it already knows, that costs
    // nothing, otherwise one 145-byte probe.
    let inScope = scopeTotal;
    if (inScope === undefined) {
      const scopeProbe = await this.http.request<{ "@odata.count"?: number }>(
        "GET",
        `${hierarchyPath}/Elements?$select=Name&$top=0&$count=true`,
      );
      inScope = scopeProbe["@odata.count"] ?? total;
    }
    return {
      names,
      total: inScope,
      scanned: inScope,
      truncated: total > maxScan,
    };
  }

  /**
   * Type of one element, or null when the hierarchy has no such element.
   * Keyed lookup, so TM1 applies its own case- and space-insensitive name
   * matching and answers with the stored spelling.
   * GET /api/v1/Dimensions('{d}')/Hierarchies('{h}')/Elements('{name}')?$select=Name,Type
   */
  async getType(
    dimensionName: string,
    hierarchyName: string,
    elementName: string,
  ): Promise<{ name: string; type: string } | null> {
    try {
      const e = await this.http.request<{
        Name: string;
        Type: number | string;
      }>(
        "GET",
        `/api/v1/Dimensions('${odataKey(dimensionName)}')/Hierarchies('${odataKey(hierarchyName)}')/Elements('${odataKey(elementName)}')?$select=Name,Type`,
      );
      return { name: e.Name, type: normalizeElementType(e.Type) };
    } catch (err) {
      if (err instanceof TM1Error && err.code === TM1ErrorCode.NOT_FOUND) {
        return null;
      }
      throw err;
    }
  }

  /**
   * Which of `names` are consolidated (Type 3) in this hierarchy.
   *
   * One filtered request per chunk of names rather than a GET per element:
   * the server evaluates `Type eq 3 and (Name eq ...)` and answers with the
   * hits only, so the response is bounded by the consolidations among the
   * names asked about, never by the size of the hierarchy.
   *
   * GET /api/v1/Dimensions('{d}')/Hierarchies('{h}')/Elements?$select=Name&$filter=...
   */
  async consolidatedAmong(
    dimensionName: string,
    hierarchyName: string,
    names: string[],
  ): Promise<string[]> {
    const hits: string[] = [];
    for (let i = 0; i < names.length; i += CONSOLIDATED_PROBE_CHUNK) {
      const clause = names
        .slice(i, i + CONSOLIDATED_PROBE_CHUNK)
        .map(
          (n) =>
            `replace(tolower(Name),' ','') eq '${escapeOdataLiteral(tm1NameKey(n))}'`,
        )
        .join(" or ");
      const filter = encodeURIComponent(`Type eq 3 and (${clause})`);
      const page = await this.http.request<{ value: Array<{ Name: string }> }>(
        "GET",
        `/api/v1/Dimensions('${odataKey(dimensionName)}')/Hierarchies('${odataKey(hierarchyName)}')/Elements?$select=Name&$filter=${filter}`,
      );
      for (const e of page.value) hits.push(e.Name);
    }
    return hits;
  }

  /** Details of the named elements that exist, in no particular order. */
  async getDetailsByName(
    dimensionName: string,
    hierarchyName: string,
    names: readonly string[],
    want: ElementDetailOptions,
  ): Promise<ElementDetails[]> {
    const keys = [...new Set(names.map(tm1NameKey))];
    const out: ElementDetails[] = [];
    for (let i = 0; i < keys.length; i += CONSOLIDATED_PROBE_CHUNK) {
      const filter = keys
        .slice(i, i + CONSOLIDATED_PROBE_CHUNK)
        .map(
          (k) => `replace(tolower(Name),' ','') eq '${escapeOdataLiteral(k)}'`,
        )
        .join(" or ");
      const page = await this.http.request<{ value: RawElementDetails[] }>(
        "GET",
        `/api/v1/Dimensions('${odataKey(dimensionName)}')/Hierarchies('${odataKey(hierarchyName)}')/Elements?${detailQuery(want)}&$filter=${encodeURIComponent(filter)}`,
      );
      out.push(...page.value.map((e) => toElementDetails(e, want)));
    }
    return out;
  }

  /**
   * One page of elements with their details, in hierarchy order, or in the
   * order of the consolidation when `parent` is given.
   */
  async listDetails(
    dimensionName: string,
    hierarchyName: string,
    where: {
      type?: "Numeric" | "String" | "Consolidated";
      level?: number;
      parent?: string;
      top: number;
      skip: number;
    },
    want: ElementDetailOptions,
  ): Promise<{ total: number; elements: ElementDetails[] }> {
    const hierarchy = `/api/v1/Dimensions('${odataKey(dimensionName)}')/Hierarchies('${odataKey(hierarchyName)}')`;
    const source =
      where.parent === undefined
        ? `${hierarchy}/Elements`
        : `${hierarchy}/Elements('${odataKey(where.parent)}')/Components`;
    const clauses = [
      ...(where.type ? [`Type eq ${ELEMENT_TYPE_CODES[where.type]}`] : []),
      ...(where.level !== undefined ? [`Level eq ${where.level}`] : []),
    ];
    const page = await this.http.request<{
      "@odata.count"?: number;
      value: RawElementDetails[];
    }>(
      "GET",
      `${source}?${detailQuery(want)}` +
        (clauses.length > 0
          ? `&$filter=${encodeURIComponent(clauses.join(" and "))}`
          : "") +
        (where.parent === undefined ? "&$orderby=Index" : "") +
        `&$top=${where.top}&$skip=${where.skip}&$count=true`,
    );
    return {
      total: page["@odata.count"] ?? where.skip + page.value.length,
      elements: page.value.map((e) => toElementDetails(e, want)),
    };
  }

  private async readTypes(
    baseUrl: string,
  ): Promise<Map<string, { name: string; type: string }>> {
    const map = new Map<string, { name: string; type: string }>();
    const PAGE = 10000;
    for (let skip = 0; ; skip += PAGE) {
      const resp = await this.http.request<{
        value?: Array<{ Name: string; Type: number | string }>;
      }>(
        "GET",
        `${baseUrl}?$select=Name,Type&$orderby=Name&$top=${PAGE}&$skip=${skip}`,
      );
      const batch = resp.value ?? [];
      for (const e of batch) {
        map.set(tm1NameKey(e.Name), {
          name: e.Name,
          type: normalizeElementType(e.Type),
        });
      }
      if (batch.length < PAGE) break;
    }
    return map;
  }

  private async checkComponents(
    hierBaseUrl: string,
    serverTypes: Map<string, { name: string; type: string }>,
    lastOf: Map<string, ElementCreate>,
    kidsAt: Map<string, NonNullable<ElementCreate["components"]>>,
  ): Promise<void> {
    if (kidsAt.size === 0) return;

    const displayName = (k: string): string =>
      lastOf.get(k)?.name ?? serverTypes.get(k)?.name ?? k;

    let needServerEdges = false;
    for (const [ownerKey, kids] of kidsAt) {
      const ownerName = displayName(ownerKey);
      for (const c of kids) {
        const ck = tm1NameKey(c.name);
        const cType = lastOf.get(ck)?.type ?? serverTypes.get(ck)?.type;
        if (!cType) {
          throw new TM1Error({
            code: TM1ErrorCode.VALIDATION_ERROR,
            message: `Consolidated element '${ownerName}' references missing child '${c.name}'.`,
          });
        }
        if (cType === "String") {
          throw new TM1Error({
            code: TM1ErrorCode.VALIDATION_ERROR,
            message: `Consolidated element '${ownerName}' cannot contain String child '${c.name}'.`,
          });
        }
        if (
          !kidsAt.has(ck) &&
          cType === "Consolidated" &&
          serverTypes.get(ck)?.type === "Consolidated"
        ) {
          needServerEdges = true;
        }
      }
    }

    const adj = new Map<string, string[]>();
    if (needServerEdges) {
      const edgesResp = await this.http.request<{
        value?: Array<{ ParentName: string; ComponentName: string }>;
      }>("GET", `${hierBaseUrl}/Edges?$select=ParentName,ComponentName`);
      for (const edge of edgesResp.value ?? []) {
        const pk = tm1NameKey(edge.ParentName);
        if (kidsAt.has(pk)) continue;
        const fin = lastOf.get(pk);
        if (fin && fin.type !== "Consolidated") continue;
        const list = adj.get(pk);
        const ck = tm1NameKey(edge.ComponentName);
        if (list) list.push(ck);
        else adj.set(pk, [ck]);
      }
    }

    for (const [ownerKey, kids] of kidsAt) {
      adj.set(
        ownerKey,
        kids.map((c) => tm1NameKey(c.name)),
      );
    }

    // O(V + E) 3-color DFS with a single mutable pathKeys stack.
    const color = new Map<string, 1 | 2>();
    const pathKeys: string[] = [];
    const dfs = (u: string): void => {
      color.set(u, 1);
      pathKeys.push(u);
      for (const v of adj.get(u) ?? []) {
        const c = color.get(v);
        if (c === 1) {
          const idx = pathKeys.indexOf(v);
          const cycle = [...pathKeys.slice(idx), v].map(displayName);
          throw new TM1Error({
            code: TM1ErrorCode.VALIDATION_ERROR,
            message: `Cycle detected in consolidation hierarchy: ${cycle.join(" -> ")}.`,
          });
        }
        if (c === undefined) {
          dfs(v);
        }
      }
      pathKeys.pop();
      color.set(u, 2);
    };

    for (const startKey of kidsAt.keys()) {
      if (!color.has(startKey)) dfs(startKey);
    }
  }

  private async checkTypeChanges(
    baseUrl: string,
    serverTypes: Map<string, { name: string; type: string }>,
    firsts: ElementCreate[],
    lastOf: Map<string, ElementCreate>,
    allowStructureLoss: boolean,
  ): Promise<Array<{ name: string; from: string; to: string }>> {
    const typeChanges: Array<{ name: string; from: string; to: string }> = [];
    const needProbe: Array<{
      srvName: string;
      name: string;
      from: string;
      to: string;
    }> = [];

    for (const first of firsts) {
      const k = tm1NameKey(first.name);
      const srv = serverTypes.get(k);
      if (!srv) continue;
      const fin = lastOf.get(k)!;
      if (srv.type === fin.type) continue;
      typeChanges.push({ name: fin.name, from: srv.type, to: fin.type });
      if (
        fin.type === "String" ||
        (srv.type === "Consolidated" && !allowStructureLoss)
      ) {
        needProbe.push({
          srvName: srv.name,
          name: fin.name,
          from: srv.type,
          to: fin.type,
        });
      }
    }

    if (needProbe.length > 0) {
      const probed = await this.batch.execute(
        needProbe.map((item, i): BatchRequest => ({
          id: `p${i}`,
          method: "GET",
          path: `${baseUrl}('${odataKey(item.srvName)}')?$select=Name&$expand=Parents($select=Name),Components($select=Name)`,
        })),
      );
      for (let i = 0; i < probed.length; i++) {
        const r = probed[i]!;
        if (!r.ok) throw r.error;
        const item = needProbe[i]!;
        const body = (r.body ?? {}) as {
          Parents?: Array<{ Name: string }>;
          Components?: Array<{ Name: string }>;
        };
        const parents = body.Parents ?? [];
        const components = body.Components ?? [];
        if (item.to === "String" && parents.length > 0) {
          throw new TM1Error({
            code: TM1ErrorCode.VALIDATION_ERROR,
            message: `Cannot change '${item.name}' to String while it has parent consolidation(s): ${parents.map((p) => p.Name).join(", ")}.`,
          });
        }
        if (
          !allowStructureLoss &&
          item.from === "Consolidated" &&
          item.to !== "Consolidated" &&
          components.length > 0
        ) {
          throw new TM1Error({
            code: TM1ErrorCode.VALIDATION_ERROR,
            message: `Changing Consolidated element '${item.name}' to ${item.to} would drop ${components.length} child component(s). Pass allowStructureLoss=true to proceed.`,
          });
        }
      }
    }

    return typeChanges;
  }

  private async computeChildrenReplaced(
    baseUrl: string,
    serverTypes: Map<string, { name: string; type: string }>,
    owners: ElementCreate[],
    kidsAt: Map<string, NonNullable<ElementCreate["components"]>>,
  ): Promise<Array<{ parent: string; existing: string[]; dropped: string[] }>> {
    const existingOwners = owners.filter(
      (fin) => serverTypes.get(tm1NameKey(fin.name))?.type === "Consolidated",
    );
    if (existingOwners.length === 0) return [];

    const results = await this.batch.execute(
      existingOwners.map((fin, i): BatchRequest => ({
        id: `r${i}`,
        method: "GET",
        path: `${baseUrl}('${odataKey(fin.name)}')/Components?$select=Name`,
      })),
    );
    const replaced: Array<{
      parent: string;
      existing: string[];
      dropped: string[];
    }> = [];
    for (let i = 0; i < results.length; i++) {
      const r = results[i]!;
      if (!r.ok) throw r.error;
      const fin = existingOwners[i]!;
      const existing = (
        (r.body as { value?: Array<{ Name: string }> } | null)?.value ?? []
      ).map((x) => x.Name);
      const keep = new Set(
        kidsAt.get(tm1NameKey(fin.name))!.map((c) => tm1NameKey(c.name)),
      );
      const dropped = existing.filter((n) => !keep.has(tm1NameKey(n)));
      if (dropped.length > 0) {
        replaced.push({ parent: fin.name, existing, dropped });
      }
    }
    return replaced;
  }

  /**
   * Bulk upsert elements into a hierarchy:
   * 1. Deduplicate repeated names by `tm1NameKey` (keeping first-seen Index order and last-seen Type).
   * 2. Read existing element types upfront (fail-closed).
   * 3. Validate components (missing children, String children, cycles incl. server Edges).
   * 4. Validate type changes (String under consolidation, structure loss unless `allowStructureLoss`).
   * 5. On `dryRun`, return `{ typeChanges, plan }` without writing.
   * 6. Create missing elements in one atomic `POST /Elements` JSON array.
   * 7. Batch-PATCH type changes, then Components, then non-1 Edge weights.
   */
  async bulkUpsert(
    dimensionName: string,
    hierarchyName: string,
    elements: ElementCreate[],
    opts: BulkUpsertOptions = {},
  ): Promise<BulkUpsertResult> {
    const allowStructureLoss = opts.allowStructureLoss ?? false;
    const dryRun = opts.dryRun ?? false;
    if (elements.length === 0) {
      return dryRun
        ? {
            typeChanges: [],
            plan: {
              create: [],
              update: [],
              typeChanges: [],
              childrenReplaced: [],
            },
          }
        : { typeChanges: [] };
    }

    const hierBaseUrl = `/api/v1/Dimensions('${odataKey(dimensionName)}')/Hierarchies('${odataKey(hierarchyName)}')`;
    const baseUrl = `${hierBaseUrl}/Elements`;

    // 1. Deduplicate repeated names by tm1NameKey.
    const firstOf = new Map<string, ElementCreate>();
    const firsts: ElementCreate[] = [];
    const lastOf = new Map<string, ElementCreate>();
    const rawKids = new Map<string, NonNullable<ElementCreate["components"]>>();
    for (const el of elements) {
      const k = tm1NameKey(el.name);
      if (!firstOf.has(k)) {
        firstOf.set(k, el);
        firsts.push(el);
      }
      lastOf.set(k, el);
      if (
        el.type === "Consolidated" &&
        el.components &&
        el.components.length > 0
      ) {
        rawKids.set(k, el.components);
      }
    }

    const kidsAt = new Map<string, NonNullable<ElementCreate["components"]>>();
    const owners: ElementCreate[] = [];
    for (const first of firsts) {
      const k = tm1NameKey(first.name);
      const fin = lastOf.get(k)!;
      if (fin.type === "Consolidated") {
        const kids = rawKids.get(k);
        if (kids && kids.length > 0) {
          kidsAt.set(k, kids);
          owners.push(fin);
        }
      }
    }

    // 2. Single upfront readTypes (fail-closed).
    const serverTypes = await this.readTypes(baseUrl);

    // 3. Upfront component & cycle validation.
    await this.checkComponents(hierBaseUrl, serverTypes, lastOf, kidsAt);

    // 4. Upfront type-change validation.
    const typeChanges = await this.checkTypeChanges(
      baseUrl,
      serverTypes,
      firsts,
      lastOf,
      allowStructureLoss,
    );

    // 5. Dry-run preview without writing.
    if (dryRun) {
      const create = firsts
        .filter((el) => !serverTypes.has(tm1NameKey(el.name)))
        .map((el) => lastOf.get(tm1NameKey(el.name))!.name);
      const update = firsts
        .filter((el) => serverTypes.has(tm1NameKey(el.name)))
        .map((el) => lastOf.get(tm1NameKey(el.name))!.name);
      const childrenReplaced = await this.computeChildrenReplaced(
        baseUrl,
        serverTypes,
        owners,
        kidsAt,
      );
      return {
        typeChanges,
        plan: { create, update, typeChanges, childrenReplaced },
      };
    }

    // 6. Create missing elements in firsts order via ONE atomic POST JSON array.
    const toCreate = firsts
      .filter((el) => !serverTypes.has(tm1NameKey(el.name)))
      .map((el) => {
        const fin = lastOf.get(tm1NameKey(el.name))!;
        return { Name: fin.name, Type: fin.type };
      });
    if (toCreate.length > 0) {
      await this.http.request<unknown>("POST", baseUrl, toCreate);
    }

    // 7a. Batch-PATCH existing type changes.
    if (typeChanges.length > 0) {
      const patches: BatchRequest[] = typeChanges.map((tc, i) => ({
        id: `t${i}`,
        method: "PATCH",
        path: `${baseUrl}('${odataKey(tc.name)}')`,
        body: { Type: tc.to },
      }));
      throwFirstFailure(await this.batch.execute(patches), (id) =>
        Number(id.slice(1)),
      );
    }

    // 7b. Batch-PATCH Components for owners.
    if (owners.length > 0) {
      const components: BatchRequest[] = owners.map((fin, i) => {
        const kids = kidsAt.get(tm1NameKey(fin.name))!;
        return {
          id: `c${i}`,
          method: "PATCH",
          path: `${baseUrl}('${odataKey(fin.name)}')`,
          body: {
            Components: kids.map((c) => ({
              "@odata.id": `Dimensions('${odataKey(dimensionName)}')/Hierarchies('${odataKey(hierarchyName)}')/Elements('${odataKey(c.name)}')`,
              Weight: c.weight,
            })),
          },
        };
      });
      throwFirstFailure(await this.batch.execute(components), (id) =>
        Number(id.slice(1)),
      );
    }

    // 7c. Batch-PATCH non-1 Edges weights.
    const edges: BatchRequest[] = [];
    for (const fin of owners) {
      const kids = kidsAt.get(tm1NameKey(fin.name))!;
      for (const c of kids) {
        if (c.weight === undefined || c.weight === 1) continue;
        edges.push({
          id: `w${edges.length}`,
          method: "PATCH",
          path: `${hierBaseUrl}/Edges(ParentName='${odataKey(fin.name)}',ComponentName='${odataKey(c.name)}')`,
          body: { Weight: c.weight },
        });
      }
    }
    if (edges.length > 0) {
      throwFirstFailure(await this.batch.execute(edges), (id) =>
        Number(id.slice(1)),
      );
    }

    return { typeChanges };
  }

  /**
   * List element-attribute definitions for a hierarchy.
   * GET /api/v1/Dimensions('{d}')/Hierarchies('{h}')/ElementAttributes
   */
  async listAttributes(
    dimensionName: string,
    hierarchyName: string,
  ): Promise<Array<{ name: string; type: "Numeric" | "String" | "Alias" }>> {
    const path = `/api/v1/Dimensions('${odataKey(dimensionName)}')/Hierarchies('${odataKey(hierarchyName)}')/ElementAttributes`;
    const response = await this.http.request<{
      value: Array<{ Name: string; Type: string }>;
    }>("GET", path);
    return response.value.map((a) => ({
      name: a.Name,
      type: a.Type as "Numeric" | "String" | "Alias",
    }));
  }

  /**
   * Case-insensitive substring search over element names, Alias attribute
   * values and the String attributes named in `stringAttributes`. OData cannot do this: `$filter`
   * on `Attributes/X` fails with error 278 ("did not resolve to a value of
   * type string") on v11, so the match runs as an MDX FILTER on the server.
   * `Cardinality` counts the whole match set while `Tuples($top)` caps what
   * comes back, so `total` is exact without fetching every match.
   *
   * Every searched attribute costs one `Properties()` per element. Measured
   * on 160,666 elements: name plus alias 0.65 s, +0.07 s per String
   * attribute; the VS Code extension saw 0.9 s for one attribute and 2.3 s
   * for all on 1.63 million. Hence Alias only by default, String attributes
   * on request; names that are not String attributes are ignored.
   *
   * POST /api/v1/ExecuteMDXSetExpression
   */
  async searchElements(
    dimensionName: string,
    hierarchyName: string,
    searchTerm: string,
    topN: number,
    stringAttributes: readonly string[] = [],
  ): Promise<{
    total: number;
    elements: Array<{
      name: string;
      type: string;
      level: number;
      matchedOn: string;
      matchedValue: string;
    }>;
  }> {
    const attrs = (await this.listAttributes(dimensionName, hierarchyName))
      .filter(
        (a) =>
          a.type === "Alias" ||
          (a.type === "String" &&
            stringAttributes.some((s) => tm1NameEquals(s, a.name))),
      )
      .map((a) => a.name);
    const term = searchTerm.toLowerCase();
    const member = `[${escapeMdxName(dimensionName)}].[${escapeMdxName(hierarchyName)}].CurrentMember`;
    // MDX string literals escape `"` by doubling it.
    const lit = (s: string) => `"${s.replace(/"/g, '""')}"`;
    const tests = [
      `${member}.Name`,
      ...attrs.map((a) => `${member}.Properties(${lit(a)})`),
    ].map((expr) => `INSTR(1, LCASE(${expr}), ${lit(term)}) > 0`);
    const mdx = `{FILTER(TM1SUBSETALL([${escapeMdxName(dimensionName)}].[${escapeMdxName(hierarchyName)}]), ${tests.join(" OR ")})}`;
    const response = await this.http.request<{
      Cardinality: number;
      Tuples: Array<{
        Members: Array<{
          Name: string;
          Attributes?: Record<string, unknown>;
          Element: { Type: string; Level: number };
        }>;
      }>;
    }>(
      "POST",
      `/api/v1/ExecuteMDXSetExpression?$select=Cardinality&$expand=Tuples($top=${topN};$expand=Members($select=Name,Attributes;$expand=Element($select=Type,Level)))`,
      { MDX: mdx },
    );
    const elements = response.Tuples.map((t) => {
      const m = t.Members[0]!;
      const base = {
        name: m.Name,
        type: m.Element.Type,
        level: m.Element.Level,
      };
      if (m.Name.toLowerCase().includes(term)) {
        return { ...base, matchedOn: "Name", matchedValue: m.Name };
      }
      // Attributes carries only non-empty values; the server already
      // proved one of them matches.
      const hit = attrs.find((a) =>
        String(m.Attributes?.[a] ?? "")
          .toLowerCase()
          .includes(term),
      );
      return {
        ...base,
        matchedOn: hit ?? "Name",
        matchedValue: hit ? String(m.Attributes![hit]) : m.Name,
      };
    });
    return { total: response.Cardinality, elements };
  }

  /**
   * Attribute values for a window of elements — every element of the
   * dimension's default hierarchy, name-sorted, `limit` at a time. One MDX
   * against `}ElementAttributes_{Dim}` with the window pushed into the row set
   * (`SUBSET(TM1SORT(TM1SUBSETALL(...)))`), so the query text stays short no
   * matter how many elements a page holds — TM1's request entity limit can be
   * as low as 32 KB. `total` comes from `$count` on the Elements collection.
   *
   * `attributeNames` narrows the columns; omitted, every attribute is read.
   */
  async getAttributeValuesPage(
    dimensionName: string,
    opts: { offset: number; limit: number; attributeNames?: string[] },
  ): Promise<{
    total: number;
    items: Array<{ elementName: string; values: Record<string, CellValue> }>;
  }> {
    const countPath = `/api/v1/Dimensions('${odataKey(dimensionName)}')/Hierarchies('${odataKey(dimensionName)}')/Elements?$select=Name&$top=1&$count=true`;
    const counted = await this.http.request<{ "@odata.count"?: number }>(
      "GET",
      countPath,
    );
    const total = counted["@odata.count"] ?? 0;
    if (opts.limit === 0 || opts.offset >= total) return { total, items: [] };

    const dim = escapeMdxName(dimensionName);
    const attrDim = `[}ElementAttributes_${dim}].[}ElementAttributes_${dim}]`;
    const columns =
      opts.attributeNames && opts.attributeNames.length > 0
        ? `{${opts.attributeNames.map((a) => `${attrDim}.[${escapeMdxName(a)}]`).join(", ")}}`
        : `{TM1SUBSETALL(${attrDim})}`;
    const mdx =
      `SELECT ${columns} ON COLUMNS, ` +
      `SUBSET(TM1SORT({TM1SUBSETALL([${dim}].[${dim}])}, ASC), ${opts.offset}, ${opts.limit}) ON ROWS ` +
      `FROM [}ElementAttributes_${dim}]`;
    const result = await this.cells.executeMdx(mdx);
    const attrs = (result.axes[0]?.tuples ?? []).map(
      (t) => t.members[0]?.name ?? "",
    );
    const rows = result.axes[1]?.tuples ?? [];
    // Cells are row-major: cell (r, c) sits at r * columns + c.
    const items = rows.map((t, r) => {
      const values: Record<string, CellValue> = {};
      attrs.forEach((a, c) => {
        values[a] = result.cells[r * attrs.length + c]?.value ?? null;
      });
      return { elementName: t.members[0]?.name ?? "", values };
    });
    return { total, items };
  }

  async updateAttributeValues(
    dimensionName: string,
    updates: Array<{
      elementName: string;
      attributeName: string;
      value: number | string;
    }>,
    hierarchyName: string = dimensionName,
  ): Promise<void> {
    if (updates.length === 0) return;
    const attrs = await this.listAttributes(dimensionName, hierarchyName);
    const types = new Map(attrs.map((a) => [tm1NameKey(a.name), a.type]));
    const cells = updates.map((u) => {
      const type = types.get(tm1NameKey(u.attributeName));
      if (type === undefined) {
        throw new TM1Error({
          code: TM1ErrorCode.NOT_FOUND,
          message:
            attrs.length === 0
              ? `Dimension '${dimensionName}' has no attributes; create '${u.attributeName}' first with tm1_rest_write POST Dimensions('${dimensionName}')/Hierarchies('${dimensionName}')/ElementAttributes.`
              : `Attribute '${u.attributeName}' does not exist on dimension '${dimensionName}'. Existing: ${attrs.map((a) => a.name).join(", ")}.`,
        });
      }
      let value: number | string = String(u.value);
      if (type === "Numeric") {
        const n =
          typeof u.value === "number" ? u.value : Number(u.value.trim());
        if (u.value === "" || !Number.isFinite(n)) {
          throw new TM1Error({
            code: TM1ErrorCode.VALIDATION_ERROR,
            message: `Attribute '${u.attributeName}' is Numeric; '${String(u.value)}' (element '${u.elementName}') is not a number.`,
          });
        }
        value = n;
      }
      // Qualified for the same reason as getAttributeValues; writeCells passes
      // a `[Dim].[Hier].[Elem]` coordinate through unchanged.
      const member = `[${escapeMdxName(dimensionName)}].[${escapeMdxName(hierarchyName)}].[${escapeMdxName(u.elementName)}]`;
      return { elements: [member, u.attributeName], value };
    });
    await this.cells.writeCells(
      `}ElementAttributes_${dimensionName}`,
      [dimensionName, `}ElementAttributes_${dimensionName}`],
      cells,
    );
  }

  /**
   * Does an element resolve in a hierarchy the way TI would resolve it?
   * The key lookup is TM1's own name resolution: case- and space-insensitive,
   * and it accepts an alias (verified on 11.8.03500: 'northamerica' and the
   * alias 'NA' both resolve 'North America'). 404 → false; anything else,
   * including a denial, is rethrown — "you may not look" is not "missing".
   * GET /api/v1/Dimensions('{d}')/Hierarchies('{h}')/Elements('{e}')?$select=Name
   */
  async exists(
    dimensionName: string,
    hierarchyName: string,
    elementName: string,
  ): Promise<boolean> {
    try {
      await this.http.request<{ Name: string }>(
        "GET",
        `/api/v1/Dimensions('${odataKey(dimensionName)}')/Hierarchies('${odataKey(hierarchyName)}')/Elements('${odataKey(elementName)}')?$select=Name`,
      );
      return true;
    } catch (e) {
      if (e instanceof TM1Error && e.code === TM1ErrorCode.NOT_FOUND)
        return false;
      throw e;
    }
  }
}
