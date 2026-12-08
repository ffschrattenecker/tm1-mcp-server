```
  ┌───┬───┐
  │ T │ M │  tm1-mcp-server
  ├───┼───┤  IBM Planning Analytics / TM1 over MCP
  │ 1 │ · │
  └───┴───┘
```

Connect Claude Code or any MCP client straight to IBM Planning Analytics / TM1.

**72 tools across 11 categories** ([full reference](docs/TOOLS.md)) on MCP v2: cubes, dimensions, MDX, cell I/O, TI, chores, security, logs, call-graph tracing, data-flow analysis, pre-write validation, and model audits. Tested on **TM1 11.8 (PA 2.0)** and **TM1 12.5 (PA Engine)**, with PA SaaS support.

---

### Setup

Needs **Node.js 22.19+**. Nothing to clone or build.

Add it to `.mcp.json` or `~/.claude/settings.json`:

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

Drop a `.env` file in your project folder:

```env
TM1_BASE_URL=https://your-tm1-server:8010
TM1_USER=admin
TM1_PASSWORD=your-password
TM1_SSL_REJECT_UNAUTHORIZED=false
TM1_VERSION=11.8
TM1_MODE=readonly
```

Restart your client and ask it something real — *"list my cubes"*, *"which TI processes write to Sales?"*, *"audit my model for v12 readiness"*.

> Rather not store passwords in `.env`? Use `TM1_SECRETS=keychain` ([setup](docs/CONFIGURATION.md#secrets-in-the-os-keychain--tm1_secretskeychain)). Global CLI (`npm i -g @ffschrattenecker/tm1-mcp-server`) and source builds (`mcp.json.example`) work too.

---

### In practice

Pull all TI processes or cube rules in one call, regex-search across the model, trace `ExecuteProcess` call trees, and see what reads, writes, or zeros out a cube. Compile TI and rules without saving, catch writes to consolidated cells before they happen, and run audits for naming, complexity, feeders, or v12 readiness.

Export, import, and diff `.pro` files or split `{name}.json` + `{name}.ti` pairs for Git. Long-running TI processes and chores run as resumable MCP tasks over TM1 `/_async` when your client supports it. To keep your context window light, narrow the tool list with `TM1_TOOLSETS` (`core`, `dev`, `audit`, …) or turn on `TM1_TOOL_DISCOVERY=search` for on-demand tool lookup.

---

### Modes & guardrails

| Mode | What's exposed |
|---|---|
| `readonly` *(default)* | Read tools only — safe to connect out of the box. |
| `sandbox` | Reads + cell writes confined to `mcp-*` sandboxes; preview diffs with `tm1_compare_sandbox`. |
| `readwrite` | Full access. Destructive calls require passing the target name verbatim via `confirm`. |

Tagging a connection `TM1_ENVIRONMENT=prod` locks it to read-only even under `readwrite` (unless `TM1_ALLOW_PROD_WRITES=true`). One process can serve multiple TM1 servers via separate `.env` folders, runs under one TM1 identity per connection, and defaults to **stdio** (set `TM1_MCP_TRANSPORT=http` for Streamable HTTP).

One TM1 quirk to know: `tm1_execute_process` and `tm1_save_data` return an explicit `outcome` (`succeeded`, `completed_with_errors`, `rolled_back`, `indeterminate`). With `completed_with_errors`, TM1 still committed — don't blindly retry.

---

### More

[Tools](docs/TOOLS.md) · [Configuration](docs/CONFIGURATION.md) · [Architecture](docs/ARCHITECTURE.md) · [Changelog](CHANGELOG.md) · [Security](SECURITY.md)

```bash
npm run dev      # tsx live-reload
npm test         # vitest
npm run verify   # full CI check
```

<sub>
MIT — see <a href="LICENSE">LICENSE</a>. Originally forked from <a href="https://github.com/flameY3T1/tm1-mcp-server">flameY3T1/tm1-mcp-server</a> (Copyright © 2026 flameY3T1) and independently maintained here; see <a href="NOTICE">NOTICE</a>.<br>
IBM, Planning Analytics, and TM1 are trademarks of IBM Corp. Not affiliated with or endorsed by IBM.
</sub>
