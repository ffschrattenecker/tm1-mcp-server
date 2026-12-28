import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { TM1Client } from "../../src/tm1-client.js";
import { buildDatasourceMembership } from "../../src/lib/callgraph/datasourceMembership.js";
import { elementKey } from "../../src/lib/callgraph/referenceIndex.js";
import type { FnSpy } from "../helpers/spy-types.js";
import { makeTestConfig } from "../helpers/tm1-config.js";
import { mockResponse, stubbedClient } from "../helpers/client-harness.js";

const hierarchy = (name: string) => ({
  Name: name,
  Dimension: { Name: name },
});
const named = {
  Subset: { Name: "Regions", Expression: "", Hierarchy: hierarchy("Region") },
};
const unnamed = {
  Subset: { Name: "", Expression: null, Hierarchy: hierarchy("Time") },
};

describe("views.getDefinition: unnamed element lists", () => {
  let fetchSpy: FnSpy;
  let client: TM1Client;

  beforeEach(() => {
    fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    client = stubbedClient(makeTestConfig());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("fetches the members of an unnamed list, and only for its axis", async () => {
    fetchSpy
      .mockResolvedValueOnce(mockResponse({ Name: "V", MDX: null }))
      .mockResolvedValueOnce(
        mockResponse({ Titles: [], Columns: [named, unnamed], Rows: [named] }),
      )
      .mockResolvedValueOnce(
        mockResponse({
          Columns: [
            { Subset: { Elements: [{ Name: "North" }] } },
            { Subset: { Elements: [{ Name: "Jan" }, { Name: "Feb" }] } },
          ],
        }),
      );

    const def = await client.views.getDefinition("Sales", "V");

    const [regionAxis, timeAxis] = def.native!.columns;
    expect(timeAxis).toMatchObject({
      dimensionName: "Time",
      elements: ["Jan", "Feb"],
    });
    expect(regionAxis).toMatchObject({ subsetName: "Regions" });
    expect(regionAxis.elements).toBeUndefined();
    const url = decodeURIComponent(String(fetchSpy.mock.calls[2][0]));
    expect(url).toContain("Columns/Subset($expand=Elements($select=Name))");
    expect(url).not.toContain("Rows/");
  });

  it("sends no extra request when every axis has a named subset", async () => {
    fetchSpy
      .mockResolvedValueOnce(mockResponse({ Name: "V", MDX: null }))
      .mockResolvedValueOnce(
        mockResponse({ Titles: [], Columns: [named], Rows: [named] }),
      );

    await client.views.getDefinition("Sales", "V");

    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("counts every listed element as read by the process", async () => {
    const membership = await buildDatasourceMembership(
      {
        getViewDefinition: async () => ({
          cubeName: "Sales",
          viewName: "V",
          private: false,
          type: "Native",
          native: {
            titles: [],
            columns: [{ dimensionName: "Time", elements: ["Jan", "Feb"] }],
            rows: [],
          },
        }),
        getSubset: async () => {
          throw new Error("no subset to fetch");
        },
      },
      [{ name: "P", type: "TM1CubeView", sourceName: "Sales", view: "V" }],
    );

    for (const month of ["Jan", "Feb"])
      expect(membership.byElement.get(elementKey("Time", month))).toEqual([
        { process: "P", via: "view-native-list" },
      ]);
    expect(membership.fetchErrors).toEqual([]);
  });
});
