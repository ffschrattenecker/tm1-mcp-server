<!-- The list between the TOOLS-AUTOGEN sentinels below is GENERATED from the
     source by scripts/gen-tool-list.mjs. Regenerate with
     `npm run tools:update-readme`; any hand edit inside the sentinels is
     overwritten without warning. Text outside them is hand-written and kept. -->

# Tool reference

Every tool this server can register, with the first sentence of the description
the model sees.

Two things the raw list does not show:

- **No single server exposes all of them.** `TM1_MODE=readonly` (the default)
  registers read tools only, `TM1_TOOLSETS` narrows registered categories
  (presets `core`, `dev`, `audit`, `all`), and `tm1_save_data` is v11-only.
- **Long-running execution (`tm1_execute_process`, `tm1_execute_chore`)**
  supports `io.modelcontextprotocol/tasks` backed by TM1 `/_async('id')` handles
  for non-blocking status polling and cancellation over stateless HTTP when the
  client advertises task support.
- **Object CRUD goes through `tm1_rest_read` / `tm1_rest_write`**: any path
  relative to `/api/v1/`, narrowed with `$select`/`$filter`/`$top`. Collections
  include `}` control objects (`$filter=not startswith(Name,'}')`) and OData
  string comparison is case-sensitive (`tolower()`). The write tool refuses what
  a dedicated tool owns — process bodies, rules, cell writes, files, `$batch`,
  Execute actions — and names the tool to use.
- **Destructive tools require a `confirm` argument** that repeats the target
  name verbatim — `tm1_rest_write` (DELETE and cancel actions),
  `tm1_files_write`, `tm1_delete_elements`, `tm1_clear_cube`,
  `tm1_execute_process`, `tm1_execute_chore`, `tm1_write_cells`,
  `tm1_set_cube_rules`. The create-or-update tools (`tm1_upsert_process`,
  `tm1_import_pro_file`, `tm1_import_process_from_git`,
  `tm1_install_pro_bundle`) need it once the target exists, and
  `tm1_bulk_upsert_elements` when its plan would remove children. It is misuse
  protection against a mis-fired call, not access control.
- **With several connections, every tool takes `connection`**, and the comparison
  tools (`tm1_compare_environments`, `tm1_diff_cube_rules`, `tm1_diff_hierarchy`,
  `tm1_diff_processes`) also take an optional `connectionB` to compare against.
  Only read-only tools accept a second connection.

The `.pro` and git round-trip tools (`tm1_import_pro_file`,
`tm1_export_process_to_pro`, `tm1_install_pro_bundle`,
`tm1_diff_process_with_file`, `tm1_export_process_to_git`,
`tm1_import_process_from_git`) live under `ti-development`; the `.pro` parser
handles tabs (572-575), parameters (560/561/590/637), variables (577-582) and
datasource (562-589).

<!-- TOOLS-AUTOGEN:START -->

## Tools (72)

### analysis (11)

- `tm1_analyze_callgraph` — Build a process call graph (ExecuteProcess/RunProcess) for a TI process
- `tm1_analyze_chore_graph` — Build downstream call graphs for every task of a TM1 chore
- `tm1_analyze_object_usage` — Find every reference to a cube or dimension across all TI processes (CellGet/Put, ViewExtract, ZeroOut, …) and cube rules (DB(), [dim].[el])
- `tm1_audit_complexity` — Bulk-scan TI processes and cube rules for complexity metrics (LOC, branches, max nesting, score)
- `tm1_audit_feeders` — Static rule + optional cube-stats audit for overfeeding across cubes (not per-cell)
- `tm1_audit_naming` — Bulk-scan TM1 objects against IBM PA 2.0/3.1 naming conventions; reports hard violations only
- `tm1_check_v12_readiness` — Static gap-analysis against the TM1 / Planning Analytics v12 (Cloud Native) deprecation list
- `tm1_compare_environments` — Drift overview of connection vs connectionB (e.g. PROD vs DEV): per object type, objects on one side only and objects that differ, with the differing aspects
- `tm1_diff_cube_rules` — Diff a cube's rules across connections (connectionB) or against cubeB as unified hunks, including dimension lists and SKIPCHECK/FEEDERS presence
- `tm1_diff_hierarchy` — Diff a hierarchy across connections (connectionB) or against dimensionB: elements, edges, weights, reparented children, attributes
- `tm1_trace_data_flow` — Trace data flow into and out of a cube in one call

### celldata (9)

- `tm1_check_feeders` — Runtime target-cell feeder check: list unfed cells (fed=false) underlying a consolidated or rule cell
- `tm1_check_writable_coords` — Pre-flight check before CellPutN/CellPutS
- `tm1_execute_mdx` — Execute an MDX query against the TM1 server and return structured cell data with axes
- `tm1_execute_mdx_set` — Evaluate an MDX set expression against TM1 (ExecuteMDXSetExpression) and return paginated tuples with member metadata
- `tm1_get_view` — Execute a named public or private cube view and return structured cell data with axes
- `tm1_sample_cells` — Return up to maxCells populated cells from a cube without guessing coordinates — builds a NON EMPTY CROSSJOIN MDX over the cube's dimensions and HEAD-limits it
- `tm1_trace_cell_calculation` — Trace how a cell value is calculated: recursive component tree (Consolidation/Rule/Simple), status, value, and matching rule statements
- `tm1_trace_feeders` — Runtime source-cell feeder trace: list cells fed FROM a leaf cell and the feeder statements that fire
- `tm1_write_cells` — Write one or more cell values directly to a TM1 cube via REST

### dimension-management (3)

- `tm1_bulk_upsert_elements` — Create or update multiple elements in a TM1 hierarchy in bulk (two-pass: leafs first, then consolidations)
- `tm1_delete_elements` — Delete many elements from one TM1 dimension hierarchy in a single call ($batch where the server supports it)
- `tm1_update_element_attribute_value` — Set attribute values on elements by writing to the }ElementAttributes_{Dim} control cube

### fileops (3)

- `tm1_files_read` — Read the TM1 server's file storage
- `tm1_files_write` — Change the TM1 server's file storage
- `tm1_read_server_file` — Read a text file from the TM1 server's file system as TI sees it, such as an export a TI process wrote with ASCIIOutput

### metadata (3)

- `tm1_list_processes_grouped` — Group TI processes by name prefix to give a structural overview without listing every process
- `tm1_resolve_default_members` — Resolve N hierarchies' effective default members in parallel from one tool call; pass items:[{dimensionName}] with a single entry for a one-off lookup
- `tm1_search_elements` — Find elements by a business term instead of guessing names: case-insensitive substring match on names and Alias values

### model-building (8)

- `tm1_check_all_cube_rules` — Syntax-check the already-stored rules of every cube on the server; returns only cubes with errors
- `tm1_check_cube_rule` — Syntax-check unsaved candidate rules, an edits patch, or a local file for one cube via tm1.CheckRules without saving
- `tm1_clear_cube` — Wipe every cell in a cube
- `tm1_get_all_cube_rules` — Bulk-load rules text (or per-cube metrics with summary=true) for all cubes in one call
- `tm1_get_cube_rules` — Get the rules text for one TM1 cube (returns empty string if none)
- `tm1_reorder_cube_dimensions` — Inspect or reorder a cube's internal storage dimensions (tm1.DimensionsStorageOrder / tm1.ReorderDimensions)
- `tm1_search_rules` — Regex search across cube rules text; returns matching cube names, line numbers, and lines
- `tm1_set_cube_rules` — Create or replace the rules for a TM1 cube

### operations (10)

- `tm1_diagnose_process_error` — One-call error diagnosis for a failed TI process: lists matching error logs, fetches their content, and optionally includes cascade-related sibling logs (same…
- `tm1_get_activity` — Snapshot live TM1 server activity and lock contention (Threads on v11, Jobs on v12) plus active Sessions
- `tm1_get_cube_stats` — Read }StatsByCube metrics for one or more cubes (memory, populated cells, fed cells, feeder efficiency)
- `tm1_get_error_log_content` — Fetch the raw text of one TI error log file produced by a failed process run
- `tm1_get_server_state` — Health-check style snapshot of the TM1 server in one call
- `tm1_inspect_security` — Inspect effective TM1 security rights for a user (or the current ActiveUser) across groups, cubes, dimensions, elements, and processes
- `tm1_list_connections` — List the TM1 connections this server can reach (rescans the connections folder first, so new or changed ones show up without a restart): name (the `connection`…
- `tm1_list_error_logs` — List TI process error log files on the TM1 server, newest first
- `tm1_query_logs` — Query time-bounded TM1 TransactionLogEntries (cube/user/element cell changes) or MessageLogEntries (server/process log) on v11
- `tm1_save_data` — Persist in-memory cube data to disk: SaveDataAll (all cubes) or CubeSaveData when `cube` is given

### rest (2)

- `tm1_rest_read` — GET any TM1 REST path (relative to /api/v1/), plus POST Processes('P')/tm1.Compile and the function Cubes('C')/tm1.DimensionsStorageOrder()
- `tm1_rest_write` — POST/PATCH/PUT/DELETE any TM1 REST path (relative to /api/v1/), e.g. POST Dimensions, PATCH Chores('X') {Active}, POST Cubes('C')/tm1.Unload, DELETE…

### sandboxes (6)

- `tm1_compare_sandbox` — Answer 'what has this sandbox changed?': run the same MDX on base data and in the sandbox and list the cells that differ (base, sandbox, change)
- `tm1_create_sandbox` — Create a sandbox: a private copy-on-write layer over base data for what-if writes
- `tm1_delete_sandbox` — Delete a sandbox and every change in it
- `tm1_discard_sandbox` — Throw away every change in a sandbox but keep the sandbox itself
- `tm1_list_sandboxes` — List the signed-in user's sandboxes with their state (active, loaded, queued)
- `tm1_publish_sandbox` — Publish a sandbox: merge its changes into base data

### scheduling (2)

- `tm1_execute_chore` — Execute a TM1 chore immediately, bypassing its schedule
- `tm1_update_chore` — Update an existing TM1 chore

### ti-development (15)

- `tm1_check_process_code` — Compile-check and static-lint unsaved TI tab code without saving (pre-flight before tm1_upsert_process)
- `tm1_copy_process` — Copy a TI process to a new name
- `tm1_diff_process_with_file` — Diff an installed TI process on the server against a local .pro file (code tabs, parameters, variables, datasource)
- `tm1_diff_processes` — Diff two installed TI processes (code tabs, parameters, variables, datasource) on one server or across connections (connectionB, e.g. DEV vs PROD)
- `tm1_execute_process` — Execute a TurboIntegrator process on the TM1 server with optional parameters
- `tm1_export_process_to_git` — Export one TI process to the tm1-git two-file layout ('{name}.json' structure + '{name}.ti' code); inline by default or written to writeToDir
- `tm1_export_process_to_pro` — Export one TI process as a legacy .pro file body (inline by default, or saved via writeToFile); round-trips with tm1_import_pro_file
- `tm1_get_all_processes_code` — Bulk-load source code (four tabs) and HasSecurityAccess for all TI processes in one call (or line counts with summary=true)
- `tm1_get_process` — Read one TI process as structured JSON (four code tabs, parameters, variables, ignored columns, datasource, HasSecurityAccess) matching tm1_upsert_process
- `tm1_import_pro_file` — Deploy one TI process from a legacy .pro file (filePath or inline content); supports create, update, or upsert (default)
- `tm1_import_process_from_git` — Deploy one TI process from the tm1-git two-file layout ('{name}.json' + '{name}.ti', via paths or inline content); supports create, update, or upsert (default)
- `tm1_install_pro_bundle` — Deploy all .pro files from a host directory in one call using tm1_import_pro_file logic per file
- `tm1_search_code` — Regex search across all TI process code (Prolog/Metadata/Data/Epilog); returns paginated hits or counts via groupBy='process'|'tab'
- `tm1_upsert_process` — Create or update a TI process from structured JSON (code tabs, parameters, variables, datasource; pairs with tm1_get_process)
- `tm1_validate_process_refs` — Verify cube, dimension, and element literals in a live or .pro TI process against server metadata

<!-- TOOLS-AUTOGEN:END -->
