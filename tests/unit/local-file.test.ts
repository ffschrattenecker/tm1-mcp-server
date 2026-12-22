import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  readLocalTextFile,
  resolveLocalPath,
} from "../../src/tools/local-file.js";
import { TM1Error } from "../../src/types.js";

// resolveLocalPath confines caller-supplied host paths to TM1_LOCAL_FILE_ROOT.
// Without a root, stdio allows any absolute path; HTTP disables host files.
describe("resolveLocalPath", () => {
  const ROOT = path.resolve("/srv/pro-bundles");
  let prev: string | undefined;
  let prevTransport: string | undefined;

  beforeEach(() => {
    prev = process.env.TM1_LOCAL_FILE_ROOT;
    prevTransport = process.env.TM1_MCP_TRANSPORT;
    delete process.env.TM1_MCP_TRANSPORT;
  });
  afterEach(() => {
    if (prev === undefined) delete process.env.TM1_LOCAL_FILE_ROOT;
    else process.env.TM1_LOCAL_FILE_ROOT = prev;
    if (prevTransport === undefined) delete process.env.TM1_MCP_TRANSPORT;
    else process.env.TM1_MCP_TRANSPORT = prevTransport;
  });

  it("is disabled over HTTP when TM1_LOCAL_FILE_ROOT is unset", () => {
    delete process.env.TM1_LOCAL_FILE_ROOT;
    process.env.TM1_MCP_TRANSPORT = "http";
    expect(() => resolveLocalPath("/srv/pro-bundles/x.pro")).toThrow(TM1Error);
    expect(() => resolveLocalPath("/srv/pro-bundles/x.pro")).toThrow(
      /Host-file access is disabled over HTTP/,
    );
  });

  it("is disabled over HTTP when the root is blank/whitespace", () => {
    process.env.TM1_LOCAL_FILE_ROOT = "   ";
    process.env.TM1_MCP_TRANSPORT = " HTTP ";
    expect(() => resolveLocalPath("/srv/pro-bundles/x.pro")).toThrow(
      /disabled/,
    );
  });

  it("allows any absolute path on stdio without a root", () => {
    delete process.env.TM1_LOCAL_FILE_ROOT;
    const p = path.resolve("/srv/elsewhere/x.pro");
    expect(resolveLocalPath(p)).toBe(p);
  });

  it("still rejects a relative path on stdio without a root", () => {
    delete process.env.TM1_LOCAL_FILE_ROOT;
    expect(() => resolveLocalPath("deploy/load.pro")).toThrow(
      /must be absolute/,
    );
  });

  it("returns the resolved path for a file inside the root", () => {
    process.env.TM1_LOCAL_FILE_ROOT = ROOT;
    expect(resolveLocalPath(path.join(ROOT, "deploy", "load.pro"))).toBe(
      path.join(ROOT, "deploy", "load.pro"),
    );
  });

  it("allows the root directory itself (e.g. a bundle directory == root)", () => {
    process.env.TM1_LOCAL_FILE_ROOT = ROOT;
    expect(resolveLocalPath(ROOT, "directory")).toBe(ROOT);
  });

  it("rejects a relative path", () => {
    process.env.TM1_LOCAL_FILE_ROOT = ROOT;
    expect(() => resolveLocalPath("deploy/load.pro")).toThrow(
      /must be absolute/,
    );
  });

  it("rejects traversal that escapes the root via ..", () => {
    process.env.TM1_LOCAL_FILE_ROOT = ROOT;
    expect(() =>
      resolveLocalPath(path.join(ROOT, "..", "secret", "id_rsa")),
    ).toThrow(/escapes/);
  });

  it("rejects an absolute path outside the root (e.g. /etc/passwd)", () => {
    process.env.TM1_LOCAL_FILE_ROOT = ROOT;
    expect(() => resolveLocalPath("/etc/passwd")).toThrow(/escapes/);
  });

  it("rejects a sibling-prefix path that is not actually inside the root", () => {
    process.env.TM1_LOCAL_FILE_ROOT = ROOT;
    // /srv/pro-bundles-evil shares the string prefix but is a different dir
    expect(() => resolveLocalPath("/srv/pro-bundles-evil/x.pro")).toThrow(
      /escapes/,
    );
  });

  it("accepts a path inside any of several ;-separated roots", () => {
    const second = path.resolve("/srv/projects");
    // Trailing separator and padding are how a hand-edited .env looks.
    process.env.TM1_LOCAL_FILE_ROOT = `${ROOT} ; ${second};`;
    expect(resolveLocalPath(path.join(second, "alpha", "load.pro"))).toBe(
      path.join(second, "alpha", "load.pro"),
    );
    expect(resolveLocalPath(path.join(ROOT, "x.pro"))).toBe(
      path.join(ROOT, "x.pro"),
    );
  });

  it("rejects a path outside every root and names them all", () => {
    const second = path.resolve("/srv/projects");
    process.env.TM1_LOCAL_FILE_ROOT = `${ROOT};${second}`;
    // Escaped: on Windows the roots contain backslashes, which are regex syntax.
    expect(() => resolveLocalPath("/etc/passwd")).toThrow(
      new RegExp(`escapes.*${escapeRegex(`${ROOT}; ${second}`)}`),
    );
  });

  it("says where the root is configured", () => {
    process.env.TM1_LOCAL_FILE_ROOT = ROOT;
    expect(() => resolveLocalPath(path.resolve("/etc/passwd"))).toThrow(
      expect.objectContaining({
        hint: expect.stringMatching(/'env' block.*separated by ';'.*restart/),
      }),
    );
  });

  it("is disabled over HTTP when the roots are only separators", () => {
    process.env.TM1_LOCAL_FILE_ROOT = " ; ;";
    process.env.TM1_MCP_TRANSPORT = "http";
    expect(() => resolveLocalPath("/srv/pro-bundles/x.pro")).toThrow(
      /disabled/,
    );
  });
});

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// A symlink placed INSIDE the root that points outside it passes the lexical
// check — the realpath-based second check must catch it. Uses a real tmpdir
// because symlink resolution needs an actual filesystem.
// Skipped on win32: creating symlinks needs a privilege most Windows accounts
// lack (EPERM). CI runs these on Linux, so the coverage is kept there.
describe.skipIf(process.platform === "win32")(
  "resolveLocalPath symlink confinement",
  () => {
    let base: string;
    let root: string;
    let outside: string;
    let prev: string | undefined;

    beforeEach(() => {
      prev = process.env.TM1_LOCAL_FILE_ROOT;
      base = mkdtempSync(path.join(os.tmpdir(), "tm1-local-file-"));
      root = path.join(base, "root");
      outside = path.join(base, "outside");
      mkdirSync(root);
      mkdirSync(outside);
      // root/link -> ../outside : lexically inside the root, really outside it
      symlinkSync(outside, path.join(root, "link"));
      process.env.TM1_LOCAL_FILE_ROOT = root;
    });
    afterEach(() => {
      if (prev === undefined) delete process.env.TM1_LOCAL_FILE_ROOT;
      else process.env.TM1_LOCAL_FILE_ROOT = prev;
      rmSync(base, { recursive: true, force: true });
    });

    it("rejects a write path through a symlink that escapes the root", () => {
      expect(() =>
        resolveLocalPath(path.join(root, "link", "evil.pro")),
      ).toThrow(TM1Error);
      expect(() =>
        resolveLocalPath(path.join(root, "link", "evil.pro")),
      ).toThrow(/escapes/);
    });

    it("rejects the symlink itself as a directory target", () => {
      expect(() =>
        resolveLocalPath(path.join(root, "link"), "directory"),
      ).toThrow(/escapes/);
    });

    it("rejects a link inside the root whose target does not exist yet", () => {
      // realpath fails on it like on a missing file, but a write follows the
      // link and creates the target outside the root.
      symlinkSync(path.join(outside, "new.txt"), path.join(root, "dangling"));
      expect(() => resolveLocalPath(path.join(root, "dangling"))).toThrow(
        /symbolic link that cannot be resolved/,
      );
    });

    it("rejects a symlink from one root into a directory that is no root", () => {
      const other = path.join(base, "other");
      mkdirSync(other);
      process.env.TM1_LOCAL_FILE_ROOT = `${root};${other}`;
      expect(() =>
        resolveLocalPath(path.join(root, "link", "evil.pro")),
      ).toThrow(/escapes/);
    });

    it("still resolves a path below a regular file, leaving the error to the read", () => {
      writeFileSync(path.join(root, "f.txt"), "x");
      const target = path.join(root, "f.txt", "x");
      expect(resolveLocalPath(target)).toBe(target);
    });

    it("still accepts a normal (not-yet-existing) path inside the root", () => {
      const target = path.join(root, "deploy", "load.pro");
      expect(resolveLocalPath(target)).toBe(target);
    });

    it("accepts paths when the root itself is a symlink", () => {
      // e.g. TM1_LOCAL_FILE_ROOT=/tmp where /tmp is a symlink on some systems
      const rootLink = path.join(base, "root-link");
      symlinkSync(root, rootLink);
      process.env.TM1_LOCAL_FILE_ROOT = rootLink;
      const target = path.join(rootLink, "x.pro");
      expect(resolveLocalPath(target)).toBe(
        path.join(realpathSync(root), "x.pro"),
      );
    });
  },
);

describe("readLocalTextFile", () => {
  it("rejects a directory as not a regular file", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "tm1-read-"));
    try {
      await expect(readLocalTextFile(dir)).rejects.toThrow(
        /not a regular file/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
