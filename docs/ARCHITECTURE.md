# Architecture

Layering and conventions for contributors adding TM1 calls or tools.

## Layers

```
src/index.ts, src/build-mcp-server.ts   MCP server wiring (stdio + Streamable HTTP)
  src/tasks/tm1-task-manager.ts         MCP Tasks backed by TM1 /_async('id')
  src/lib/trace-context.ts              W3C traceparent/tracestate/baggage propagation
         │
         ▼
src/tools/**                            MCP tool surface (one file per tool)
  src/tools/compiled-surface.ts         Memoized Zod validators & slimmed tools/list
  src/tools/discovery/                  Optional BM25F search & read/write meta-tools
  src/tools/rest/guard.ts               Path/method/masking guard for tm1_rest_*
         │
         ▼
src/connections.ts                      ConnectionRegistry (multi-connection routing)
         │
         ▼
src/tm1-client.ts                       TM1Client facade (lifecycle + 15 services)
         │
         ▼
src/tm1-client/services/*               Domain-scoped REST wrappers (TM1py-style)
         │
         ▼
src/tm1-client/http.ts                  TM1HttpClient (auth, retry, timeout, errors)
  src/tm1-client/http-utils.ts          URL/JSON/payload helpers
  src/tm1-client/http-errors.ts         HTTP/OData error mapping
  src/tm1-client/async-ops.ts           TM1 /_async('id') polling & cancellation
  src/session-manager.ts                Cookie/session lifecycle & keep-alive
  src/tm1-client/dispatcher.ts          undici TLS & SOCKS5 dispatcher

src/schemas/*                           Canonical Zod wire shapes (cells.ts, processes.ts)
src/types.ts                            Shared domain TypeScript interfaces & errors
```

## Single source of truth for schemas

Wire shapes shared between the client and tool layers live in `src/schemas/` (`cells.ts`, `processes.ts`) as Zod schemas, while plain TypeScript domain interfaces live in `src/types.ts`. `src/schemas/` never imports from `src/tools/`, `src/tm1-client/`, or `src/types.ts` (enforced by `tests/unit/schema-single-source.test.ts`). Domain helpers under `src/lib/` are grouped into cohesive modules (`rules-text.ts`, `pro-format.ts`, `ti-lex.ts`, `tm1-name.ts`, `git-process.ts`, `callgraph/callGraph.ts`, `complexity/ti-lint.ts`).

## Server, transports & mode gating

- **Transports**: `serveStdio` (default) and `createMcpHandler` in `src/http-transport.ts` (`TM1_MCP_TRANSPORT=http`, stateless MCP v2 `2026-07-28` with `2025-*` fallback).
- **Compiled surface**: `src/tools/compiled-surface.ts` memoizes compiled validators and the slimmed `tools/list` payload per `(registry.revision, mode, toolsets, responseMode, maxResponseChars)`.
- **MCP Tasks**: `src/tasks/tm1-task-manager.ts` backs `tm1_execute_process` and `tm1_execute_chore` with TM1 `/_async('id')` handles for `tasks/get` and `tasks/cancel`, falling back to synchronous execution when the client does not advertise task support.
- **Mode & toolset gating**: `TM1_MODE` (`readonly`, `sandbox`, `readwrite`) and `TM1_TOOLSETS` (`src/tools/toolsets.ts`) control which tools are registered. `TM1_TOOL_DISCOVERY=search` layers `src/tools/discovery/` on top of `CompiledToolSurface`, reusing the same validation, mode gates, and result projection.

## Connections & tools

- **`ConnectionRegistry` (`src/connections.ts`)**: manages `<name>/.env` folders (or single `TM1_BASE_URL` mode) and instantiates `TM1Client` + `SessionManager` lazily per connection. Process-global state (callgraph cache, mutation events) is keyed by `connectionIdOf(config)`.
- **`defineTool()` (`src/tools/define-tool.ts`)**: declares name, description, input/output Zod schemas, annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`), and handler in one place. For multi-connection setups it injects a dynamic `connection` string parameter, strips it before invoking the handler, enforces per-connection mode and version gates, and passes the resolved `TM1Client`. `connectionless: true` tools receive the registry instead.
- **Output & secrets**: output schemas are strict (`additionalProperties: false`); secrets are masked in tool output and errors via `src/lib/mask-secrets.ts`.

## Services & `TM1Client`

`TM1Client` holds `private readonly http: TM1HttpClient` (composition, not inheritance) so tools cannot call raw `.request()` directly — all TM1 calls go through one of the 15 domain services under `src/tm1-client/services/`:

`batch`, `cubes`, `dimensions`, `hierarchies`, `cells`, `views`, `subsets`, `elements`, `processes`, `chores`, `security`, `server`, `files`, `sandboxes`, `rest`.

- **Conventions**: domain-scoped method names (`cubes.list()`), optional `opts?: { timeoutMs?: number; signal?: AbortSignal }`, `{ async: true }` for long TI runs, numeric major version checks (`this.http.version === 11`), warnings-only logging via `this.http.logger`.
- **Capability caching**: services stay stateless except for tri-state capability probes (`BatchService.supported`, `ProcessService.callgraphShape`) that reset on failure.
- **`$batch` semantics**: TM1 OData `$batch` is non-atomic (continue-on-error). `BatchUnsupportedError` triggers fallback only before the first successful batch on a connection; callers must keep the first pass replay-safe.
- **Init order**: `ElementService` depends on `CellService` and `BatchService`, which are initialized first in `TM1Client`.
- **`rest` service**: thin passthrough used only by `tm1_rest_read` / `tm1_rest_write` after `src/tools/rest/guard.ts`.

## Tests

- **Unit tests (`tests/unit/`, `npm test`)**: fast mocked suites covering tool behavior, request shapes, schemas, and service logic. Run one file with `npx vitest run tests/unit/<file>.test.ts`.
- **Live tests (`tests/live/`, `npm run test:live`)**: opt-in integration tests against a real TM1 server (never run in CI).
