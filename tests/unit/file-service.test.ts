import { describe, it, expect, vi } from "vitest";
import { FileService } from "../../src/tm1-client/services/file-service.js";
import type { TM1HttpClient } from "../../src/tm1-client/http.js";
import { TM1Error, TM1ErrorCode } from "../../src/types.js";

function makeHttp(version: 11 | 12) {
  const request = vi.fn();
  const requestRawBytes = vi.fn();
  const requestBinary = vi.fn();
  const http = {
    version,
    request,
    requestRawBytes,
    requestBinary,
  } as unknown as TM1HttpClient;
  return { http, request, requestRawBytes, requestBinary };
}

describe("FileService", () => {
  it.each([
    ["new pages", (n: number) => `/api/v1/more?p=${n}`],
    ["the same page", () => "/api/v1/more"],
  ])("stops a listing whose next links go on with %s", async (_n, next) => {
    const { http, request } = makeHttp(11);
    let n = 0;
    // Gives up by itself, so that a missing stop fails instead of hanging.
    request.mockImplementation(() =>
      n > 5000
        ? Promise.reject(new Error("never stopped"))
        : Promise.resolve({ value: [], "@odata.nextLink": next(n++) }),
    );
    await expect(
      new FileService(http).list(undefined, "applications"),
    ).rejects.toThrow(/does not end/);
  });

  describe("version-specific root selection without fallback", () => {
    it("v11 uses Blobs only for list, getContentBytes, upload, search, and delete", async () => {
      const { http, request, requestRawBytes, requestBinary } = makeHttp(11);
      const svc = new FileService(http);

      request.mockResolvedValueOnce({ value: [{ Name: "sales.csv" }] });
      await expect(svc.list()).resolves.toEqual(["sales.csv"]);
      expect(request).toHaveBeenCalledWith(
        "GET",
        "/api/v1/Contents('Blobs')/Contents?$select=Name",
        undefined,
        undefined,
      );

      requestRawBytes.mockResolvedValueOnce(Buffer.from("a,b\n"));
      await expect(svc.getContentBytes("sales.csv")).resolves.toEqual(
        Buffer.from("a,b\n"),
      );
      expect(requestRawBytes).toHaveBeenCalledWith(
        "GET",
        "/api/v1/Contents('Blobs')/Contents('sales.csv')/Content",
        undefined,
      );

      request.mockResolvedValueOnce({ value: [{ Name: "sales.csv" }] });
      await expect(svc.search({ startswith: "sales" })).resolves.toEqual([
        "sales.csv",
      ]);
      expect(request).toHaveBeenLastCalledWith(
        "GET",
        expect.stringContaining(
          "/api/v1/Contents('Blobs')/Contents?$select=Name",
        ),
        undefined,
        undefined,
      );

      // upload: exists -> 404, POST, PUT
      request.mockRejectedValueOnce(
        new TM1Error({ code: TM1ErrorCode.NOT_FOUND, message: "Not found" }),
      );
      request.mockResolvedValueOnce({});
      requestBinary.mockResolvedValueOnce(undefined);
      await expect(
        svc.upload("region.csv", Buffer.from("x"), "files"),
      ).resolves.toEqual({ created: true, root: "Blobs" });
      expect(request).toHaveBeenLastCalledWith(
        "POST",
        "/api/v1/Contents('Blobs')/Contents",
        expect.objectContaining({ Name: "region.csv" }),
        undefined,
      );

      // delete on v11 issues direct DELETE on Blobs (no GET probe)
      request.mockClear();
      request.mockResolvedValueOnce(undefined);
      await svc.delete("region.csv");
      expect(request).toHaveBeenCalledTimes(1);
      expect(request).toHaveBeenCalledWith(
        "DELETE",
        "/api/v1/Contents('Blobs')/Contents('region.csv')",
      );
    });

    it("v12 uses Files only and does not fall back to Blobs on 404", async () => {
      const { http, request } = makeHttp(12);
      const svc = new FileService(http);

      request.mockRejectedValueOnce(
        new TM1Error({ code: TM1ErrorCode.NOT_FOUND, message: "Missing" }),
      );
      await expect(svc.list("missing")).rejects.toMatchObject({
        code: TM1ErrorCode.NOT_FOUND,
      });
      expect(request).toHaveBeenCalledTimes(1);
      expect(request).toHaveBeenCalledWith(
        "GET",
        "/api/v1/Contents('Files')/Contents('missing')/Contents?$select=Name",
        undefined,
        undefined,
      );
    });
  });

  describe("createFolder", () => {
    it("fails fast with UNSUPPORTED_OPERATION and 0 HTTP calls on v11", async () => {
      const { http, request } = makeHttp(11);
      const svc = new FileService(http);

      await expect(svc.createFolder("imports")).rejects.toMatchObject({
        code: TM1ErrorCode.UNSUPPORTED_OPERATION,
      });
      expect(request).not.toHaveBeenCalled();
    });
  });

  describe("delete on v12 Files", () => {
    it("refuses with UNSUPPORTED_OPERATION when @odata.type is missing", async () => {
      const { http, request } = makeHttp(12);
      const svc = new FileService(http);

      request.mockResolvedValueOnce({ Name: "mystery" });
      await expect(svc.delete("mystery")).rejects.toMatchObject({
        code: TM1ErrorCode.UNSUPPORTED_OPERATION,
      });
      expect(request).toHaveBeenCalledTimes(1);
      expect(request).toHaveBeenCalledWith(
        "GET",
        "/api/v1/Contents('Files')/Contents('mystery')?$select=Name",
      );
    });

    it("refuses to delete a non-empty folder", async () => {
      const { http, request } = makeHttp(12);
      const svc = new FileService(http);

      request
        .mockResolvedValueOnce({ "@odata.type": "#ibm.tm1.api.v1.Folder" })
        .mockResolvedValueOnce({
          value: [
            {
              ID: "a",
              Name: "sales.csv",
              "@odata.type": "#ibm.tm1.api.v1.Document",
            },
          ],
        });

      await expect(svc.delete("imports")).rejects.toMatchObject({
        code: TM1ErrorCode.UNSUPPORTED_OPERATION,
      });
      expect(request).toHaveBeenCalledTimes(2);
    });
  });

  describe("uploadToApplications", () => {
    it("performs 0 extra lookups on overwrite and preserves RequestOptions", async () => {
      const { http, request, requestBinary } = makeHttp(11);
      const svc = new FileService(http);
      const ac = new AbortController();
      const opts = { signal: ac.signal };

      // 1. childrenOf(APPS_ROOT) for appsResolve([]) -> Wait: parentParts is [] so appsResolve([]) makes 0 calls!
      // 2. childrenOf(APPS_ROOT) for existing check
      request.mockResolvedValueOnce({
        value: [
          {
            ID: "sales.csv.blob",
            Name: "sales.csv",
            "@odata.type": "#ibm.tm1.api.v1.DocumentReference",
          },
        ],
      });
      requestBinary.mockResolvedValueOnce(undefined);

      const res = await svc.upload(
        "sales.csv",
        Buffer.from("updated"),
        "applications",
        true,
        opts,
      );

      expect(res).toEqual({ created: false, root: "Applications" });
      expect(request).toHaveBeenCalledTimes(1);
      expect(requestBinary).toHaveBeenCalledWith(
        "PUT",
        "/api/v1/Contents('Applications')/Contents('sales.csv.blob')/ibm.tm1.api.v1.DocumentReference/Document/Content",
        Buffer.from("updated"),
        "application/octet-stream",
        opts,
      );
    });

    it("lists parent once after POST on create (single walk)", async () => {
      const { http, request, requestBinary } = makeHttp(12);
      const svc = new FileService(http);
      const opts = { timeoutMs: 5000 };

      // 1. appsResolve(["Planning"]) -> childrenOf(APPS_ROOT)
      request.mockResolvedValueOnce({
        value: [
          {
            ID: "Planning",
            Name: "Planning",
            "@odata.type": "#ibm.tm1.api.v1.Folder",
          },
        ],
      });
      // 2. childrenOf(Planning) -> empty (not existing)
      request.mockResolvedValueOnce({ value: [] });
      // 3. POST new document
      request.mockResolvedValueOnce({});
      // 4. childrenOf(Planning) -> newly created entry
      request.mockResolvedValueOnce({
        value: [
          {
            ID: "account.csv.blob",
            Name: "account.csv",
            "@odata.type": "#ibm.tm1.api.v1.DocumentReference",
          },
        ],
      });
      requestBinary.mockResolvedValueOnce(undefined);

      const res = await svc.upload(
        "Planning/account.csv",
        Buffer.from("data"),
        "applications",
        false,
        opts,
      );

      expect(res).toEqual({ created: true, root: "Applications" });
      expect(request).toHaveBeenCalledTimes(4);
      expect(requestBinary).toHaveBeenCalledWith(
        "PUT",
        "/api/v1/Contents('Applications')/Contents('Planning')/Contents('account.csv.blob')/ibm.tm1.api.v1.DocumentReference/Document/Content",
        Buffer.from("data"),
        "application/octet-stream",
        opts,
      );
    });
  });
});
