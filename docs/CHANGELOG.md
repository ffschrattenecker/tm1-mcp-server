# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [12.2.3] - 2026-12-28

### Security

- **The TM1 session cookie and login header could reach the log and the tool output** when a server or gateway answered with a JSON error that repeats the request headers. They are now masked in JSON too, also when nested, and so are gateway cookies such as `paSession` and a password in a repeated login body.
- **`tm1_get_process` and `tm1_search_code` showed passwords in URLs, login headers and tokens** inside TI code. They are masked by default, as in exports.
- **A search pattern could freeze the server.** Rows of optional or overlapping parts such as `a{0,5}` ten times, `(a|a)(a|a)…` or `(\w+)(\w+)(\w+)` are now refused.
- **Two connections to one server shared the call graph for 60 seconds**, so a restricted user could get what an administrator had read. It is now kept per login.
- **Sandbox mode** also refuses control cubes whose name starts with an invisible character.
- **Answers from a hostile server**: an operation ID can no longer point a DELETE at another object, a file listing that never ends is stopped, and masking no longer takes seconds on very long words.
- **HTTP transport**: a refused request closes its connection instead of holding it for up to two minutes.

## [12.2.2] - 2026-12-28

### Security

- **A password written inside a URL setting ended up in the log.** `TM1_BASE_URL`, `TM1_CAM_URL` and `TM1_IAM_URL` in the form `https://user:password@host` are now refused at startup, and startup errors no longer quote the CAM and IAM URLs. Requests to such a URL always failed, so nobody could log in this way. If you tried it, change that password and delete old log files.

## [12.2.1] - 2026-12-28

### Internal

- Test suite only, the server behaves exactly as in 12.2.0: duplicate tests merged, and new tests for the rules lookup, the keep-alive race and `tm1_execute_mdx_set` paging.

## [12.2.0] - 2026-12-28

### Changed

- **Restricted modes say so**: in `readonly` and `sandbox` mode the server instructions now tell the model that write tools are hidden and what enables them, so it no longer reports them as missing.
- **Connection names** are stated once in the server instructions instead of in every tool's `connection` description, and the `timeoutMs` texts share one wording. `tools/list` shrinks by about 2.8% with three connections, more with more.
- **Less memory**: logs go straight to stderr and `TM1_LOG_FILE` without a worker thread, about 15 MB less per server process on Windows.

### Fixed

- **`tm1_trace_data_flow` and `tm1_analyze_callgraph` missed references spelled with different spaces**: `Total Year` and `totalyear` are one name to TM1 and now match. `unresolvedInProcesses` lists process names as TM1 spells them instead of lowercased.
- **`tm1_trace_data_flow` skipped views whose rows or columns are an unnamed list of elements**, without saying so. Their elements are now read and reported with `via: "view-native-list"`.
- **Log lines written just before exit** could be lost. A `TM1_LOG_FILE` that cannot be opened now logs a warning instead of ending the server.
- **The "server unreachable" hint** named `TM1_HOST` and `TM1_PORT`, which do not exist.
- **`server.json`** lacked the v12 and SaaS variables.

## [12.1.0] - 2026-12-22

### Added

- **`tm1_get_elements`** reads elements with type, level, parents, children (with weights) and attributes: a list of names, or all that match a type, a level or a parent. Names that do not exist come back in `notFound`; an unknown attribute is refused.
- **`tm1_cell_snapshot`** shows what a process, rule change or write did to the data: `op: "save"` keeps the cells of an MDX, `op: "compare"` reruns it and lists the cells that changed. Snapshots live in server memory and end with it.

### Removed

- **`tm1_audit_naming`**: it flagged ordinary element names such as `A/B`; TM1 itself refuses reserved characters in object names.
- **`tm1_audit_complexity`**: `tm1_check_process_code` lints TI code, and `tm1_get_cube_rules` with `summary: true` gives the rule metrics.

### Changed

- **MDX errors name the dimension**: when `tm1_execute_mdx` or `tm1_execute_mdx_set` fails on a missing member, the hint says which dimension lacks it and lists similar names or its top elements. A dimension the cube does not have is answered with the cube's dimensions, and `ABS()` with the form TM1 accepts.
- **Transaction log oldest first** (`tm1_query_logs` with `order: "asc"`) no longer sorts and counts the whole log: a page of a 3.4M-entry log took 0.8s instead of 8s. `total` is `null` there. A newest-first timeout now points to it.

### Fixed

- **`tm1_rest_read` filters on enum properties matched nothing**: TM1 answers `Type eq 'Consolidated'` with an empty list and no error. The literal now gets its type (`tm1.ElementType'Consolidated'`), and a value the enum lacks is refused with the valid ones. The tool description recommended the broken form.
- **`level` on `tm1_query_logs`** never matched an entry, for the same reason.
- **Statistics that were never collected read as a clean result**: with the performance monitor off, `tm1_audit_feeders` passed its runtime check and `tm1_get_cube_stats` returned nulls. Both now report `not_collected`, and the audit answers `status: "unknown"`.
- **`messageLog` lost `LogOutput` lines** written in the same millisecond the run started. Newest-first `tm1_query_logs` listed entries of the same instant oldest first; both now follow the entry ID.

## [12.0.2] - 2026-12-22

### Added

- **`tm1_run_status`** waits for or checks a run by its `runId`. `tm1_execute_process` and `tm1_execute_chore` return `status: "running"` with that `runId` when `timeoutMs` ends the wait, instead of a `LOCK_TIMEOUT` error, and name the lock holders when the run waits for a lock. `tm1_save_data` timeouts carry a `runId` too.
- **`messageLog` on `tm1_execute_process`** (v11): the run's own server log lines (`LogOutput`, called processes), up to 100 lines, read for at most 5s. `includeLog: false` turns it off.
- **`tm1_rest_read $metadata/<Type>`** lists a type's properties, navigation properties and enum values from the server's schema. A read refused over an unknown property, segment or option now says what the type has, and that `Attributes` belongs in `$select`.
- **`tabs` and `lineRange` on `tm1_get_process`** read part of a process.

### Changed

- **Oversized results are cut instead of refused**: tables lose their last lines and JSON results the tail of their largest array, marked by `responseCut`; `tm1_get_process` cuts its code tabs and names the `lineRange` to continue with. `tm1_upsert_process` refuses code holding such a cut marker.
- **Common parameter guesses are accepted** (`name`, `query`, `cube_name`, …) when they can mean only one parameter of the tool.
- **`api/v1/` in front of a REST path** is dropped instead of rejected.

### Fixed

- **`tm1_rest_write` reported `success: true` for an aborted run**: for `ExecuteWithReturn` actions `success`, `outcome` and `isError` follow the run's status code, with its error log attached.
- **`TM1_LOCAL_FILE_ROOT` refusals** say where the variable is set and that it takes several directories.

## [12.0.1] - 2026-12-15

### Fixed

- **Version-gate hint**: a refused v11/v12 call named the required version in the "equivalent" hint instead of the connection's version; the tool wrapper and the task manager now share one `gateConnection` check.
- **Bulk upsert error hint**: `tm1_bulk_upsert_elements` failures now note that earlier steps may already be applied and that re-running the same call is safe.

## [12.0.0] - 2026-12-15

### Security

- **MDX injection & OData hardening**: replaced raw bracket-prefix pass-through with strict `qualifyMdxMember` dimension validation and re-escaping; fixed `freeCellset` `odataKey` encoding; validated ISO timestamps and OData literals in server logs; blocked `\` and control characters in `FileService` paths; enforced symlink `realResolved` return and byte limits in `readLocalTextFile`.
- **Secret masking & redaction**: expanded `logger.ts` redaction paths (`authorization`, `refreshToken`, `httpToken`, `proxy`, headers, error causes); hardened `maskSecretValues` (compound keys such as `DataSourcePassword`, `clientSecret`, `access_token`, `camPassport` in text bodies), `maskCodeLine`, and `maskSecretsDeep` (`__proto__` guard, `ODBCOpenEx`, `ExecuteCommand` flags, URL credentials, REST `Processes.Code` shaping).
- **ReDoS, HTTP, Task & DoS caps**: replaced `safe-regex`/`regexp-tree` with a zero-dependency static ReDoS analyzer (rejects variable quantifiers inside repeated groups and named backreferences); rejected FIFOs and device files in local file reads; hardened HTTP transport (`415` content-type, exact `/mcp`, `@` Host rejection, socket timeouts, SSE teardown wrapper); added caller-principal task isolation, `inflightPolls` coalescing, and `MAX_TASKS` cap in `Tm1TaskManager`; capped `buildCallGraph` with `maxNodes` (`2000`).
- **Sandbox & REST guards**: added space-insensitive `sandboxes.list()` verification and control-character checks in `tm1_manage_sandbox`; blocked `%2F` traversal and tightened `tm1.compile` detection in REST guard; blocked `TM1_ALLOW_UNMASKED_SECRETS` folder `.env` overrides.

### Changed (Breaking)

- **Tool surface consolidated (72 → 55 tools across 11 categories)**: merged overlapping sandbox, feeder, rules, TI process/export/import/diff/ref-check, error-log, and callgraph tools (`tm1_manage_sandbox`, `tm1_trace_feeders`, `tm1_get_cube_rules`, `tm1_check_cube_rule`, `tm1_get_process`, `tm1_upsert_process`, `tm1_check_process_code`, `tm1_diff_processes`, `tm1_export_process`, `tm1_import_process`, `tm1_error_logs`, `tm1_analyze_callgraph`) and removed `tm1_read_server_file`.
- **Codebase restructuring**: split `src/tm1-client/http.ts` (`http-utils.ts`, `http-errors.ts`, `async-ops.ts`), collapsed dead `src/schemas/` files into `src/types.ts`, removed `withAnnotations` runtime Proxy from production code, and consolidated `src/lib/` modules (`rules-text.ts`, `pro-format.ts`, `ti-lex.ts`, `tm1-name.ts`, `git-process.ts`, `callgraph/callGraph.ts`, `complexity/ti-lint.ts`).
- **New processes are created in one POST**: `tm1_upsert_process` and `tm1_import_process` send every field with the create, so a failed write no longer leaves an empty process; the upsert step list shows only `createProcess`. Reserved variable names (`NVALUE`, `SVALUE`, `VALUE_IS_STRING`) are rejected by dry runs and preflight too.
- **`tm1_import_process`**: `directory` together with `filePath`/`content` is rejected instead of silently using bundle mode.

### Fixed

- **`dryRun` wrote to TM1**: `tm1_upsert_process` with `copyFrom` copied despite `dryRun: true` and dropped code fields passed alongside (now rejected); `tm1_import_process` honoured `dryRun` only in bundle mode.
- **`tm1_error_logs` diagnose** missed v12 `ProcessLog_..._<process>.jsonl` files, and `logsFound` always equalled `logsReturned`.
- **`tm1_analyze_callgraph`** reports `nodeLimitReached` and `maxNodes` when the 2000-node cap truncates the graph.
- **`FEEDERS; # comment`** is recognised by `tm1_search_rules` and `tm1_audit_feeders`; every rules consumer shares one directive check.
- **TI parsing**: one `normalizeTiSource` for all analyses (consistent CRLF handling); an unterminated string ends at its line instead of swallowing the rest of the tab.

## [11.7.0] - 2026-12-14

### Added

- **Prolog dynamic datasource tracing (`tm1_trace_data_flow`)**: extracts `DataSourceType`, `DatasourceNameForServer`, `DatasourceCubeview`, and `DatasourceDimensionSubset` assignments in Prolog (literals, local variables, `|` concatenation, continued lines), marks them `datasourceSetInCode`, surfaces conditional/dynamic assignments in `unresolvedDatasources`, and lists unreadable views/subsets in `element.datasourceFetchErrors`.
- **Upfront bulk element validation & `allowStructureLoss` (`tm1_bulk_upsert_elements`)**: validates missing/String children, cycles (including through existing server edges), and type changes (String under consolidation, consolidation losing children unless `allowStructureLoss: true`) before writing anything, and unifies `dryRun: true` into `{ create, update, typeChanges, childrenReplaced }`.

### Changed

- **Atomic single-PATCH process writes**: `tm1_upsert_process`, `tm1_import_pro_file`, `tm1_import_process_from_git`, and `tm1_install_pro_bundle` now write all process parts in one `PATCH` instead of up to five sequential requests; `tm1_upsert_process` reports `appliedSteps` (`createProcess`, `updateProcess`, `compileProcess`) and `updatedParts`.
- **Atomic list-order bulk element creates**: `tm1_bulk_upsert_elements` creates missing elements with a single `POST /Elements` JSON array (preserving element `Index` order on v12), deduplicates repeated element names (last entry wins), and removes the legacy non-`$batch` fallback.
- **Faster audits, metadata, and cell pre-checks**:
  - `tm1_audit_naming` fetches process variables, subsets, and views in one bulk request each and scans hierarchy elements 4× in parallel.
  - `tm1_audit_feeders` filters consolidated elements server-side (`Type eq 3`), parses each cube's rules once, and caches failed hierarchy reads.
  - `tm1_trace_data_flow` deduplicates and parallelizes (8×) view/subset membership fetches and skips views/subsets irrelevant to the traced dimension.
  - `tm1_get_server_state` uses server-side `$top=0&$count=true` instead of five full collection listings.
  - `tm1_search_code` fetches only the requested `tabs` procedures.
  - `tm1_write_cells` probes hierarchies for consolidations 8× in parallel.

### Fixed

- **HTTP 429 retry for TM1 v12 throttling**: retries throttled requests up to 5 times with abortable exponential backoff (honoring `Retry-After`) and surfaces an actionable error if exhausted.
- **Keep-alive session race**: a timed-out keep-alive probe no longer clears a freshly rotated session cookie.
- **FileOps v11/v12 correctness**: selects `Files` (v12) vs `Blobs` (v11) by server version instead of falling back (preventing masked v12 errors and extra v11 404s), refuses v12 deletes when `@odata.type` is missing, short-circuits `create_folder` on v11, and avoids walking the Applications tree twice on upload.
- **Default member resolution (`tm1_resolve_default_members`)**: verifies against `}HierarchyProperties` (v11) / `DefaultMemberName` (v12), reads `Element.Level`, classifies `single_root` / `first_root` / `index_1`, and warns on stale stored defaults.
- **Case- and space-insensitive TM1 name matching**: fixed `tm1_write_cells` consolidated coordinate pre-checks, `tm1_search_elements` String attribute filtering, `tm1_import_pro_file` / `tm1_install_pro_bundle` existence checks, and `Dim:Hier` alternate-hierarchy subset tracing in `tm1_trace_data_flow`.
- **Process validation & secret masking**: `tm1_upsert_process`, `tm1_check_process_code`, and `tm1_import_process_from_git` reject duplicate variable `position` values (and `position <= 0`); `tm1_upsert_process` no longer overwrites stored ODBC passwords with `***` / `[redacted]` and honors `variables: []` in `dryRun`/`preflight`; compile/check errors pass through `maskSecretValues`.
- **Callgraph & lexer fixes**: `tm1_analyze_callgraph` now indexes zero-parameter processes, `tm1_analyze_chore_graph` includes `unresolvedCalls`, and `ASSIGNMENT_RE` no longer truncates `#` inside single-quoted string literals.
- **Timeout hints & packaging**: cancellable timeout hints now reference `tm1_get_activity` instead of removed `tm1_list_jobs`/`tm1_list_threads`; `prepack` uses Node `fs.rmSync` for Windows compatibility.
- **Tarball smoke test checks the keychain binding**: it loads `@napi-rs/keyring` from the installed package, so a tree missing the platform binary fails the gate instead of passing on an unconfigured start that never touches the keychain.

## [11.6.1] - 2026-12-14

### Fixed

- **Install size ~825 MB → ~54 MB**: the published `npm-shrinkwrap.json` carried every dev dependency (eslint, vitest, typescript and their native binaries for every OS), and npm installs all of a dependency's shrinkwrap entries. It is now stripped to production entries at pack time (`scripts/pack-shrinkwrap.mjs`), so dev-only advisories no longer reach users either. Affected every release since 6.1.0.
- **Tarball smoke test now installs what users install**: it serves the tarball from a throwaway local registry instead of `npm install ./x.tgz`, which ignores the shrinkwrap. It also fails if the published shrinkwrap holds dev entries, a dev dependency gets installed, or a dependency misses its pin.
- **MCP Registry publish**: waits up to 15 min for npm metadata (was 5).

## [11.6.0] - 2026-12-14

### Added

- **Entra ID sign-in through CAM** (`TM1_CAM_URL`, `tm1-mcp-server login <connection>`): a v11 TM1 behind an MFA-enforcing CAM namespace takes no password, and a hand-pasted `TM1_CAM_PASSPORT` died within the hour; the server now renews the passport from a keychain-held refresh token on every login.

## [11.5.0] - 2026-12-08

### Changed

- **Smaller `tools/list` payload**: removed the published `outputSchema` layer (`src/tools/schemas/`), cutting ~38 KB of JSON schema overhead per session while keeping `structuredContent`, `TM1_RESPONSE_MODE`, and `TM1_MAX_RESPONSE_CHARS` unchanged. `tm1_describe_tool` no longer accepts `includeOutputSchema`.
- **Streamlined TI deploys**: `preflight` on `tm1_upsert_process`, `tm1_import_pro_file`, `tm1_import_process_from_git`, and `tm1_install_pro_bundle` now defaults to `false` (opt-in) and runs TM1's native `tm1.CompileProcess` only — removing write-time static reference-checking and antipattern blocking (`tm1_validate_process_refs` remains available as an explicit tool).
- **Streamlined cube rules writes & checks**: `tm1_set_cube_rules` keeps `preflight: true` using TM1's native `tm1.CheckRules` only (dropping the static `DB()` heuristic and redundant post-write read-back); `tm1_check_cube_rule` and `tm1_check_all_cube_rules` likewise use native `tm1.CheckRules` directly.
- **Trimmed repository footprint**: removed wire/service contract fixtures and recorders, custom gate scripts (`check-conventions`, `check-output-schema-budget`), redundant unit tests, and verbose docs (~22k lines removed).

## [11.4.0] - 2026-12-08

### Changed

- **Unrestricted `TM1_MODE=readwrite`**: removed `confirm` / overwrite-confirmation parameters and checks across all mutating and destructive tools so `readwrite` imposes no extra confirmation friction.
- **Unrestricted `tm1_rest_write` / simplified `tm1_rest_read`**: removed opinionated path refusals from `src/tools/rest/guard.ts`, keeping path validation, read-only enforcement on `tm1_rest_read`, and secret/TI-code masking.
- **Removed automatic TI process backups**: stopped silently writing local `.json`/`.ti` backup files on process overwrites and removed `TM1_PROCESS_BACKUP_DIR`.

## [11.3.3] - 2026-12-08

### Changed

- **Updated README and package metadata**: rewrote `README.md` for clearer onboarding and updated the npm package `description`.

## [11.3.2] - 2026-12-06

_(11.3.1 was skipped: tag pushed before Dependabot commits on `main` were pulled.)_

### Added

- **Official MCP Registry publishing**: added `mcpName` (`io.github.ffschrattenecker/tm1-mcp-server`) to `package.json`, `server.json` manifest (`2025-12-11` schema), automatic version sync (`scripts/sync-server-json.mjs` + `lint:mcp-manifest`), and an OIDC-authenticated `publish-mcp` job in `.github/workflows/publish-npm.yml`.

## [11.3.0] - 2026-11-27

### Added

- **Opt-in search-mode tool discovery (`TM1_TOOL_DISCOVERY=search`)**: exposes a small pinned top-level set (`tm1_list_connections`, `tm1_rest_read`, `tm1_execute_mdx`, plus `execution.taskSupport` tools `tm1_execute_process` and `tm1_execute_chore` when enabled) alongside `tm1_search_tools`, `tm1_describe_tool`, `tm1_call_read_tool`, and `tm1_call_write_tool`, cutting initial `tools/list` payload size by >10x while keeping all 72 tools reachable on demand.
- **Zero-dependency field-weighted BM25F ranking (`src/tools/discovery/search-index.ts`)**: ranks `title > name > toolset > keywords > params > description` with TM1 jargon expansion (`TI` / `TurboIntegrator`, `SaveDataAll`, `ZeroOut`, `overfeeding`, `lock contention`, `PAE` / `v12`, etc.) and a 70% relative score cutoff.
- **Split read vs. write dispatch (`tm1_call_read_tool` / `tm1_call_write_tool`)**: preserves MCP `readOnlyHint` / `destructiveHint` approval UX for clients and omits `tm1_call_write_tool` completely in `readonly` mode or read-only toolset slices.

## [11.2.0] - 2026-11-27

### Added

- **`tm1_execute_mdx_set`** (`ExecuteMDXSetExpression`): evaluates standalone MDX set expressions and returns paginated tuples with member `uniqueName`, element `type`/`level`, and optional `attributes`.
- **Cell metadata flags on `tm1_execute_mdx` and `tm1_get_view`**: optional `cellProperties` (`RuleDerived`, `Updateable` decoded from bit 29 alongside raw `updateableBitmask`, `HasPicklist`) plus `private` (`PrivateViews`), `sandbox`, and `timeoutMs` support on `tm1_get_view`.
- **`tm1_get_activity`**: live activity and lock-contention snapshot normalizing v11 `Threads` and v12 `Jobs` alongside `Sessions`, highlighting waiters, lock holders, and longest elapsed/wait times.
- **`tm1_inspect_security`**: effective security inspector resolving a user (or `ActiveUser`) -> groups -> additive effective rights (`NONE < READ < WRITE < RESERVE < LOCK < ADMIN`) across `}CubeSecurity`, `}DimensionSecurity`, `}ElementSecurity_<dim>`, and `}ProcessSecurity`, and flagging `}CellSecurity_<cube>` / `}SecurityOverlayGlobal_<cube>`.
- **`tm1_query_logs`**: time-bounded `TransactionLogEntries` (cube/user/element filters) and `MessageLogEntries` (level/logger/search filters, secret-masked) queries on v11, with explicit `unavailable` reporting on v12.
- **Dimension storage order & `tm1_reorder_cube_dimensions`**: paired `includeDimensionOrder` (`displayOrder`, `storageOrder`, `storageMatchesDisplay`) on `tm1_get_cube_stats` and a safe `tm1_reorder_cube_dimensions` helper (default `dryRun=true`, size heuristics, `Sandboxes` validation, `percentMemoryChange` and before/after memory delta).

### Changed

- **`tm1_rest_read` / `tm1_rest_write` guard**: `ExecuteMDXSetExpression` refusals now point to `tm1_execute_mdx_set`.
- **Output schema budget**: re-baselined to `58_000` bytes (`52,902` bytes across 72 schemas).

## [11.1.0] - 2026-11-26

### Added

- **`TM1_TOOLSETS` server-level filter** accepts presets (`all`, `core`, `dev`, `audit`), any of the 11 category names, or short aliases (`ti`, `dimensions`, `rules`, `chores`, `ops`, `files`) to trim `tools/list` context cost; `tm1_list_connections` always remains registered.
- **`TM1_MCP_HTTP_ALLOWED_HOSTS`** allows extra reverse-proxy or container `Host` header values (hostname or exact `host:port`) past DNS-rebinding protection in HTTP mode.
- **MCP Tasks (`io.modelcontextprotocol/tasks`)** for `tm1_execute_process` and `tm1_execute_chore`, backed directly by TM1 `/_async('id')` handles (`tasks/get`, `tasks/cancel`) over stateless HTTP when the client advertises task support, with synchronous execution fallback otherwise.
- **OpenTelemetry W3C trace context propagation** (`traceparent`, `tracestate`, `baggage`) from MCP request `_meta` (with HTTP header fallback) into pino log bindings (`trace_id`, `span_id`, `traceparent`) and outbound TM1 HTTP requests.

### Changed

- **Migrated from `@modelcontextprotocol/sdk` v1 to `@modelcontextprotocol/server` v2** (`2026-07-28` stateless spec with automatic `2025-*` stateless fallback via `createMcpHandler` and `serveStdio`), removing the `logging` capability and the `setRequestHandler` monkey-patch.
- **Memoized compiled tool validators and the slimmed `tools/list` payload** per `(registry.revision, mode, toolsets, responseMode, maxResponseChars)` instead of re-serializing 67 Zod schemas on every stateless HTTP request.
- **Unified HTTP timeout, header, and re-auth handling**: `RequestOptions` (`signal`, `timeoutMs`) now flow into `requestBinary()` and `requestRawBytes()`, while shared TM1 headers and 401 re-authentication are consolidated across `http.ts` and `session-manager.ts`.
- **Consolidated duplicate TI/rule comment lexing** by folding `rulesLinter.ts` into `src/lib/ti-lex.ts`.
- **Replaced hardcoded package-name references** in CLI hints with `NAME` from `version.ts`.
- **Updated documentation** in `docs/ARCHITECTURE.md`, `docs/CONFIGURATION.md`, `docs/TOOLS.md`, `.env.example`, and `README.md`.

### Fixed

- **Secret masking in `normalizeErrorResult`**: recursively masks secret-named keys and secret values across structured and plain-text error results while preserving `code` and `hint`.
- **Dynamic connection refresh**: `connection` / `connectionB` validate as dynamic strings (`z.string().min(1)`) rather than a stale startup `z.enum`, so newly added connection folders work after `registry.refresh()` without restarting.
- **TI & rules comment edge cases**: `FEEDSTRINGS;` and `FEEDERS;` markers with trailing `#` comments are recognized in `rulesParser.ts` / `referenceIndex.ts`, and `#` inside single-quoted TI string literals is preserved in `tiParser.ts`.
- **Tool doc generator sentence splitting** (`scripts/gen-tool-list.mjs`) no longer splits on abbreviations (`e.g.`) or chops mid-word.

## [11.0.0] - 2026-11-18

### Added

- **`tm1_files_write` op='create_folder'** creates one folder level per call; an existing folder answers `created=false`. `container='applications'` works on v11 and v12; `files` nests on v12 only, and v11 answers `UNSUPPORTED_OPERATION`.
- **Binary files move by host path.** `tm1_files_write` upload takes `sourcePath` and sends that file byte-for-byte; `tm1_files_read` get takes `writeToFile` and saves the whole file untruncated, answering with path, size and SHA-256. Both follow `TM1_LOCAL_FILE_ROOT`.
- **Every upload is read back and compared by SHA-256** (`sha256`, `verified`). A failed read-back leaves the upload standing and reports `verified=false`.

### Changed

- **BREAKING: an upload to `container='applications'` refuses a document that already exists** (`CONFLICT`) unless `overwrite=true` is passed. The `files` container replaces as before.
- **A timed-out MDX or view read is cancelled on the server.** Cellset reads and view executions run async (`Prefer: respond-async`) and are `DELETE`d on timeout or abort; `LOCK_TIMEOUT` carries `cancelled: true|false`.
- **`tm1_sample_cells` with `includeStrings` uses `NONEMPTY` instead of a per-tuple `FILTER`.**
- **`TM1_LOCAL_FILE_ROOT` takes several directories**, separated by `;`.

### Fixed

- **`tm1_files_write` op='delete' no longer removes a v12 folder with everything in it.** Non-empty folders are refused with `UNSUPPORTED_OPERATION`; empty folders are deleted in both containers.
- **A host path through a dangling symlink is refused** by `TM1_LOCAL_FILE_ROOT`.
- **Sandbox mode refuses a control cube named with a leading space.**
- **`tm1_write_cells` accepts the target sandbox as a qualified member** (`[Sandboxes].[Sandboxes].[mcp-x]`).
- **`tm1_write_cells` reports an unanswered per-cell write as `unknown`.**
- **An error's own hint is no longer replaced by the tool's general one.**
- **Unread response bodies are released** on 401 re-login and uploads.

---

For older releases (v10.x and earlier), see `git log` / GitHub release history.
