#!/usr/bin/env node
// Keeps server.json in sync with package.json (for the official MCP Registry).
//
// Usage:
//   node scripts/sync-server-json.mjs          # sync server.json versions from package.json
//   node scripts/sync-server-json.mjs --check  # verify mcpName, package id, versions, description length
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PKG_PATH = join(ROOT, "package.json");
const SERVER_PATH = join(ROOT, "server.json");

const checkOnly = process.argv.includes("--check");

const pkg = JSON.parse(readFileSync(PKG_PATH, "utf8"));
const server = JSON.parse(readFileSync(SERVER_PATH, "utf8"));

if (checkOnly) {
  const errors = [];

  if (!pkg.mcpName) {
    errors.push("package.json is missing required mcpName field");
  } else if (server.name !== pkg.mcpName) {
    errors.push(
      `server.json name (${server.name}) does not match package.json mcpName (${pkg.mcpName})`,
    );
  }

  if (server.version !== pkg.version) {
    errors.push(
      `server.json version (${server.version}) does not match package.json version (${pkg.version})`,
    );
  }

  if (
    typeof server.description !== "string" ||
    server.description.length === 0 ||
    server.description.length > 100
  ) {
    errors.push(
      `server.json description must be 1–100 chars (got ${server.description?.length ?? 0})`,
    );
  }

  const npmPkg = Array.isArray(server.packages)
    ? server.packages.find((p) => p.registryType === "npm")
    : undefined;

  if (!npmPkg) {
    errors.push("server.json is missing an npm entry in packages[]");
  } else {
    if (npmPkg.identifier !== pkg.name) {
      errors.push(
        `server.json npm identifier (${npmPkg.identifier}) does not match package.json name (${pkg.name})`,
      );
    }
    if (npmPkg.version !== pkg.version) {
      errors.push(
        `server.json npm package version (${npmPkg.version}) does not match package.json version (${pkg.version})`,
      );
    }
  }

  if (errors.length > 0) {
    for (const err of errors) {
      console.error(`lint:mcp-manifest: ${err}`);
    }
    process.exit(1);
  }
  process.exit(0);
}

server.version = pkg.version;
if (Array.isArray(server.packages)) {
  for (const entry of server.packages) {
    if (entry.registryType === "npm") {
      entry.version = pkg.version;
    }
  }
}

writeFileSync(SERVER_PATH, `${JSON.stringify(server, null, 2)}\n`, "utf8");
