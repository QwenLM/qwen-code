# Lazy On-Demand Spawn for Bundled Generated UI MCP Server

[English](2026-12-18-daemon-generated-ui-lazy-spawn.md) | [简体中文](2026-12-18-daemon-generated-ui-lazy-spawn.zh-CN.md)

Status: Implemented and locally verified (base `812d5fc9092e`, slice head `b8f4b8293f6f`, integrated A/B `05ab03514824`).

## Problem Statement

On a live `v0.30.6` daemon hosting 7 active ACP child processes, each ACP child eagerly spawned a persistent `node .../generated-ui/main.js` MCP subprocess (~82–88 MiB RSS each, totaling ~600 MiB or 12% of the entire child process tree) even when sessions never invoked `generated_ui_show`.

This happened because `bundledGeneratedUi` was registered as a standard stdio MCP server with `alwaysLoadTools: true`, forcing every session bootstrap to spawn a Node.js child and run `initialize` + `tools/list` solely to expose one fixed bundled tool schema and one static UI resource URI.

## Goals and Non-Goals

### Goals

- Expose the exact `mcp__generated-ui__generated_ui_show` tool declaration and `ui://qwen-code-generated-ui/view-v1.html` resource metadata during tool discovery with **0 subprocesses spawned** and 0 transport pool slots consumed.
- Lazily spawn (or attach via `McpTransportPool`) `generated-ui/main.js` on the first actual `generated_ui_show` invocation or `readResource('generated-ui', ...)` call, with single-flight coalescing across concurrent callers.
- Reclaim idle `generated-ui` processes automatically via `mcpToolIdleTimeoutMs` (default 5 minutes) while keeping the static tool declaration available and transparently respawning on the next call.
- Guard against schema/metadata drift between the static declaration and `integrations/generated-ui/dist/bundled-main.js` with an automated parity test.

### Non-Goals

- Sharing a single `generated-ui` subprocess across separate ACP processes (preserves per-ACP isolation and blast-radius boundaries).
- Altering behavior when `experimental.generatedUi` is `false`, in untrusted folders, when pending approval, or when a user configures a manual `generated-ui` MCP server.

## Proposed Design

### 1. Static Bundled Tool & Resource Metadata (`packages/core/src/config/generated-ui.ts`, `mcp-tool.ts`)

- Declare the exact bundled `generated_ui_show` tool schema, annotations, `_meta` (including `BUNDLED_GENERATED_UI_URI`), and resource entry matching `integrations/generated-ui`.
- Add `createBundledGeneratedUiTool` so tool invocations delegate through the manager's lazy connection loader before calling the underlying MCP client.

### 2. Single-Flight Lazy Lifecycle & Idle Reclaim (`packages/core/src/tools/mcp-client-manager.ts`, `mcp-client.ts`, `config.ts`)

- During discovery (bulk and incremental), register the bundled `generated-ui` tool and resource statically, report status `CONNECTED`, and keep `getMcpClientAccounting().subprocessCount === 0`.
- On first `generated_ui_show` call or `readResource('generated-ui', ...)`, run `ensureBundledGeneratedUiClient()` (single-flight across concurrent calls, protected by `bundledEpoch` against concurrent `stop()` / disable races and supporting `AbortSignal`).
- Track `inFlightCount` and schedule an `.unref()` idle timer using `mcpToolIdleTimeoutMs`; when idle, disconnect standalone clients (with `suppressStatusUpdate` so the tool stays available) or `release()` pooled transports to trigger native pool drain.
- Update `Config.getFailedMcpServerNames` to query `McpClientManager` consistently.

## Design Decisions, Constraints, and Risks

- **Drift prevention**: `mcp-client-manager.bundled-generated-ui.test.ts` boots the real `integrations/generated-ui/dist/bundled-main.js` and asserts field-for-field equality against the static constants in `packages/core/src/config/generated-ui.ts`. Any future schema/description/CSP edit in `integrations/generated-ui` must update the static constants in lockstep.
- **No periodic health check on lazy clients**: Lazily spawned bundled `generated-ui` clients do not attach a periodic health-check timer; if the local child exits unexpectedly between calls, the next invocation detects the non-`CONNECTED` client status and transparently respawns a fresh process.
- **Workspace restart isolation (`restorePooledConnection`)**: Pooled workspace MCP restarts exclude the lazy bundled `generated-ui` server from `restorePooledConnection` so idle sessions do not eagerly invoke `pool.acquire` on restart.
- **Manual server isolation**: User-configured manual `generated-ui` servers continue to use the normal MCP lifecycle without static interception.
- **Single idle knob (`mcpToolIdleTimeoutMs`)**: the per-call inactivity abort timeout is reused as the bundled `generated-ui` child's idle-reclaim/residency timeout; there is no separate reclaim knob. Lowering it (e.g. to 15s) aborts stalled calls sooner AND kills the idle child sooner, reintroducing cold-spawn latency; `0` disables both per-call abort and idle reclaim, keeping the child resident. The defaults match (300s), so the coupling is benign at the default.
- **File size ratchet**: `mcp-client-manager.ts` grew by 632 net lines (638 added / 6 removed; non-blocking Advisory, Exit 0).

## Validation Plan and Acceptance Criteria

- Unit tests: `packages/core` bundled generated-UI suites (`mcp-client-manager.bundled-generated-ui.test.ts` 14/14, `mcp-client-manager.bundled-generated-ui.guards.test.ts` 4/4, `mcp-client-manager.bundled-generated-ui.lifecycle.test.ts` 4/4 — 22/22 passed: real `bundled-main.js` drift guard, end-to-end lazy spawn/reclaim, failed-spawn status retention, pooled idle status restore, disable-during-connect status, in-place config rediscovery, and `disconnectServer` + disable/removal static cleanup across pooled/incremental/full/single-server discovery) + `packages/core` `config.test.ts` (1159/1159 passed) + `packages/cli` `generated-ui-settings.test.ts` (17/17 passed).
- Packaged Daemon A/B (integrated `05ab03514824` vs base `812d5fc9092e`, real `dist/cli.js serve` loading an ACP session): `generated-ui/main.js` child processes drop from **1 (83.8 MiB RSS)** to **0 (0 MiB RSS)** per ACP child (~587 MiB saved across 7 live ACP children).

## Follow-up Work

- Optionally extract the bundled `generated-ui` lazy lifecycle helpers from `mcp-client-manager.ts` into a dedicated `packages/core/src/tools/mcp-bundled-generated-ui.ts` module to clear the non-blocking ratchet Advisory.
- Coverage residuals disclosed by the independent verify mutation matrix: the single-branch mutants `m13` (disconnect suppress ignored) and `m24` (release republish removed) are redundant defenses on exercised standalone paths — only their combination `m26` is load-bearing and it is pinned by the verify harness; `m04`/`m21`/`m23` are likewise redundant single branches whose combinations the committed suite kills. No committed test is added for redundant single branches.
