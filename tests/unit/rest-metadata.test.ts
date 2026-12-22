import { describe, it, expect } from "vitest";
import type { TM1Client } from "../../src/tm1-client.js";
import { TM1Error, TM1ErrorCode } from "../../src/types.js";
import { registerRestRead } from "../../src/tools/rest/rest-read.js";
import { captureTool } from "../helpers/client-harness.js";

// Cut from an 11.8 $metadata document.
const XML = `<Schema Namespace="ibm.tm1.api.v1" Alias="tm1">
<EnumType Name="ElementType"><Member Name="Numeric" Value="1"/><Member Name="String" Value="2"/><Member Name="Consolidated" Value="3"/></EnumType>
<ComplexType Name="Attributes" OpenType="true"/>
<EntityType Name="Entry"><Property Name="ID" Type="Edm.String"/></EntityType>
<EntityType Name="Folder" BaseType="tm1.Entry"><Property Name="Size" Type="Edm.Int64"/></EntityType>
<EntityType Name="Edge"><Key><PropertyRef Name="ParentName"/></Key>
<Property Name="ParentName" Type="Edm.String" Nullable="false"><Annotation Term="x"><String>y</String></Annotation></Property>
<Property Name="ComponentName" Type="Edm.String"/><NavigationProperty Name="Component" Type="tm1.Element"/></EntityType>
<EntityType Name="Element"><Property Name="Name" Type="Edm.String"/><Property Name="Type" Type="tm1.ElementType"/>
<Property Name="Attributes" Type="tm1.Attributes"/><NavigationProperty Name="Parents" Type="Collection(tm1.Element)"/></EntityType>
<EntityType Name="Hierarchy"><Property Name="Name" Type="Edm.String"/><NavigationProperty Name="Elements" Type="Collection(tm1.Element)"/>
<NavigationProperty Name="Edges" Type="Collection(tm1.Edge)"/></EntityType>
<EntityType Name="Dimension"><Property Name="Name" Type="Edm.String"/><NavigationProperty Name="Hierarchies" Type="Collection(tm1.Hierarchy)"/></EntityType>
<EntityContainer Name="API"><EntitySet Name="Dimensions" EntityType="tm1.Dimension"/></EntityContainer></Schema>`;

function wire(fail?: { status: number; message: string }) {
  let metadataReads = 0;
  const sent: string[] = [];
  const client = {
    version: 11,
    rest: {
      get: async (path: string) => {
        if (path === "$metadata") {
          metadataReads++;
          return { kind: "text", text: XML };
        }
        sent.push(path);
        if (!fail) return { kind: "json", json: { value: [] } };
        throw new TM1Error({
          code: TM1ErrorCode.TM1_ERROR,
          message: fail.message,
          httpStatus: fail.status,
        });
      },
    },
  } as unknown as TM1Client;
  const { cb } = captureTool(registerRestRead, client);
  return {
    read: async (path: string) =>
      JSON.parse((await cb({ path, maxChars: 30_000 }, {})).content[0].text),
    hintFor: (path: string) =>
      cb({ path, maxChars: 30_000 }, {}).then(
        () => "",
        (e: TM1Error) => e.hint,
      ),
    reads: () => metadataReads,
    sent,
  };
}

describe("$metadata/<Type>", () => {
  it("describes a type by its name or its collection, from one download", async () => {
    const w = wire();
    expect(await w.read("$metadata/element")).toMatchObject({
      type: "Element",
      properties: { Type: "ElementType", Attributes: "Attributes" },
      navigation: { Parents: "Element[]" },
      enums: { ElementType: ["Numeric", "String", "Consolidated"] },
    });
    expect(await w.read("$metadata/Dimensions")).toMatchObject({
      type: "Dimension",
    });
    expect((await w.read("$metadata/Folder")).properties).toEqual({
      ID: "String",
      Size: "Int64",
    });
    expect(w.reads()).toBe(1);
  });

  it("lists what exists when the name does not", async () => {
    expect(await wire().hintFor("$metadata/Nope")).toMatch(/Dimensions.*Edge/);
  });
});

describe("a refused read says what the schema has", () => {
  const H = "Dimensions('D')/Hierarchies('D')";
  it.each([
    [
      "an invalid property",
      `${H}/Edges?$select=ChildName`,
      400,
      '"ChildName" is not a valid property of type "ibm.tm1.api.v1.Edge".',
      /^Edge has properties ParentName, ComponentName/,
    ],
    [
      "a bare 'Invalid Request', by the path",
      `${H}/Edges?$filter=ChildName eq 'x'`,
      400,
      "Invalid Request",
      /^Edge has properties ParentName, ComponentName/,
    ],
    [
      "an expanded complex property",
      `${H}/Elements?$expand=Attributes`,
      400,
      "Syntax error at position 10, near \"\" for $expand query option: Expecting '/' after property of complex type in expand path.",
      /^Attributes is a property, not navigation.*\$select=Name,Attributes/,
    ],
    [
      "the missing 'in' operator",
      `${H}/Elements?$filter=Name in ('a','b')`,
      400,
      'Syntax error at position 5, near "in" in $filter: Expecting end of input.',
      /no 'in' operator/,
    ],
    [
      "an unknown path segment",
      `${H}/RootElements`,
      404,
      "'RootElements' resource can not be resolved on type 'Hierarchy'.",
      /^Hierarchy has properties.*Elements: Element\[\]/,
    ],
    [
      "an unknown collection",
      "Versions",
      404,
      "'Versions' resource can not be resolved on type 'EntityContainer'.",
      /Root collections: Dimensions/,
    ],
  ])("%s", async (_n, path, status, message, expected) => {
    expect(await wire({ status, message }).hintFor(path)).toMatch(expected);
  });

  it("stays out of the way for an object that does not exist", async () => {
    const w = wire({
      status: 404,
      message: "'X' can not be found in collection of type 'Cube'.",
    });
    expect(await w.hintFor("Cubes('X')")).not.toContain("has properties");
    expect(w.reads()).toBe(0);
  });
});

describe("a string compared with an enum property", () => {
  const E = "Dimensions('D')/Hierarchies('D')/Elements";
  const T = "tm1.ElementType'Consolidated'";
  it.each([
    [`${E}?$filter=Type eq 'Consolidated'`, `${E}?$filter=Type eq ${T}`],
    [`${E}?$filter=Type ne 'consolidated'`, `${E}?$filter=Type ne ${T}`],
    [
      `${E}/$count?$filter=not (Name eq 'it''s (x' or Type eq 'Consolidated')`,
      `${E}/$count?$filter=not (Name eq 'it''s (x' or Type eq ${T})`,
    ],
    [
      `${E}?$filter=Name%20eq%20'%C3%A4%26'%20and%20Type%20eq%20%27Consolidated%27`,
      `${E}?$filter=Name%20eq%20'%C3%A4%26'%20and%20Type%20eq%20${T}`,
    ],
    [
      `${E}?$filter=Parents/any(p: p/Type eq 'Consolidated')`,
      `${E}?$filter=Parents/any(p: p/Type eq ${T})`,
    ],
    [
      `Dimensions('D')/Hierarchies?$expand=Elements($select=Name;$filter=Type eq 'Consolidated')`,
      `Dimensions('D')/Hierarchies?$expand=Elements($select=Name;$filter=Type eq ${T})`,
    ],
  ])("gets its type: %s", async (path, expected) => {
    const w = wire();
    await w.read(path);
    expect(w.sent).toEqual([expected]);
  });

  it.each([
    `${E}?$filter=Type eq ${T}`,
    `${E}?$filter=Attributes/Type eq 'Consolidated'`,
    `${E}?$filter=Name eq 'Type eq '`,
    `Unknown?$filter=Type eq 'Consolidated'`,
  ])("leaves the rest alone: %s", async (path) => {
    const w = wire();
    await w.read(path);
    expect(w.sent).toEqual([path]);
  });

  it("refuses a value the enum lacks, which TM1 would answer with nothing", async () => {
    const w = wire();
    expect(await w.hintFor(`${E}?$filter=Type eq 'Leaf'`)).toBe(
      "ElementType values: Numeric, String, Consolidated.",
    );
    expect(w.sent).toEqual([]);
  });

  it("does not download the schema for a name filter", async () => {
    const w = wire();
    await w.read(`${E}?$filter=Name eq 'A'`);
    expect(w.reads()).toBe(0);
  });
});
