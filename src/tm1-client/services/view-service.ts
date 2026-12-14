// View domain service. Owns the OData calls under
// /api/v1/Cubes('{c}')/Views and /PrivateViews — list, create (MDX-based),
// delete, execute (getView), and the structural definition (getDefinition)
// that returns either MDX or NativeView (titles/columns/rows) without
// executing.
//
// See docs/ARCHITECTURE.md for the layering.
import { TM1Error, TM1ErrorCode } from "../../types.js";
import type {
  CellMetadataProperty,
  CubeView,
  ViewDefinition,
  ViewResult,
} from "../../types.js";
import type { RequestOptions, TM1HttpClient } from "../http.js";
import { withSandboxParam } from "../../lib/sandbox-policy.js";
import {
  buildCellsExpand,
  freeCellset,
  transformCellsetResponse,
  type RawCellsetResponse,
} from "./cellset-transform.js";
import { rethrowIfSystemicOrDenied } from "./fallback.js";
import { odataKey } from "./odata-page.js";

export class ViewService {
  constructor(private readonly http: TM1HttpClient) {}

  /**
   * List public + private views on a cube. Each view's MDX is included if it
   * is an MDXView; native views surface with mdx=undefined.
   * GET /api/v1/Cubes('{c}')/Views + /PrivateViews
   */
  async list(cubeName: string): Promise<CubeView[]> {
    // Public and private scopes are independent collections — issue both at
    // once instead of paying two serial round-trips. Each keeps its own
    // rethrow/swallow behaviour, and the results are concatenated in the
    // original order (public first), so callers see no change but the wait.
    //
    // MDX stays in the $select: callers read it from the
    // response, so dropping it to save bytes would be a breaking output change,
    // not an optimisation.
    const fetchScope = async (
      collection: "Views" | "PrivateViews",
      isPrivate: boolean,
    ): Promise<CubeView[]> => {
      try {
        const res = await this.http.request<{
          value: Array<{ Name: string; MDX?: string }>;
        }>(
          "GET",
          `/api/v1/Cubes('${odataKey(cubeName)}')/${collection}?$select=Name,MDX`,
        );
        return res.value.map((v) => ({
          name: v.Name,
          mdx: v.MDX,
          private: isPrivate,
        }));
      } catch (e) {
        // An empty list here is indistinguishable from "this cube has no
        // views", so a denial must NOT be swallowed — "you may not see them" is
        // a different answer and the caller has to be told. Same reasoning the
        // transaction-log window already uses. What stays swallowed is the case
        // the catch was written for: a scope this server does not expose at all
        // (404 on /PrivateViews), which really is "not there".
        rethrowIfSystemicOrDenied(e);
        return [];
      }
    };

    const [pub, priv] = await Promise.all([
      fetchScope("Views", false),
      fetchScope("PrivateViews", true),
    ]);
    return [...pub, ...priv];
  }

  /**
   * Execute a named public or private view and return its cells + axes. Cells
   * paginate server-side via $top/$skip (mirrors CellService.executeMdx) so
   * wide/tall views don't dump their whole cellset; totalCellCount stays exact
   * (product of axis tuple counts) regardless of the slice.
   * POST /api/v1/Cubes('{c}')/(Views|PrivateViews)('{v}')/tm1.Execute
   */
  async getView(
    cubeName: string,
    viewName: string,
    top?: number,
    skip?: number,
    opts?: RequestOptions,
    viewOpts?: {
      isPrivate?: boolean;
      sandbox?: string;
      cellProperties?: readonly CellMetadataProperty[];
    },
  ): Promise<ViewResult> {
    const cellsExpand = buildCellsExpand(top, skip, viewOpts?.cellProperties);
    const collection = viewOpts?.isPrivate ? "PrivateViews" : "Views";

    const axesExpand =
      "Axes($expand=Tuples($expand=Members($select=Name;$expand=Hierarchy($select=Name))))";
    const path = withSandboxParam(
      `/api/v1/Cubes('${odataKey(cubeName)}')/${collection}('${odataKey(viewName)}')/tm1.Execute?$expand=${cellsExpand},${axesExpand}`,
      viewOpts?.sandbox,
    );

    const response = await this.http.request<
      RawCellsetResponse & { ID: string }
    >("POST", path, undefined, { ...opts, cancellable: true });

    try {
      const mdxResult = transformCellsetResponse(response);

      return {
        cubeName,
        viewName,
        ...(viewOpts?.isPrivate ? { private: true } : {}),
        cells: mdxResult.cells,
        axes: mdxResult.axes,
        totalCellCount: mdxResult.totalCellCount,
      };
    } finally {
      // Cellsets are session-scoped and never auto-expire while keep-alive holds
      // the session open; free the read-path cellset best-effort so it doesn't
      // leak TM1 server memory indefinitely (mirrors TM1py's delete_cellset).
      await freeCellset(this.http, response.ID, viewOpts?.sandbox);
    }
  }

  /**
   * Return the structural definition of a view (MDX expression OR native
   * axes) WITHOUT executing it. Tries the public view first and falls back to
   * the private one.
   * GET /api/v1/Cubes('X')/Views('Y') with tm1.NativeView/* expands.
   */
  async getDefinition(
    cubeName: string,
    viewName: string,
  ): Promise<ViewDefinition> {
    type RawSubset = {
      Name?: string;
      Expression?: string;
      Hierarchy?: { Name?: string; Dimension?: { Name?: string } };
    };
    type RawAxis = { Subset?: RawSubset };
    type RawTitle = RawAxis & { Selected?: { Name?: string } };
    type RawBase = { Name: string; MDX?: string | null };
    type RawNative = {
      Titles?: RawTitle[];
      Columns?: RawAxis[];
      Rows?: RawAxis[];
    };

    const fetchBase = async (
      segment: "Views" | "PrivateViews",
    ): Promise<RawBase> => {
      const path = `/api/v1/Cubes('${odataKey(cubeName)}')/${segment}('${odataKey(viewName)}')?$select=Name,MDX`;
      return this.http.request<RawBase>("GET", path);
    };

    const order: Array<{ seg: "Views" | "PrivateViews"; priv: boolean }> = [
      { seg: "Views", priv: false },
      { seg: "PrivateViews", priv: true },
    ];

    let base: RawBase | null = null;
    let resolvedSeg: "Views" | "PrivateViews" = "Views";
    let resolvedPrivate = false;
    let lastErr: unknown = null;
    for (const { seg, priv } of order) {
      try {
        base = await fetchBase(seg);
        resolvedSeg = seg;
        resolvedPrivate = priv;
        break;
      } catch (e) {
        lastErr = e;
      }
    }
    if (!base) {
      if (lastErr instanceof TM1Error) throw lastErr;
      throw new TM1Error({
        code: TM1ErrorCode.NOT_FOUND,
        message: `View not found: ${cubeName}/${viewName}`,
        endpoint: `/api/v1/Cubes('${cubeName}')/Views('${viewName}')`,
      });
    }

    const isMdx = typeof base.MDX === "string" && base.MDX.length > 0;
    if (isMdx) {
      return {
        cubeName,
        viewName,
        private: resolvedPrivate,
        type: "MDX",
        mdx: base.MDX as string,
      };
    }

    // Titles/Columns/Rows are complex-type collections — TM1 11.8 rejects
    // parenthesized expand options directly on them ("Expecting '/' after
    // property of complex type in expand path") AND pure path form past the
    // entity ("Expecting qualified entity type"). Working syntax
    // (live-verified on 11.8): path through the complex part, parenthesized
    // options from the first entity (Subset) on.
    const subsetExpand = "Subset($expand=Hierarchy($expand=Dimension))";
    const nativeExpand = [
      `Titles/${subsetExpand}`,
      "Titles/Selected",
      `Columns/${subsetExpand}`,
      `Rows/${subsetExpand}`,
    ].join(",");
    const nativePath = `/api/v1/Cubes('${odataKey(cubeName)}')/${resolvedSeg}('${odataKey(viewName)}')/tm1.NativeView?$expand=${nativeExpand}`;

    let native: RawNative;
    try {
      native = await this.http.request<RawNative>("GET", nativePath);
    } catch (e) {
      if (e instanceof TM1Error && e.httpStatus === 404) {
        return {
          cubeName,
          viewName,
          private: resolvedPrivate,
          type: "Native",
          native: { titles: [], columns: [], rows: [] },
        };
      }
      throw e;
    }

    const mapAxis = (a: RawAxis) => {
      const s = a.Subset ?? {};
      return {
        dimensionName: s.Hierarchy?.Dimension?.Name,
        hierarchyName: s.Hierarchy?.Name,
        subsetName: s.Name && s.Name.length > 0 ? s.Name : undefined,
        expression:
          s.Expression && s.Expression.length > 0 ? s.Expression : undefined,
      };
    };
    const mapTitle = (t: RawTitle) => ({
      ...mapAxis(t),
      selectedElement: t.Selected?.Name,
    });

    return {
      cubeName,
      viewName,
      private: resolvedPrivate,
      type: "Native",
      native: {
        titles: (native.Titles ?? []).map(mapTitle),
        columns: (native.Columns ?? []).map(mapAxis),
        rows: (native.Rows ?? []).map(mapAxis),
      },
    };
  }

  /**
   * List all public + private view names across all cubes in a single OData
   * round-trip.
   *
   * Returns a Map keyed by cube name.
   */
  async listAllNames(): Promise<Map<string, string[]>> {
    const path =
      "/api/v1/Cubes?$select=Name&$expand=Views($select=Name),PrivateViews($select=Name)";
    const response = await this.http.request<{
      value?: Array<{
        Name: string;
        Views?: Array<{ Name: string }>;
        PrivateViews?: Array<{ Name: string }>;
      }>;
    }>("GET", path);
    const out = new Map<string, string[]>();
    for (const c of response.value ?? []) {
      const names = [
        ...(c.Views ?? []).map((v) => v.Name),
        ...(c.PrivateViews ?? []).map((v) => v.Name),
      ];
      out.set(c.Name, names);
    }
    return out;
  }
}
