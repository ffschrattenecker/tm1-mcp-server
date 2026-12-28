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
  client advertises task support. Any other client passes `timeoutMs`: when the
  wait ends first, the result carries a `runId` for `tm1_run_status`.
- **Object CRUD goes through `tm1_rest_read` / `tm1_rest_write`**: any path
  relative to `/api/v1/`, narrowed with `$select`/`$filter`/`$top`. Collections
  include `}` control objects (`$filter=not startswith(Name,'}')`) and OData
  string comparison is case-sensitive (`tolower()`). Prefer a dedicated tool where
  one exists: the write tool sends what it is given, without preflight or read-back.
- **With several connections, every tool takes `connection`**, and the comparison
  tools (`tm1_compare_environments`, `tm1_diff_cube_rules`, `tm1_diff_hierarchy`,
  `tm1_diff_processes`) also take an optional `connectionB` to compare against.
  Only read-only tools accept a second connection.

The `.pro` and git round-trip tools (`tm1_import_process`, `tm1_export_process`,
`tm1_diff_processes`) live under `ti-development`; the `.pro` parser in
`src/lib/pro-format.ts` handles tabs (572-575), parameters (560/561/590/637),
variables (577-582) and datasource (562-589).

With `TM1_TOOL_DISCOVERY=search` the list below is not what the client sees.
The client gets the pinned tools (`tm1_list_connections`, `tm1_rest_read`,
`tm1_execute_mdx`, plus `tm1_execute_process` and `tm1_execute_chore` with MCP
Tasks) and four meta-tools that are not in this list:
`tm1_search_tools` (ranked search over name, description and keywords),
`tm1_describe_tool` (one tool's full description, annotations and input schema),
`tm1_call_read_tool` (dispatches any read-only tool) and `tm1_call_write_tool`
(dispatches mutating tools; omitted when writes are not enabled). Settings are in
[CONFIGURATION.md](CONFIGURATION.md).

<!-- TOOLS-AUTOGEN:START -->

## Tools (56)

### analysis (8)

- `tm1_analyze_callgraph` — Build TI ExecuteProcess/RunProcess call graph starting from a process (`start`), global fan-out/fan-in ranking (when `start` and `choreName` are omitted), or…
- `tm1_analyze_object_usage` — Find every reference to a cube or dimension across all TI processes (CellGet/Put, ViewExtract, ZeroOut, …) and cube rules (DB(), [dim].[el])
- `tm1_audit_feeders` — Static rule + optional cube-stats audit for overfeeding across cubes (not per-cell)
- `tm1_check_v12_readiness` — Static gap-analysis against the TM1 / Planning Analytics v12 (Cloud Native) deprecation list
- `tm1_compare_environments` — Drift overview of connection vs connectionB (e.g. PROD vs DEV): per object type, objects on one side only and objects that differ, with the differing aspects
- `tm1_diff_cube_rules` — Diff a cube's rules across connections (connectionB) or against cubeB as unified hunks, including dimension lists and SKIPCHECK/FEEDERS presence
- `tm1_diff_hierarchy` — Diff a hierarchy across connections (connectionB) or against dimensionB: elements, edges, weights, reparented children, attributes
- `tm1_trace_data_flow` — Trace data flow into and out of a cube in one call

### celldata (9)

- `tm1_cell_snapshot` — Find out what a process, rule change or write did to the data: op='save' runs an MDX and keeps its cells, op='compare' runs the same MDX again and lists the…
- `tm1_check_writable_coords` — Pre-flight check before CellPutN/CellPutS
- `tm1_execute_mdx` — Execute an MDX query against the TM1 server and return structured cell data with axes
- `tm1_execute_mdx_set` — Evaluate an MDX set expression against TM1 (ExecuteMDXSetExpression) and return paginated tuples with member metadata
- `tm1_get_view` — Execute a named public or private cube view and return structured cell data with axes
- `tm1_sample_cells` — Return up to maxCells populated cells from a cube without guessing coordinates — builds a NON EMPTY CROSSJOIN MDX over the cube's dimensions and HEAD-limits it
- `tm1_trace_cell_calculation` — Trace how a cell value is calculated: recursive component tree (Consolidation/Rule/Simple), status, value, and matching rule statements
- `tm1_trace_feeders` — Runtime feeder diagnostics on a cell: trace outgoing feeders from a leaf source cell (mode='trace', default), or check a consolidated/rule target cell for…
- `tm1_write_cells` — Write one or more cell values directly to a TM1 cube via REST

### dimension-management (3)

- `tm1_bulk_upsert_elements` — Create or update multiple elements in a TM1 hierarchy in bulk (two-pass: leafs first, then consolidations)
- `tm1_delete_elements` — Delete many elements from one TM1 dimension hierarchy in a single call via $batch
- `tm1_update_element_attribute_value` — Set attribute values on elements by writing to the }ElementAttributes_{Dim} control cube

### fileops (2)

- `tm1_files_read` — Read the TM1 server's file storage
- `tm1_files_write` — Change the TM1 server's file storage

### metadata (3)

- `tm1_get_elements` — Read elements of a hierarchy with type, level, parents, children and attribute values: the ones in `names`, or all that match `type`, `level` and `parent` (its…
- `tm1_resolve_default_members` — Resolve N hierarchies' effective default members in parallel from one tool call; pass items:[{dimensionName}] with a single entry for a one-off lookup
- `tm1_search_elements` — Find elements by a business term instead of guessing names: case-insensitive substring match on names and Alias values

### model-building (6)

- `tm1_check_cube_rule` — Syntax-check unsaved candidate rules, an edits patch, or a local file for one cube via tm1.CheckRules without saving, or re-check the already-stored rules of…
- `tm1_clear_cube` — Wipe every cell in a cube
- `tm1_get_cube_rules` — Get rules text for one TM1 cube (when cubeName is given, with optional outline=true or lineRange=[from, to]), or bulk-load rules / per-cube metrics…
- `tm1_reorder_cube_dimensions` — Inspect or reorder a cube's internal storage dimensions (tm1.DimensionsStorageOrder / tm1.ReorderDimensions)
- `tm1_search_rules` — Regex search across cube rules text; returns matching cube names, line numbers, and lines
- `tm1_set_cube_rules` — Create or replace the rules for a TM1 cube

### operations (9)

- `tm1_error_logs` — Inspect TI process error logs on the TM1 server: 'diagnose' (default: find and tail matching logs + cascade siblings for processName), 'list' (browse or…
- `tm1_get_activity` — Snapshot live TM1 server activity and lock contention (Threads on v11, Jobs on v12) plus active Sessions
- `tm1_get_cube_stats` — Read }StatsByCube metrics for one or more cubes (memory, populated cells, fed cells, feeder efficiency)
- `tm1_get_server_state` — Health-check style snapshot of the TM1 server in one call
- `tm1_inspect_security` — Inspect effective TM1 security rights for a user (or the current ActiveUser) across groups, cubes, dimensions, elements, and processes
- `tm1_list_connections` — List the TM1 connections this server can reach (rescans the connections folder first, so new or changed ones show up without a restart): name (the `connection`…
- `tm1_query_logs` — Query time-bounded TM1 TransactionLogEntries (cube/user/element cell changes) or MessageLogEntries (server/process log) on v11
- `tm1_run_status` — Wait for or check a process or chore run that was still going when tm1_execute_process / tm1_execute_chore stopped waiting (status='running' with a runId)
- `tm1_save_data` — Persist in-memory cube data to disk: SaveDataAll (all cubes) or CubeSaveData when `cube` is given

### rest (2)

- `tm1_rest_read` — GET any TM1 REST path (relative to /api/v1/), plus POST Processes('P')/tm1.Compile and the function Cubes('C')/tm1.DimensionsStorageOrder()
- `tm1_rest_write` — POST/PATCH/PUT/DELETE any TM1 REST path (relative to /api/v1/), e.g. POST Dimensions, PATCH Chores('X') {Active}, POST Cubes('C')/tm1.Unload, DELETE…

### sandboxes (4)

- `tm1_compare_sandbox` — Answer 'what has this sandbox changed?': run the same MDX on base data and in the sandbox and list the cells that differ (base, sandbox, change)
- `tm1_list_sandboxes` — List the signed-in user's sandboxes with their state (active, loaded, queued)
- `tm1_manage_sandbox` — Create, discard (reset changes), or delete a TM1 sandbox
- `tm1_publish_sandbox` — Publish a sandbox: merge its changes into base data

### scheduling (2)

- `tm1_execute_chore` — Execute a TM1 chore immediately, bypassing its schedule
- `tm1_update_chore` — Update an existing TM1 chore

### ti-development (8)

- `tm1_check_process_code` — Compile-check and static-lint TI code without saving (pre-flight before tm1_upsert_process)
- `tm1_diff_processes` — Diff two installed TI processes on one server or across connections (connectionB, e.g. DEV vs PROD), or diff an installed process against a local .pro file…
- `tm1_execute_process` — Execute a TurboIntegrator process on the TM1 server with optional parameters
- `tm1_export_process` — Export one TI process in '.pro' (single file, default) or 'git' ('{name}.json' + '{name}.ti' pair) format
- `tm1_get_process` — Read one TI process (when processName is given) as structured JSON matching tm1_upsert_process, or bulk-load / summarize / prefix-group all TI processes when…
- `tm1_import_process` — Deploy a TI process from a '.pro' file (filePath/content), a '.pro' directory bundle (directory), or a 'git' pair ('{name}.json' + '{name}.ti' via paths or…
- `tm1_search_code` — Regex search across all TI process code (Prolog/Metadata/Data/Epilog); returns paginated hits or counts via groupBy='process'|'tab'
- `tm1_upsert_process` — Create or update a TI process from structured JSON (code tabs, parameters, variables, datasource; pairs with tm1_get_process)

<!-- TOOLS-AUTOGEN:END -->
