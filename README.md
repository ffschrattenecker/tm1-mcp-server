# tm1-mcp-server

An actively maintained [Model Context Protocol (MCP)](https://modelcontextprotocol.io) server for **IBM Planning Analytics / TM1**.

Connect Claude Code, Claude Desktop, or any MCP-compatible client to your TM1 models — cubes, dimensions, MDX, cell data, TI processes, chores, security, logs, and deeper model analysis — with sensible safety defaults and a lean context footprint.

## Highlights

**72 tools across 11 categories** ([full list](docs/TOOLS.md)), built on MCP SDK v2 for real-world TM1 work:

- **Bulk reads & search:** Pull all TI code or cube rules in one call and regex-search across the model.
- **Model & code-graph analysis:** Trace `ExecuteProcess` / `RunProcess` call trees, cube/dimension usage, and data flow (reads, writes, zero-outs).
- **Pre-write checks & audits:** Compile TI/rules without saving, catch writes to consolidated elements, and run naming, complexity, feeder, and v12-readiness audits.
- **Git-friendly TI:** Import, export, and diff native `.pro` files or a two-file `{name}.json` + `{name}.ti` layout.
- **Context-friendly:** Trim exposed tools with `TM1_TOOLSETS` (`core`, `dev`, `audit`, etc.) or enable on-demand search with `TM1_TOOL_DISCOVERY=search`.
- **Resumable async tasks:** Long-running TI processes and chores use TM1 `/_async` handles when your client supports MCP tasks.

## Quick start

Requires **Node.js 22.19+** — no cloning or building needed.

**1. Register the server** in `.mcp.json` (project-local) or `~/.claude/settings.json`:

```json
{
  "mcpServers": {
    "tm1": {
      "command": "npx",
      "args": ["-y", "@ffschrattenecker/tm1-mcp-server"]
    }
  }
}
```

**2. Create a `.env` file** in your project folder (keep it out of Git):

```env
TM1_BASE_URL=https://your-tm1-server:8010
TM1_USER=admin
TM1_PASSWORD=your-password
TM1_SSL_REJECT_UNAUTHORIZED=false   # dev self-signed certs only
TM1_VERSION=11.8
TM1_MODE=readonly                   # readonly (default) | sandbox | readwrite
```

**3. Restart your MCP client** and try it out — for example, ask your assistant to *"list my cubes"*, *"find every TI process that writes to Sales"*, or *"check my model for v12 readiness"*.

> Prefer not to keep passwords in `.env`? Use the built-in [OS keychain support](docs/CONFIGURATION.md#secrets-in-the-os-keychain--tm1_secretskeychain) (`TM1_SECRETS=keychain`). You can also install globally (`npm install -g @ffschrattenecker/tm1-mcp-server`) or build from source (`npm install && npm run build`, see `mcp.json.example`). Restart your client after updating.

## Safety & configuration

- **Read-only by default (`TM1_MODE=readonly`):** Safe to connect right away — write and destructive tools aren't registered unless you opt in.
- **Sandbox mode (`TM1_MODE=sandbox`):** Read tools plus cell writes restricted to `mcp-*` sandboxes, so you can preview changes with `tm1_compare_sandbox` without touching base data.
- **Read/write (`TM1_MODE=readwrite`):** Full lifecycle access; destructive actions require repeating the target name verbatim via `confirm`.
- **Prod guard (`TM1_ENVIRONMENT=prod`):** Keeps a connection read-only even under `readwrite` unless `TM1_ALLOW_PROD_WRITES=true` is also set.
- **Single identity, multi-server capable:** Each process runs under one TM1 account (use a least-privilege account outside dev), and a single process can serve multiple TM1 connections via separate `.env` folders.

Supports **TM1 11.8 (PA 2.0)** (Basic/CAM), **TM1 12.5 (PA Engine)** (`TM1_INSTANCE` + `TM1_DATABASE`, `s2s` auth), and **PA SaaS** (`TM1_AUTH_MODE=saas`). Defaults to **stdio**; set `TM1_MCP_TRANSPORT=http` for Streamable HTTP.

See [docs/CONFIGURATION.md](docs/CONFIGURATION.md) for CAM/v12 setup, sandbox mode, HTTP transport, secrets masking, multi-server config, and troubleshooting.

<!-- TOOLS-AUTOGEN:START -->

## Tools (72)

Names and one-line descriptions: [docs/TOOLS.md](docs/TOOLS.md).

| Category | Tools |
|---|---|
| analysis | 11 |
| celldata | 9 |
| dimension-management | 3 |
| fileops | 3 |
| metadata | 3 |
| model-building | 8 |
| operations | 10 |
| rest | 2 |
| sandboxes | 6 |
| scheduling | 2 |
| ti-development | 15 |
| **Total** | **72** |

<!-- TOOLS-AUTOGEN:END -->

> Note: `tm1_execute_process` and `tm1_save_data` return an explicit `outcome` (`succeeded`, `completed_with_errors`, `rolled_back`, `indeterminate`). With `completed_with_errors`, TM1 still committed changes — don't blindly retry.

## Docs & development

- [docs/TOOLS.md](docs/TOOLS.md) · [docs/CONFIGURATION.md](docs/CONFIGURATION.md) · [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) · [CHANGELOG.md](CHANGELOG.md) · [SECURITY.md](SECURITY.md)

```bash
npm run dev       # tsx live-reload
npm test          # vitest
npm run verify    # full CI gate (audit, typecheck, lint, tool docs, tests)
```

## License

MIT — see [LICENSE](LICENSE). Originally forked from [flameY3T1/tm1-mcp-server](https://github.com/flameY3T1/tm1-mcp-server) (Copyright © 2026 flameY3T1) and independently maintained here; see [NOTICE](NOTICE).

IBM, Planning Analytics, and TM1 are trademarks of IBM Corp. This project is not affiliated with or endorsed by IBM.
