// Subset domain service. Owns the OData calls under
// /api/v1/Dimensions('{d}')/Hierarchies('{h}')/{Subsets|PrivateSubsets} —
// list, get, create, update, delete. Subsets are either MDX-based
// (Expression) or static (Elements list); both shapes are handled here.
//
// See docs/ARCHITECTURE.md for the layering.
import type { Subset } from "../../types.js";
import type { TM1HttpClient } from "../http.js";
import { odataKey } from "./odata-page.js";

export class SubsetService {
  constructor(private readonly http: TM1HttpClient) {}

  /**
   * Get a single subset incl. resolved Elements.
   * GET /api/v1/Dimensions('{d}')/Hierarchies('{h}')/Subsets('{s}')?$expand=Elements($select=Name)
   */
  async get(
    dimensionName: string,
    hierarchyName: string,
    subsetName: string,
  ): Promise<Subset> {
    const path = `/api/v1/Dimensions('${odataKey(dimensionName)}')/Hierarchies('${odataKey(hierarchyName)}')/Subsets('${odataKey(subsetName)}')?$expand=Elements($select=Name)&$select=Name,Expression,Alias`;
    const response = await this.http.request<{
      Name: string;
      Expression?: string;
      Alias?: string;
      Elements?: Array<{ Name: string }>;
    }>("GET", path);
    return {
      name: response.Name,
      dimensionName,
      hierarchyName,
      private: false,
      expression: response.Expression || undefined,
      elements: (response.Elements ?? []).map((e) => e.Name),
      alias: response.Alias || undefined,
    };
  }

  /**
   * List all public + private subset names across all dimensions and hierarchies
   * in a single OData round-trip.
   *
   * Returns a Map keyed by `"${dim}|${hier}"`.
   */
  async listAllNames(): Promise<Map<string, string[]>> {
    const path =
      "/api/v1/Dimensions?$select=Name&$expand=Hierarchies($select=Name;$expand=Subsets($select=Name),PrivateSubsets($select=Name))";
    const response = await this.http.request<{
      value?: Array<{
        Name: string;
        Hierarchies?: Array<{
          Name: string;
          Subsets?: Array<{ Name: string }>;
          PrivateSubsets?: Array<{ Name: string }>;
        }>;
      }>;
    }>("GET", path);
    const out = new Map<string, string[]>();
    for (const d of response.value ?? []) {
      for (const h of d.Hierarchies ?? []) {
        const names = [
          ...(h.Subsets ?? []).map((s) => s.Name),
          ...(h.PrivateSubsets ?? []).map((s) => s.Name),
        ];
        out.set(`${d.Name}|${h.Name}`, names);
      }
    }
    return out;
  }
}
