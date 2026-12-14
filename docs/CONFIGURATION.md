# Configuration reference

For a quick start see [README](../README.md); for a template of all variables see [`.env.example`](examples/.env.example).

## Credential resolution

Variables are resolved in order (first hit wins per variable):

1. Shell / MCP-client `env:` block
2. `.env` pointed to by `DOTENV_CONFIG_PATH`
3. `.env` in the working directory the MCP client launches from
4. `.env` in the package root (clone+build installs only; not reliable under `npx`)

Keep secrets out of `.mcp.json` / `settings.json` — use an untracked `.env` or the OS keychain.

## Secrets in the OS keychain — `TM1_SECRETS=keychain`

Store secrets in Windows Credential Manager, macOS Keychain, or Linux Secret Service (GNOME Keyring / KWallet) instead of `.env`:

```sh
npx -y @ffschrattenecker/tm1-mcp-server secrets migrate my-dev           # move secrets from ~/.tm1/mcp-servers/my-dev/.env
npx -y @ffschrattenecker/tm1-mcp-server secrets set my-dev [KEY]         # default KEY: TM1_PASSWORD
npx -y @ffschrattenecker/tm1-mcp-server secrets list my-dev              # lists stored keys only
npx -y @ffschrattenecker/tm1-mcp-server secrets delete my-dev [KEY]
```

Supported keys: `TM1_PASSWORD`, `TM1_CLIENT_SECRET`, `TM1_ACCESS_TOKEN`, `TM1_API_KEY`, `TM1_CAM_PASSPORT`, `TM1_ENTRA_REFRESH_TOKEN` (written by `login`). Values over 1000 characters are split across `<KEY>`, `<KEY>#1`, … (Windows Credential Manager caps an entry at 1280). Entries are stored under service `tm1-mcp-server` and account `<connection>/<KEY>`.

- Keychain entries are read lazily on first use of a connection, not on `tm1_list_connections`.
- Setting both `TM1_SECRETS=keychain` and a non-empty plaintext secret in the same `.env` is rejected.
- Startup logs a warning for connections that still store plaintext secrets.

## Multiple TM1 connections

| Environment                 | Connections                                   |
| --------------------------- | --------------------------------------------- |
| `TM1_CONNECTIONS_DIR` set   | one per `<name>/.env` folder in that dir      |
| `TM1_BASE_URL` set (no dir) | a single connection                           |
| neither                     | one per `<name>/.env` in `~/.tm1/mcp-servers` |

- `TM1_CONNECTIONS=dev,test` narrows discovery to named folders. Set `TM1_CONNECTIONS_DIR` explicitly in your MCP config so a local `.env` with `TM1_BASE_URL` does not silently switch to single-connection mode.
- With multiple connections, every tool gains a required `connection` string argument (omitted/optional for a single connection). `tm1_list_connections` lists status without calling TM1.
- Connection keys (`TM1_BASE_URL`, `TM1_USER`, `TM1_MODE`, `TM1_VERSION`, v12/CAM keys) are read from each folder's `.env` only, never inherited from the process environment. Server-level keys (`TM1_LOG_*`, `TM1_MCP_*`, `TM1_TOOLSETS`, `TM1_TOOL_DISCOVERY`, `TM1_RESPONSE_MODE`, `TM1_MAX_RESPONSE_CHARS`, `TM1_LOCAL_FILE_ROOT`) are read from the process environment only.
- Folders are rescanned on demand via `tm1_list_connections` or unknown connection names (no restart needed). Connections authenticate lazily on first call; a 401/403 stops further login attempts until `.env` or keychain changes.

## Modes & guardrails

| `TM1_MODE`             | Registered tools                                                                                   |
| ---------------------- | -------------------------------------------------------------------------------------------------- |
| `readonly` _(default)_ | Read-only tools only.                                                                              |
| `sandbox`              | Read tools + `tm1_write_cells`, `tm1_create_sandbox`, `tm1_discard_sandbox`, `tm1_delete_sandbox`. |
| `readwrite`            | All tools, including unrestricted writes, deletions, and TI/chore execution.                       |

- **`TM1_ENVIRONMENT=dev|test|prod`**: `prod` forces `readonly` regardless of `TM1_MODE` unless `TM1_ALLOW_PROD_WRITES=true`.
- **`TM1_MODE=sandbox`**: writes require a `sandbox` starting with `TM1_SANDBOX_PREFIX` (default `mcp-`, case-insensitive). Control cubes (`}*`) are refused even in a sandbox; `tm1_publish_sandbox` requires `readwrite`. On TM1 servers with `DisableSandboxing=T`, sandbox tools return `UNSUPPORTED_OPERATION`.
- **Per-call enforcement**: in multi-connection setups, write/sandbox tools are registered if any connection allows them, then enforced per call against the target connection's mode and version.
- **Tool annotations**: every tool publishes MCP `readOnlyHint`, `destructiveHint`, and `idempotentHint`.

## Toolsets & tool discovery

- **`TM1_TOOLSETS`** (server-wide): comma-separated presets, categories, or aliases (`tm1_list_connections` is always included).
  - Presets: `all` _(default)_, `core` (`rest`, `metadata`, `celldata`, `operations`), `dev` (`core` + `ti-development`, `model-building`, `dimension-management`, `scheduling`), `audit` (`rest`, `metadata`, `operations`, `analysis`).
  - Categories: `analysis`, `celldata`, `dimension-management`, `fileops`, `metadata`, `model-building`, `operations`, `rest`, `sandboxes`, `scheduling`, `ti-development`.
  - Aliases: `ti`, `dimensions`, `rules`, `chores`, `ops`, `files`.
- **`TM1_TOOL_DISCOVERY`**:
  - `full` _(default)_: expose all enabled tools at top level.
  - `search`: expose pinned tools (`tm1_list_connections`, `tm1_rest_read`, `tm1_execute_mdx`, plus `tm1_execute_process`/`tm1_execute_chore` when enabled for MCP Tasks) and meta-tools (`tm1_search_tools`, `tm1_describe_tool`, `tm1_call_read_tool`, and `tm1_call_write_tool` when writes are enabled).

## Response, secrets & local files

- **`TM1_MAX_RESPONSE_CHARS`** _(default `80000`)_: results above this limit return `RESPONSE_TOO_LARGE` with narrowing hints rather than truncating JSON.
- **`TM1_RESPONSE_MODE`**: `legacy` _(default)_ sends both `content[0].text` and `structuredContent`; `structured` omits the text block to halve wire bytes (only use if your client reads `structuredContent`). Tools with `format: "markdown"` always send the table in both fields.
- **`TM1_ALLOW_UNMASKED_SECRETS`**: default off. Requests with `maskSecrets: false` are still masked unless `TM1_ALLOW_UNMASKED_SECRETS=true`.
- **`TM1_LOCAL_FILE_ROOT`** _(server-wide)_: `;`-separated allowed root directories for host-path parameters (`filePath`, `sourcePath`, `writeToFile`, `directory`, etc.). On stdio, unset allows any absolute path; over HTTP, host-path tools are disabled until set. Escaping symlinks and `..` are rejected.
- **Git TI export/import**: lossless for code, parameters, variables, datasource, and `HasSecurityAccess` (not `Caption`). `.ti` files use TM1's native `#region <Tab>` / `#endregion` format (CRLF).

## Authentication: v11, CAM, v12 (PAE) & PA SaaS

- **v11 Native** _(default)_: `TM1_BASE_URL`, `TM1_USER`, `TM1_PASSWORD`, `TM1_VERSION=11.8`.
- **CAM / LDAP**: set `TM1_NAMESPACE` (with `TM1_USER` + `TM1_PASSWORD`, e.g. `LDAP` on PA Cloud) for `CAMNamespace`, or `TM1_CAM_PASSPORT` for `CAMPassport` (takes precedence, no user/password). Always use `https://`. Windows SSPI/negotiate is not supported.
- **Entra ID through CAM** (v11, for an MFA-only CAM namespace that takes no password): set `TM1_SECRETS=keychain`, `TM1_CAM_URL` (Cognos dispatcher, selects this login), `TM1_CAM_NAMESPACE`, `TM1_CAM_TOKEN_FIELD` (parameter the namespace reads the token from), `TM1_ENTRA_TENANT`, `TM1_ENTRA_CLIENT_ID` (public client flows enabled), `TM1_ENTRA_SCOPE` (`offline_access` is added). No `TM1_USER`; `TM1_NAMESPACE` and `TM1_CAM_PASSPORT` are refused alongside it.
  - Sign in once in a terminal: `npx -y @ffschrattenecker/tm1-mcp-server login <connection>`. It prints a device code, stores the refresh token in the keychain and shows the TM1 user the connection logs in as.
  - Before each TM1 login the server refreshes the access token, exchanges it at `PUT <TM1_CAM_URL>/api/v1/session` for a `cam_passport` and logs in with `CAMPassport`. When the passport expires (~1 h) the next 401 triggers a fresh sign-in. When Entra rejects the refresh token, the error says to run `login` again; no restart needed. Sign out: `secrets delete <connection> TM1_ENTRA_REFRESH_TOKEN`.
  - Entra and Cognos calls go direct with verified TLS; `TM1_PROXY` and `TM1_SSL_REJECT_UNAUTHORIZED` apply to TM1 only.
- **TM1 v12 (PAE)**: set `TM1_BASE_URL` to `https://host:port` (no path) plus `TM1_INSTANCE`, `TM1_DATABASE`, and `TM1_USER`. Select `TM1_AUTH_MODE`:
  - `s2s` _(default, live-validated on PAE 12.5.9)_: `TM1_CLIENT_ID`, `TM1_CLIENT_SECRET`
  - `basic`: `TM1_USER`, `TM1_PASSWORD`
  - `access_token` / `oidc`: `TM1_ACCESS_TOKEN`
  - `iam`: `TM1_API_KEY`, `TM1_IAM_URL`
- **PA SaaS**: set `TM1_BASE_URL=https://<region>.planninganalytics.saas.ibm.com`, `TM1_AUTH_MODE=saas`, `TM1_TENANT`, `TM1_DATABASE`, `TM1_API_KEY` (no `TM1_INSTANCE` or `TM1_USER`).
- **v11 vs v12 differences**: `tm1_save_data` is v11-only; v11 has `Threads` while v12 has `Jobs`; file tools fall back from v12 `Files` to v11 `Blobs`; v12 omits `}Stats*` cubes, demand load (`tm1.Unload`), and REST message/audit/transaction logs.

## Network, logging & HTTP transport

- **`TM1_SSL_REJECT_UNAUTHORIZED`**: default `true`; set `false` only for self-signed dev certificates.
- **`TM1_PROXY`**: optional SOCKS5 proxy (`socks5://[user:pass@]host:port`; `socks5h://` equivalent). SOCKS4/HTTP proxies are rejected.
- **`TM1_KEEP_ALIVE_INTERVAL`** _(default `60000` ms)_ and **`TM1_REQUEST_TIMEOUT`** _(default `30000` ms)_.
- **`TM1_LOG_LEVEL`** _(default `info`)_ and **`TM1_LOG_FILE`** _(optional; default stderr)_.
- **HTTP transport** (`TM1_MCP_TRANSPORT=http`): single-tenant stateless `POST /mcp` (MCP `2026-07-28` + `2025-*` fallback, plus `io.modelcontextprotocol/tasks` for async TI/chore runs).
  - `TM1_MCP_HTTP_HOST` _(default `127.0.0.1`)_ and `TM1_MCP_HTTP_PORT` _(default `3000`)_.
  - `TM1_MCP_HTTP_TOKEN`: optional bearer token required via `Authorization: Bearer <token>`.
  - `TM1_MCP_HTTP_ALLOWED_HOSTS` / `TM1_MCP_HTTP_ALLOWED_ORIGINS`: comma-separated extra values past DNS-rebinding protection (loopback is allowed by default).
  - Do not bind `0.0.0.0` without an authenticating reverse proxy or `TM1_MCP_HTTP_TOKEN`.

## Troubleshooting

- **Self-signed cert errors**: set `TM1_SSL_REJECT_UNAUTHORIZED=false` on dev servers only.
- **401 Unauthorized (TM1)**: check `TM1_USER`/`TM1_PASSWORD`, REST port in `TM1_BASE_URL`, or `TM1_NAMESPACE` (use a non-interactive service account on PA Cloud). Empty `TM1_PASSWORD` is allowed with a warning.
- **v11/v12 endpoint errors**: set `TM1_VERSION=11.8` on v11 servers.
- **Slow transaction log queries**: bound `TransactionLogEntries` with a tight ISO `TimeStamp` filter (`$filter=TimeStamp ge 2026-09-23T00:00:00Z`).
- **HTTP 401 or rejected Host/Origin**: pass `Authorization: Bearer <token>` if `TM1_MCP_HTTP_TOKEN` is set, and add reverse-proxy hosts/origins to `TM1_MCP_HTTP_ALLOWED_HOSTS` / `TM1_MCP_HTTP_ALLOWED_ORIGINS`.
