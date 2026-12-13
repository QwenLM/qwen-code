# Controlled Post-Approval Environment Variable Expansion for Project `.mcp.json`

[English](2026-12-14-mcp-project-env-expansion.md) | [简体中文](2026-12-14-mcp-project-env-expansion.zh-CN.md)

Status: implemented (MCP P0-4 stability fix PR 3).

## Problem and baseline behavior

Project-level `.mcp.json` files (following the Claude Code `.mcp.json` format) routinely reference host environment variables such as `"Authorization": "Bearer ${GITHUB_TOKEN}"` or `"url": "${API_URL:-http://localhost:8080}/mcp"`. Previously:

1. `loadProjectMcpServers()` (`packages/cli/src/config/mcpJson.ts`) parsed and normalized `.mcp.json` via `normalizeClaudeMcpServer()` without expanding environment variables, and no downstream connection path expanded them either. Literal `${VAR}` and `${VAR:-default}` strings were sent verbatim as headers, URLs, commands, arguments, working directories, or subprocess env values.
2. `packages/core/src/utils/envVarResolver.ts` only supports `$VAR` and `${VAR}` and is used at settings load time across all `settings.json` sections (including hooks). Naively expanding `.mcp.json` at load time would break the #4615 approval trust boundary.

## Security boundary (#4615)

`loadProjectMcpServers()` and `Config.getMcpServers()` MUST continue to hold the **unexpanded raw template** from `.mcp.json`:

1. **Approval stability**: `hashMcpServerConfig()` hashes the raw template so rotating a token in `process.env` does not invalidate user approvals, whereas editing `.mcp.json` itself immediately invalidates the hash and returns the server to `pending`.
2. **No secret leakage to read-only UI surfaces**: Management dialogs (`MCPManagementDialog`, `McpServerActionsView`, `dialog-data`), ACP/Web Shell inspection (`getDisplayMcpServerConfig`), and `qwen mcp list` output render the raw `${VAR}` template instead of resolved secrets. Caveat: the approval summary (`useMcpApproval.summarize`) discloses header/env **key names only**, not their values — a pre-existing disclosure gap. For URLs and commands the raw `${VAR}` template is shown, but a header/env credential placeholder (e.g. `Authorization: Bearer ${GITHUB_TOKEN}`) is not rendered at approval time, so the user approves the key name without seeing the placeholder. No resolved secret is ever shown on any surface.
3. **Zero host env access before approval / admission**: Unapproved (`pending` / `rejected`), disabled, excluded, not-allowed, untrusted-folder, or safe-mode `.mcp.json` entries never invoke env expansion and never read `process.env`. The standalone list probe and discovery hook points enforce the same admission gates as the runtime.

## Design and scope boundaries

### In scope

1. **Dedicated resolver module** (`packages/core/src/tools/mcp-env-resolver.ts`):
   - `expandMcpEnvString(value, env?)`:
     - Recognizes only `${VAR}` and `${VAR:-default}` in a single non-recursive pass; bare `$VAR` and `%VAR%` stay literal.
     - Variable names must match `/^[A-Za-z_][A-Za-z0-9_]*$/`; malformed placeholders (such as `${:-default}` or `${a + b}`) stay literal.
     - **POSIX `:-` semantics**: `${VAR:-default}` substitutes `default` when `VAR` is unset (`undefined`) OR empty (`""`), and uses `env[VAR]` when it is a non-empty string. `${VAR}` substitutes `env[VAR]` whenever defined (including `""`) and stays literal when unset. (Unlike `packages/harness/core/src/mcp/mcpEnvExpansion.ts`, which only falls back on `undefined`, POSIX `:-` prevents empty exported env vars like `API_URL=""` from breaking URLs/headers.)
     - **Strict internal-secret blocklist** (checked before reading `env` or applying `:-default`): variables matching `isInternalSecretEnvVar(varName)` or `SESSION_ID` / `QWEN_CODE_SESSION_ID` (case-insensitive) are preserved verbatim as literal placeholders, even when `:-default` is supplied.
     - A `:-default` that itself opens another placeholder (e.g. `${A:-${B}}`) is unsupported and preserved verbatim as a whole; the matcher never truncates at the first inner `}` and leaks a stray brace into the value.
     - Only own string properties of `env` are read (`Object.prototype.hasOwnProperty.call`), preventing prototype property leakage (`${toString}`, `${constructor}`).
   - `resolveProjectMcpServerEnvVars(config, env?)`:
     - Returns non-`project` configs unchanged. This is **not** because every other scope is fully resolved at load: `envVarResolver.ts` only recognises `$VAR` / `${VAR}`, so a workspace-scoped server keeps a literal `${VAR:-default}` after load. That is a pre-existing limitation outside this PR's project `.mcp.json` scope (see Out of scope).
     - Expands **allowlisted execution/connection fields only**: `command`, `args`, `env` (values only; keys untouched), `cwd`, `url`, `httpUrl`, `tcp` (WebSocket URL), and `headers` (values only; keys untouched). `tcp` is included for consistency with the other connection URL fields even though `createTransport` does not yet construct a WebSocket transport; when a WS transport ships, expansion already applies.
     - Never expands display/metadata/policy fields (`description`, `extensionName`, `scope`, `includeTools`, `excludeTools`, `trust`, etc.) and never mutates the input config object or its nested arrays/records. OAuth credential/endpoint fields (`oauth.clientId`, `clientSecret`, `tokenUrl`, ...) and `targetAudience`/`targetServiceAccount` are execution config too, but their expansion is **deliberately deferred** to the separate oauth-\* workstream; they are not expanded here and are not classified as metadata.
2. **Post-approval expansion hook points (before pooling fingerprint and transport creation)**:
   - `McpClientManager.getEffectiveMcpServers()` (`packages/core/src/tools/mcp-client-manager.ts`): expands approved, enabled `scope === 'project'` configs (when the folder is not untrusted) before `populateMcpServerCommand()`, `connectionIdOf()` / `fingerprint()`, and `createTransport()`. All gating reads `this.cliConfig` (the same object that supplies `getMcpServers()`), so there are no unreachable dual-config branches. Distinct env values (e.g., `MY_TOKEN=a` vs `MY_TOKEN=b`) therefore produce distinct pool keys and never share pooled connections. Running expansion before `populateMcpServerCommand()` also avoids accidentally expanding literal `${...}` sequences inside a workspace `targetDir` path stamped as default `cwd`. The expanded config flows to every downstream consumer (transport, pool key, OAuth set/clear) so `oauthRecoveryKey` (derived from `httpUrl`/`url`) stays consistent; raw and expanded configs must never be mixed across those consumers.
   - `discoverMcpTools()` / `connectAndDiscover()` (`packages/core/src/tools/mcp-client.ts`): the standalone orchestrator `discoverMcpTools()` expands approved, enabled `scope === 'project'` configs (folder not untrusted) **before** `populateMcpServerCommand()` stamps a default `cwd`, mirroring `getEffectiveMcpServers()` so a literal `${...}` in the workspace `targetDir` is never expanded into the child's `cwd`. `connectAndDiscover()` keeps the `isMcpServerPendingApproval` gate and receives the already-expanded config, passing it to every downstream consumer (connect, discovery, OAuth set/clear).
   - `qwen mcp list` (`packages/cli/src/commands/mcp/list.ts`): computes display strings and approval checks from the raw template, then expands `scope === 'project'` only after `state === 'approved'` **and** the runtime admission gates pass for the live probe. Because approvals are keyed by project root + config hash and never consult trust, an approval granted while trusted survives a later trust revocation (or a fresh untrusted clone at the same path); the probe therefore also skips gated servers in an untrusted workspace, gated servers under safe mode (`QWEN_CODE_SAFE_MODE`), servers matched by `mcp.excluded`, and servers kept off `mcp.allowed` (mirroring `mcp reconnect`), so it never reads `process.env` or connects for a server the runtime itself refuses. Top-tier `--mcp-config` servers are not gated-scope and survive safe mode.

### Out of scope

- Changing `packages/core/src/utils/envVarResolver.ts` (which expands all `settings.json` sections including hooks at load time; changing its syntax globally could alter shell hook commands containing `${VAR:-default}`).
- **Workspace-scoped `${VAR:-default}`**: `envVarResolver.ts` only resolves `$VAR` / `${VAR}` at load, so a workspace `.qwen/settings.json` server keeps a literal `${VAR:-default}` and would still fail `new URL()`. This is a pre-existing limitation (not regressed by this PR) in a different gated scope; extending post-approval expansion to `scope === 'workspace'` is a follow-up, not part of this project `.mcp.json` PR.
- **OAuth / identity field expansion**: `oauth.clientId`/`clientSecret`/`tokenUrl`/`authorizationUrl`/`redirectUri`/`registrationUrl` and `targetAudience`/`targetServiceAccount` are execution config, but their expansion is deliberately deferred to the separate oauth-\* workstream (owned by another PR). They are not expanded here.
- Transport `stderr`, `roots`, `getServerInstructions()`, and `oauth-*` flows (owned by separate PRs).

### Deliberate third-resolver decision

This is the third `${VAR}` resolver in the repo alongside `utils/envVarResolver.ts` (settings load-time, all sections) and `packages/harness/core/src/mcp/mcpEnvExpansion.ts` (harness MCP). A separate core module is deliberate, not accidental:

1. **Core cannot import harness** (package dependency direction), so the harness implementation is not reusable here.
2. **`envVarResolver.ts` must stay unchanged**: it runs at `settings.json` load time across every section including shell hook commands; adding `${VAR:-default}` there would silently rewrite hook commands that contain that literal syntax.
3. **Different semantics are required**: this resolver uses POSIX `:-` (fallback on unset OR empty) plus a strict internal-secret/session-ID blocklist evaluated before any env read, neither of which the other two resolvers provide.

Consolidating the three resolvers is a separate cross-package refactor outside this PR's scope.

## Verification and acceptance criteria

1. Unit tests pin `${VAR}` and `${VAR:-default}` (set, empty, unset, defaults containing `:` / `:-` / empty, replacement-metacharacter values like `$&`/`$$`, single-pass non-recursion, bare `$VAR`/`%VAR%`, invalid names, prototype keys), the brace-balanced scanner (a nested `${...}` anywhere in a default — including with trailing content — and a default containing literal braces both stay whole / resolve cleanly), internal-secret/session-ID blocking (including with `:-default`), field allowlisting (`description` untouched), non-mutation, and non-`project` passthrough.
2. Real local Streamable HTTP (`httpUrl`) and stdio MCP transport tests verify expanded `headers`, `httpUrl`, `command`, `args`, `cwd`, and `env` actually reach the server process/endpoint, for both the manager and the standalone `discoverMcpTools` path (including that a literal `${...}` `targetDir` stamped as default `cwd` is not expanded). The SSE arm (`url`) is expanded by the same resolver and read by `createTransport`'s SSE branch, but is not separately transport-tested in this PR.
3. Approval stability tests verify `getMcpApprovalState()` remains `'approved'` across env var value changes and flips back to `'pending'` when `.mcp.json` changes.
4. Security negative tests verify unapproved `.mcp.json` entries never read `process.env`, `qwen mcp list` prints placeholders rather than resolved secrets and skips untrusted/safe-mode/excluded/not-allowed project servers without expanding or connecting, nested-placeholder defaults are preserved verbatim, and `connectionIdOf()` diverges when an expanded env var changes.
