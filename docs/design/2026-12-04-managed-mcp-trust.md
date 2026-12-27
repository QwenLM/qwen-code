# Managed Agent Extension MCP `trust`

[English](2026-12-04-managed-mcp-trust.md) | [简体中文](2026-12-04-managed-mcp-trust.zh-CN.md)

Status: implemented on top of PR 2 (#19169) for Issue #19164 (`trust` half; `description` and `discoveryTimeoutMs` are handled in a separate PR).

## Problem and baseline behavior

Extension packages such as `browse-use` declare `"trust": true` on bundled stdio MCP servers. Locally, the Qwen Code daemon accepts `trust` on MCP server configs and gates auto-approval on explicit folder trust. In Managed Agent:

1. `parseManagedMcpRecipe` rejects `trust` with `Invalid Managed MCP recipe.`, blocking package preparation and application.
2. Hosted Sessions have no local folder-trust signal, so an extension manifest must never be allowed to grant auto-approval on its own.
3. Operators need explicit control-plane authorization over which publishers and MCP servers may receive `trust`, while keeping deny rules and explicit confirmation requirements supreme and surfacing clear refusal diagnostics naming both the MCP server and the `trust` option.

## Design and scope boundaries

This PR builds directly on the publisher provenance (`ma_extension_package.publisher_actor_id`, `permission_declarations_json`) and `ManagedExtensionPermissionPolicy` SPI established in PR 2 (#19169):

### In scope

- Accept optional boolean `trust` in `ManagedMcpRecipe` (`packages/core/src/extension/managed-mcp-recipe.ts`), rejecting non-boolean values.
- Record MCP server names declaring `trust: true` in `ma_extension_package.permission_declarations_json` (`{"schemaVersion": 1, "skills": {...}, "mcpTrust": ["browser"]}`), with fallback to verified bundle `contributionsRef` for pre-compiled direct publishes.
- Extend `ManagedExtensionPermissionPolicy` with `evaluateMcpTrust(Context, Pin, Publisher, String serverName)` (default fail-closed `policy_disabled`) and extend `DefaultManagedExtensionPermissionPolicy` with 4 deployment properties under `qwen.managed-agent.extensions.*`:
  - `mcp-trust-enabled` (default `false`)
  - `mcp-trust-allowed-actors` (default empty; exact actor IDs or `*`, always re-verifying current Workspace `OPERATOR` access)
  - `mcp-trust-allowed-sources` (default empty; exact `ManagedExtensionSource.id()` or `*`, authoritative for source-bound packages)
  - `mcp-trust-allowed-servers` (default empty; exact server name `browser`, qualified `extensionId:browser`, or `*`)
- Extend the writer-authenticated `/skill-grants:query` request with an optional `includeMcpTrust` capability flag (sent as `true` by updated Harnesses; default `false` so pre-PR Harnesses with exact-key parsers never receive `mcpServers`) and extend the response with an optional `mcpServers` authorization list (omitted when empty or when `includeMcpTrust` is not `true`) so Hosted Harness refreshes Skill grants and MCP trust in one round-trip per Turn/takeover (skipping the query when no extension declares Skill `allowedTools`, activations, or MCP `trust: true`).
- Enforce MCP `trust` in `HostedWorkspaceToolTurn.permissionDecision` strictly below tool availability, `disallowedTools`, Plan Mode, `PreToolUse` hooks, Session `permissionRules.deny`/`ask`/`allow`, and active Skill grants. An extension declaration alone never grants auto-approval.
- Surface refused trust diagnostics (`trustGranted`, `refusedOptions: [{ option: "trust", reason }]`) in package preview/inspection and Session resources (`GET /v1/agents/sessions/{sessionId}/resources` + WebShell twin, with `trustDeclared`, `trustGranted`, `refusedOptions`).
- Negotiate the `mcp-trust/1` Hosted Harness capability (`HarnessFeature.MCP_TRUST`, requiring `SESSION_EXTENSIONS`), rejecting Session creation or extension apply with `409 unsupported_feature` when `mcp-trust-enabled` is true for packages declaring `trust: true` on an older Harness.

### Out of scope

- MCP `description` and `discoveryTimeoutMs` (handled in a separate PR based directly on `main`).
- Public policy CRUD REST APIs or WebShell policy-editing UI (embedding products can supply a custom `ManagedExtensionPermissionPolicy` Spring Bean).

## Refusal reason vocabulary

| Reason                   | Meaning                                                                                                                               |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| `policy_disabled`        | Deployment switch `mcp-trust-enabled` is false or custom policy disables MCP trust.                                                   |
| `publisher_unauthorized` | Publisher actor or external `ManagedExtensionSource` provider is not authorized, or actor lost Workspace `OPERATOR` / `OWNER` access. |
| `server_not_permitted`   | MCP server name is not permitted by `mcp-trust-allowed-servers` / custom policy.                                                      |

## Verification and acceptance criteria

1. Package preparation accepts `trust: true` and `trust: false` and rejects non-boolean values.
2. Without policy authorization, an extension MCP server declaring `trust: true` still requires human approval, and preview/inspection/Session resources identify the MCP server and refused `trust` option with its reason code.
3. With policy authorization, matching extension MCP tool calls auto-approve while Session `permissionRules.deny`, Session `permissionRules.ask`, `PreToolUse` deny/ask, and `disallowedTools` keep precedence.
4. Policy revocation or package revision changes immediately revoke MCP trust on the next Turn/reconnect.
