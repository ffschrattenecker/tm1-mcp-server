#!/usr/bin/env node
// Tarball smoke test — the only check in this repo that exercises the artefact
// a user actually installs.
//
// `npm run verify` and the live suite run against the TypeScript SOURCE; neither
// loads `dist/` or the packed tarball (bin wiring, shebang, `files` allow-list,
// the compiled entrypoint's startup path). This script packs the real tarball,
// serves it from a throwaway local registry and installs it from there into a
// project under os.tmpdir(). The registry matters: npm only honors the
// published npm-shrinkwrap.json on a registry install, never on `npm install
// ./x.tgz`, so a file install tests a dependency tree no user gets. It asserts
// the shrinkwrap pins held and carry no dev packages, the native keychain
// binding loads, the bin entry resolves to
// dist/index.js, the shebang, no secrets/sources leaked into the tarball, then
// starts the binary with NO TM1 configuration and
// asserts it still answers tm1_list_connections with an empty list and a hint
// (no hang, no crash), so a first connection can be added without a restart.
//
// Not part of `npm run verify` (it packs, builds and hits the npm registry);
// CI and the publish workflow run it.
//
//   npm run smoke:tarball
//
// Exit codes: 0 passed · 1 installed artefact broken · 2 unexpected error ·
// 4 pack or install failed (nothing to test).
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  closeSync,
  readSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PKG = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));

const EXIT_OK = 0;
const EXIT_BROKEN = 1;
const EXIT_UNEXPECTED = 2;
const EXIT_PACK = 4;

const PACK_TIMEOUT_SEC = 300;
const INSTALL_TIMEOUT_SEC = 300;
const START_TIMEOUT_SEC = 30;

// Tar entries that must never appear inside the published tarball (npm prefixes
// every path with `package/`). `files` in package.json already restricts the
// contents to dist/ — this asserts the restriction actually held, because a
// broken `files` entry is how credentials reach the registry.
const FORBIDDEN_IN_TARBALL = [
  /^package\/\.env/,
  /^package\/\.mcp\.json$/,
  /^package\/\.npmrc$/,
  /^package\/src\//,
  /^package\/tests\//,
  /\.map$/,
  /\.d\.ts$/,
];

// ------------------------------------------------------------- process glue

/** Quote one cmd.exe argument if it has anything beyond plain path chars. */
function winQuote(arg) {
  return /^[\w.:\\/=@-]+$/.test(arg) ? arg : `"${arg.replace(/"/g, '""')}"`;
}

/** Run a command to completion with a hard wall clock. Never inherits stdio. */
function run(cmd, args, { cwd, env, timeoutMs }) {
  return new Promise((done) => {
    const spawnOpts = {
      cwd,
      env: env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
    };
    // On Windows npm is npm.cmd, which Node only spawns through a shell — and
    // a shell needs one pre-quoted command line, not an argv array.
    const child =
      process.platform === "win32" && cmd === "npm"
        ? spawn([cmd, ...args].map(winQuote).join(" "), {
            ...spawnOpts,
            shell: true,
          })
        : spawn(cmd, args, spawnOpts);
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 5_000).unref();
    }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.on("error", (err) => {
      clearTimeout(timer);
      done({ code: -1, stdout, stderr: `${stderr}${err.message}`, timedOut });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      done({ code: code ?? -1, stdout, stderr, timedOut });
    });
  });
}

/**
 * Spawn an MCP stdio server, send newline-delimited JSON-RPC requests, wait for
 * the response with `waitForId`, then close stdin so the server exits.
 */
function runMcp(cmd, args, { cwd, env, timeoutMs, requests, waitForId }) {
  return new Promise((done) => {
    const child = spawn(cmd, args, {
      cwd,
      env: env ?? process.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let buf = "";
    let stderr = "";
    let timedOut = false;
    const responses = [];
    const finish = (extra = {}) => {
      clearTimeout(timer);
      done({ responses, stderr, timedOut, ...extra });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (c) => (stderr += c));
    child.stdout.on("data", (c) => {
      buf += c;
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        try {
          responses.push(JSON.parse(line));
        } catch {
          responses.push({ unparsable: line });
        }
        if (responses.some((r) => r.id === waitForId)) child.stdin.end();
      }
    });
    child.on("error", (err) => {
      stderr += err.message;
      finish();
    });
    child.on("close", () => finish());
    for (const r of requests) child.stdin.write(`${JSON.stringify(r)}\n`);
  });
}

/** Last non-empty lines of a blob — enough to explain a failure, not a dump. */
function tail(text, n = 8) {
  return text
    .split("\n")
    .map((l) => l.replace(/\[[0-9;]*m/g, "").trimEnd())
    .filter((l) => l.trim().length > 0)
    .slice(-n);
}

// ---------------------------------------------------------------- reporting

const say = (line) => process.stdout.write(`${line}\n`);

/** process.env minus every TM1_* variable and DOTENV_CONFIG_PATH. */
function bareProcessEnv() {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.startsWith("TM1_")) env[k] = v;
  }
  delete env.DOTENV_CONFIG_PATH;
  return env;
}

// ---------------------------------------------------------------- checks

/** npm pack + npm install into a throwaway project. Throws PackError. */
class PackError extends Error {}
class ArtefactError extends Error {}

async function packAndInstall(work) {
  say(`## pack`);
  // `npm pack` triggers prepack (`rm -rf dist && npm run build`), so this is
  // the real compile of the real source — and it does wipe the developer's
  // working dist/. That is the point: no stale artefact can slip through.
  const packed = await run(
    "npm",
    ["pack", "--pack-destination", work, "--loglevel=error"],
    { cwd: ROOT, timeoutMs: PACK_TIMEOUT_SEC * 1000 },
  );
  if (packed.timedOut) {
    throw new PackError(`npm pack timed out after ${PACK_TIMEOUT_SEC}s`);
  }
  if (packed.code !== 0) {
    for (const l of tail(packed.stderr)) say(`   | ${l}`);
    throw new PackError(`npm pack exited ${packed.code}`);
  }
  const tarballName = packed.stdout.trim().split("\n").filter(Boolean).pop();
  const tarball = tarballName ? join(work, tarballName) : "";
  if (!tarball || !existsSync(tarball)) {
    throw new PackError(
      `npm pack produced no tarball (stdout: ${tarballName})`,
    );
  }
  const sizeKb = Math.round(lstatSync(tarball).size / 1024);
  say(`   ${tarballName} (${sizeKb} KB)`);

  // What actually shipped — read out of the real tarball, not from a second
  // `--dry-run` (which would re-run prepack and could describe a different
  // build). A `files` regression that pulls in .env or .mcp.json leaks
  // credentials to the registry, so this is checked before anything is run.
  // Relative name + cwd: GNU tar (e.g. Git for Windows) reads "C:\..." as a
  // remote host.
  const listed = await run("tar", ["-tzf", tarballName], {
    cwd: work,
    timeoutMs: 60_000,
  });
  if (listed.code !== 0) {
    throw new PackError(
      `could not list the tarball: ${tail(listed.stderr, 1)}`,
    );
  }
  const entries = listed.stdout.split("\n").filter((l) => l.trim().length > 0);
  const offenders = entries.filter((p) =>
    FORBIDDEN_IN_TARBALL.some((re) => re.test(p)),
  );
  if (offenders.length > 0) {
    for (const o of offenders.slice(0, 10)) say(`   ! ${o}`);
    throw new PackError(
      `${offenders.length} forbidden path(s) in the tarball — check "files" in package.json`,
    );
  }
  // The shrinkwrap is what pins the consumer's dependency tree: a plain
  // package-lock.json is never published, and `overrides` don't apply to
  // dependents. Without it, lockfile security fixes never reach users.
  if (!entries.includes("package/npm-shrinkwrap.json")) {
    throw new PackError(
      "npm-shrinkwrap.json missing from the tarball — consumers would resolve dependencies unpinned",
    );
  }
  say(
    `   ${entries.length} entries, shrinkwrap present, no source/tests/maps/typings/secrets`,
  );
  say("");

  say(`## install`);
  // Fresh project, installed by name from a local registry that serves only
  // our scope; every other package comes from the real registry, exactly as
  // the shrinkwrap pins it.
  const proj = join(work, "consumer");
  mkdirSync(proj, { recursive: true });
  writeFileSync(
    join(proj, "package.json"),
    `${JSON.stringify(
      { name: "tm1-smoke-consumer", version: "0.0.0", private: true },
      null,
      2,
    )}\n`,
  );
  const registry = await serveTarball(tarball);
  let install;
  try {
    install = await run(
      "npm",
      [
        "install",
        `${PKG.name}@${PKG.version}`,
        `--${PKG.name.split("/")[0]}:registry=${registry.url}`,
        "--no-audit",
        "--no-fund",
        "--no-package-lock",
        "--loglevel=error",
      ],
      { cwd: proj, timeoutMs: INSTALL_TIMEOUT_SEC * 1000 },
    );
  } finally {
    registry.close();
  }
  if (install.timedOut) {
    throw new PackError(`npm install timed out after ${INSTALL_TIMEOUT_SEC}s`);
  }
  if (install.code !== 0) {
    for (const l of tail(install.stderr)) say(`   | ${l}`);
    throw new PackError(`npm install exited ${install.code}`);
  }
  say(`   installed into ${proj}`);
  return { proj, tarball };
}

/**
 * A registry that knows one package: our tarball, under the version in
 * package.json. `_hasShrinkwrap` is what the real registry sets for a tarball
 * holding npm-shrinkwrap.json, and what makes npm read it.
 */
async function serveTarball(tarball) {
  const bytes = readFileSync(tarball);
  const server = createServer();
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  const url = `http://127.0.0.1:${server.address().port}/`;
  const packument = {
    name: PKG.name,
    "dist-tags": { latest: PKG.version },
    versions: {
      [PKG.version]: {
        ...PKG,
        _hasShrinkwrap: true,
        dist: {
          tarball: `${url}-/package.tgz`,
          integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}`,
          shasum: createHash("sha1").update(bytes).digest("hex"),
        },
      },
    },
  };
  server.on("request", (req, res) => {
    const path = decodeURIComponent(new URL(req.url, url).pathname.slice(1));
    if (path === PKG.name) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(packument));
    } else if (path === "-/package.tgz") {
      res.writeHead(200, { "content-type": "application/octet-stream" });
      res.end(bytes);
    } else {
      res.writeHead(404).end();
    }
  });
  return { url, close: () => server.close() };
}

/** Directory of `name` as Node would resolve it from inside `pkgDir`. */
function installedDir(name, pkgDir, proj) {
  for (const base of [
    join(pkgDir, "node_modules"),
    join(proj, "node_modules"),
  ]) {
    const dir = join(base, ...name.split("/"));
    if (existsSync(join(dir, "package.json"))) return dir;
  }
  return null;
}

/**
 * Where node_modules/.bin/<name> points. POSIX npm makes a symlink; Windows npm
 * writes a sh shim (plus .cmd/.ps1) that execs "$basedir/<relative target>".
 */
function resolveBinShim(binLink) {
  if (process.platform !== "win32") return realpathSync(binLink);
  const shim = readFileSync(binLink, "utf8");
  const m = /"\$basedir\/([^"]+\.js)"/.exec(shim);
  if (!m) throw new ArtefactError(`unrecognised npm bin shim at ${binLink}`);
  return realpathSync(resolve(dirname(binLink), m[1]));
}

/** Everything that must hold for the INSTALLED package. Throws ArtefactError. */
async function checkInstalledArtefact(proj) {
  say(`## installed artefact`);

  // 1. The bin entry. npm creates node_modules/.bin/<name> from the "bin"
  //    field; a typo there means `npx tm1-mcp-server` is simply not a command,
  //    and no source test can see it.
  const binLink = join(proj, "node_modules", ".bin", "tm1-mcp-server");
  if (!existsSync(binLink)) {
    throw new ArtefactError(`no bin shim at node_modules/.bin/tm1-mcp-server`);
  }
  const binTarget = resolveBinShim(binLink);
  const expectedDir =
    join(proj, "node_modules", ...PKG.name.split("/"), "dist") + sep;
  if (!realpathSync(binTarget).startsWith(realpathSync(expectedDir))) {
    throw new ArtefactError(
      `bin shim resolves outside the installed package: ${binTarget}`,
    );
  }
  if (!binTarget.endsWith(`${sep}dist${sep}index.js`)) {
    throw new ArtefactError(
      `bin shim does not point at dist/index.js: ${binTarget}`,
    );
  }
  say(`   bin → ${binTarget.slice(proj.length + 1)}`);

  // 2. The shebang. Without it the shim is executed by the shell, not node,
  //    and the user gets a syntax-error salad from /bin/sh.
  const fd = openSync(binTarget, "r");
  const head = Buffer.alloc(64);
  const n = readSync(fd, head, 0, 64, 0);
  closeSync(fd);
  const firstLine = head.subarray(0, n).toString("utf8").split("\n")[0];
  if (firstLine !== "#!/usr/bin/env node") {
    throw new ArtefactError(
      `dist/index.js first line is ${JSON.stringify(firstLine)}, expected "#!/usr/bin/env node"`,
    );
  }
  say(`   shebang ok`);

  // 3. Version identity: the compiled entrypoint reads package.json at runtime
  //    (src/version.ts). If the tarball ever shipped without it, VERSION
  //    silently degrades to "unknown" and every MCP client sees a lie.
  const installedPkgPath = join(
    proj,
    "node_modules",
    ...PKG.name.split("/"),
    "package.json",
  );
  const installedPkg = JSON.parse(readFileSync(installedPkgPath, "utf8"));
  if (installedPkg.version !== PKG.version) {
    throw new ArtefactError(
      `installed version ${installedPkg.version} != repo version ${PKG.version}`,
    );
  }
  say(`   version ${installedPkg.version}`);

  // 4. The dependency tree is the shrinkwrapped one, production only. Every
  //    shrinkwrap entry gets installed on every platform, so a dev entry
  //    there ships eslint, vitest and native binaries for every OS to users.
  const pkgDir = dirname(installedPkgPath);
  const lock = JSON.parse(
    readFileSync(join(pkgDir, "npm-shrinkwrap.json"), "utf8"),
  );
  const devEntries = Object.keys(lock.packages).filter(
    (k) => lock.packages[k].dev,
  );
  if (devEntries.length > 0) {
    throw new ArtefactError(
      `published npm-shrinkwrap.json holds ${devEntries.length} dev entries (e.g. ${devEntries[0]})`,
    );
  }
  for (const name of Object.keys(PKG.devDependencies ?? {})) {
    if (installedDir(name, pkgDir, proj)) {
      throw new ArtefactError(`dev dependency ${name} was installed`);
    }
  }
  for (const name of Object.keys(PKG.dependencies ?? {})) {
    const pinned = lock.packages[`node_modules/${name}`]?.version;
    const dir = installedDir(name, pkgDir, proj);
    const got = dir
      ? JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).version
      : "missing";
    if (got !== pinned) {
      throw new ArtefactError(
        `${name} installed as ${got}, shrinkwrap pins ${pinned} — npm did not honor the shrinkwrap`,
      );
    }
  }
  // The keychain binding is a per-platform optional package that the
  // unconfigured start below never loads, so a tree without it still passes
  // there. Load it in a child: a native module loaded here stays locked on
  // Windows and blocks the cleanup of the install dir.
  const keyring = spawnSync(
    process.execPath,
    [
      "-e",
      'if (typeof require("@napi-rs/keyring").Entry !== "function") throw new Error("no Entry export")',
    ],
    { cwd: pkgDir, encoding: "utf8", timeout: START_TIMEOUT_SEC * 1000 },
  );
  if (keyring.status !== 0) {
    const lines = (keyring.stderr || "").trim().split("\n");
    const reason = lines.find((l) => /Error\b/.test(l)) ?? lines.at(-1);
    throw new ArtefactError(`OS keychain binding does not load: ${reason}`);
  }
  say(
    `   ${Object.keys(PKG.dependencies ?? {}).length} dependencies at their shrinkwrap pins, keychain binding loads, no dev packages`,
  );

  // 5. Start with NO configuration at all. The contract since 9.3.0 is an
  //    empty registry: the server starts and tm1_list_connections answers
  //    with [] plus a hint — not a hang (which leaves an MCP client spinning
  //    forever) and not a crash.
  // bareProcessEnv() strips every TM1_* variable (and DOTENV_CONFIG_PATH) from the
  // caller's shell. The child's cwd and package root are both under tmpdir(),
  // so load-env.ts finds no .env either. HOME/USERPROFILE point at the empty
  // project dir too: without TM1_BASE_URL the server looks for connection
  // folders under ~/.tm1/mcp-servers, and the developer's real ones must not
  // turn this into a configured start.
  const bareEnv = { ...bareProcessEnv(), HOME: proj, USERPROFILE: proj };
  const started = Date.now();
  const noConfig = await runMcp(process.execPath, [binTarget], {
    cwd: proj,
    env: bareEnv,
    timeoutMs: START_TIMEOUT_SEC * 1000,
    requests: [
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "smoke-tarball", version: "0" },
        },
      },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "tm1_list_connections", arguments: {} },
      },
    ],
    waitForId: 2,
  });
  const secs = ((Date.now() - started) / 1000).toFixed(1);
  if (noConfig.timedOut) {
    for (const l of tail(noConfig.stderr)) say(`   | ${l}`);
    throw new ArtefactError(
      `unconfigured start HUNG — no answer to tm1_list_connections within ` +
        `${START_TIMEOUT_SEC}s (an MCP client would wait forever)`,
    );
  }
  const answer = noConfig.responses.find((r) => r.id === 2);
  const text = JSON.stringify(answer?.result ?? answer?.error ?? "");
  if (
    !answer ||
    answer.error ||
    !/\[\]/.test(text) ||
    !text.includes("TM1_BASE_URL")
  ) {
    for (const l of tail(noConfig.stderr)) say(`   | ${l}`);
    throw new ArtefactError(
      `unconfigured start must serve an empty tm1_list_connections with a ` +
        `hint naming the .env keys; got ${text.slice(0, 200)}`,
    );
  }
  say(`   unconfigured start → serves an empty connection list in ${secs}s`);
  say(`   => PASS`);
}

// --------------------------------------------------------------------- main

async function main() {
  say(`# tm1-mcp-server tarball smoke — ${new Date().toISOString()}`);
  say(`# package ${PKG.name}@${PKG.version}`);
  say("");

  // Throwaway root under os.tmpdir(), NEVER inside the repo: a stray
  // node_modules plus a tarball in the working tree is how something
  // eventually gets committed by accident.
  const work = mkdtempSync(join(tmpdir(), "tm1-mcp-smoke-"));
  try {
    let proj;
    try {
      ({ proj } = await packAndInstall(work));
    } catch (err) {
      if (!(err instanceof PackError)) throw err;
      say(`   => PACK/INSTALL FAILED — ${err.message}`);
      say("");
      say("## summary");
      say(`   PACK/INSTALL FAILED — nothing was verified`);
      return EXIT_PACK;
    }
    say("");

    try {
      await checkInstalledArtefact(proj);
    } catch (err) {
      if (!(err instanceof ArtefactError)) throw err;
      say(`   => FAIL — ${err.message}`);
      say("");
      say("## summary");
      say(`   FAILED — the installed artefact is broken`);
      return EXIT_BROKEN;
    }

    say("");
    say("## summary");
    say(`   PASS`);
    return EXIT_OK;
  } finally {
    // Cleanup on success AND on failure. The whole install lives in one
    // mkdtemp root, so a single rm is the entire teardown.
    rmSync(work, { recursive: true, force: true });
  }
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    process.stderr.write(
      `
[smoke-tarball] unexpected error: ${String(err.stack ?? err)}
`,
    );
    process.exit(EXIT_UNEXPECTED);
  });
