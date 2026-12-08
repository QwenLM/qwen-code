# Managed Agent Extension MCP `description` and `discoveryTimeoutMs`

[English](2026-12-04-managed-mcp-options.md) | [简体中文](2026-12-04-managed-mcp-options.zh-CN.md)

Status: implemented directly on `main` for Issue #19164 (first half; `trust` is handled separately with Workspace policy enforcement).

## Problem and baseline behavior

Extension packages such as `browse-use` declare per-server `description` and `discoveryTimeoutMs` options on MCP server definitions (`mcpServers.<name>`), matching the local Qwen Code daemon's `MCPServerConfig`.

In Managed Agent today:

1. `parseManagedMcpRecipe` only accepts `command`, `args`, `env`, `timeout`, `url`, `httpUrl`, `headers`, and `type`. Declaring `description` or `discoveryTimeoutMs` fails package preparation with `Invalid Managed MCP recipe.`.
2. `ManagedMcpRuntime` uses a single fixed 25s constant (`TIMEOUT_MS`) for `client.connect` and catalog listing (`tools/list`, `resources/list`, `prompts/list`), while recipe `timeout` only controls tool-call invocations (`timeoutMs`, defaulting to 600s). There is no per-server discovery timeout override or server-level `description` metadata.

## Design and scope boundaries

### In scope

- Accept optional `description` and `discoveryTimeoutMs` on `ManagedMcpRecipe` (`packages/core/src/extension/managed-mcp-recipe.ts`):
  - `description`: string without NUL bytes, bounded to `<= 4096` UTF-8 bytes so stored catalog resources stay well within inline resource limits.
  - `discoveryTimeoutMs`: safe integer in milliseconds (`100..300_000`), matching the daemon's discovery timeout bounds (`MIN_DISCOVERY_TIMEOUT_MS`..`MAX_DISCOVERY_TIMEOUT_MS`).
- Carry optional `description` (omitted when blank) and `discoveryTimeoutMs` from extension recipes into `ManagedMcpDefinition` (`managed-extension-manifests.ts`) and validate them in `ManagedMcpRuntime` (`managed-mcp-runtime.ts`).
- Apply `discoveryTimeoutMs` independently of tool-call `timeoutMs` during MCP discovery:
  - When `discoveryTimeoutMs` is configured, enforce a single shared discovery budget (`Date.now() + discoveryTimeoutMs`) across `client.connect` and catalog listing (`tools/list`, `resources/list`, `prompts/list`) on `mcp-configure`, and across catalog refresh on `mcp-discover`.
  - When `discoveryTimeoutMs` is omitted, preserve the existing `TIMEOUT_MS` (`25_000` ms) default unchanged.
  - Tool-call invocations (`mcp-invoke`) continue to use `timeoutMs ?? REQUEST_TIMEOUT_MS` (`600_000` ms), completely unaffected by `discoveryTimeoutMs`.
- Preserve `description` end-to-end as server label/explanatory metadata:
  - `ManagedPackageInspection.mcpServers[].recipe` already retains validated recipe fields for package preview and inspection.
  - `ManagedMcpCatalog` includes optional `description` when non-blank (omitted otherwise, preserving byte-identical output for existing servers).
  - `HostedMcpSession.tools()` appends the server description to exposed MCP tool descriptions when present.
  - Managed Agent Server projects optional `description` onto `ManagedDiagnosticMcpServer` (Session resources, reading from extension contributions and published catalogs) and `PublicMcpServerCatalog` (MCP catalog API), with OpenAPI schema and regenerated WebShell API types updated.
  - WebShell `ManagedDiagnosticsPanel` renders `server.description` when present.
- `includeTools` selects exact tool names advertised by the MCP server. The managed runtime publishes the selected tools in each session catalog and checks that catalog on invocation. An empty list selects zero tools. Omitting the field exposes the server's discovered tools.

### Out of scope

- Per-server `trust` auto-approval requires Workspace permission policy authorization and diagnostics; it is implemented in a separate PR stacked on the shared extension permission policy foundation (#19169).
- Daemon-only options include `cwd`, `tcp`, `excludeTools`, `oauth`, and `alwaysLoadTools`.

## Verification and acceptance criteria

1. Extension packages with `description` and `discoveryTimeoutMs` on stdio or HTTP/SSE MCP servers compile, inspect, and stage cleanly; invalid values (non-string, NUL bytes, oversized `description`, non-integer / `< 100` / `> 300_000` `discoveryTimeoutMs`) are rejected.
2. In `ManagedMcpRuntime`, `discoveryTimeoutMs` bounds `connect` and catalog listing independently of tool-call `timeoutMs`, while omitting `discoveryTimeoutMs` retains the existing 25s default.
3. Non-blank `description` flows through runtime catalog, model tool descriptions, Session resources (`ManagedDiagnosticMcpServer`), MCP catalog (`PublicMcpServerCatalog`), and WebShell diagnostics rendering; omitting `description` leaves existing outputs unchanged.
