# Session default model and effort policies

[English](session-model-policy.md) | [简体中文](session-model-policy.zh-CN.md)

## Problem and scope

Without explicit configuration, new Web Shell threads start on the agent's single shared default model and each model's shared reasoning preference, while local same-workspace delegated sub-sessions inherit the caller's model route and reasoning effort (which can reject creation with `-32602 startup_config_rejected` when a pinned sub-session model does not support the caller's effort tier). Users also need user-scoped defaults across workspaces, sticky/inherit strategies for new threads, and WYSIWYG preview on the Welcome screen. Do not change ordinary in-session switches, existing sessions, scheduled jobs, standalone conversations, or Managed backends without these settings capabilities.

## Design

### Policy keys and two-scope inheritance

- The settings schema and daemon workspace settings routes expose four keys in Web Shell's desktop and mobile Model settings card (`User` and `Workspace` scopes; `workspace` overrides `user`, and untrusted workspaces ignore workspace-layer policy entries while honoring user-layer defaults for both new sessions and delegated sub-sessions):
  - `serve.newSessionModel`: `default` (agent default), `last-used`, `inherit`, or a pinned opaque channel digest.
  - `serve.subSessionModel`: `default` (existing behavior, including local same-workspace caller inheritance), `inherit`, or a pinned opaque channel digest.
  - `serve.newSessionEffort`: `default` (model default / `model.preferences`), `last-used`, `inherit`, semantic tiers (`lowest`, `balanced`, `highest`), or explicit selections (`none`, `low`, `medium`, `high`, `xhigh`, `max`).
  - `serve.subSessionEffort`: `default` (preserve existing local caller effort inheritance with target-model capability clamping), `model-default` (explicitly defer to the target model's default instead of inheriting caller effort), `inherit`, semantic tiers (`lowest`, `balanced`, `highest`), or explicit selections (`none`, `low`, `medium`, `high`, `xhigh`, `max`).
- Qualified `/workspaces/:workspace/settings` routes continue to accept only `workspace` writes, while the primary `/workspace/settings` route accepts both `user` and `workspace` writes. Older daemons advertising `writableScopes: ['workspace']` automatically hide these rows in the User tab.

### Channel identity, effort clamping, and safety boundaries

- Fixed channel selections continue to bind to opaque SHA-256 channel identities rather than raw endpoint URLs or credentials. Stale pins remain visible and resettable; never silently substitute another provider. Unreadable settings layers preserve existing behavior rather than blocking session creation.
- Effort policies resolve against the target model's reasoning capabilities via a single shared resolver (`resolveEffortForModel` / `clampEffortForModel`):
  - `lowest`: `none` when disableable, otherwise the lowest supported tier (`efforts[0]`).
  - `balanced`: `medium` when supported, otherwise `efforts[Math.floor((efforts.length - 1) / 2)]`; `default` for toggle-only models.
  - `highest`: the highest supported tier; `default` for toggle-only models.
  - Explicit `none`: `none` when disableable, otherwise the lowest supported tier for mandatory-thinking tiered models.
  - Explicit tiers (`low`..`max`): clamped to the target model's supported tiers via `clampReasoningEffort` (`default` for toggle-only models; omitted when the model does not support reasoning).
- Sub-session launches (both `create_sub_session` and Web Shell person sends) clamp inherited or configured reasoning effort against the target model's capabilities so cross-model policies never fail with an incompatible effort tier. An explicit `create_sub_session` `reasoningEffort` argument overrides `serve.subSessionEffort` and is not clamped: an unsupported tier is refused.
- Policy application always uses strict ACP `startupConfig` with `persistDefault: false`, so shared defaults (`model.name` and `model.preferences`) are never overwritten.

### Welcome WYSIWYG preview, client-side sticky/inherit, and provenance

- `GET /workspace/providers` and `GET /workspaces/:workspace/providers` expose an optional `newSessionPolicy` preview (`ServeWorkspaceNewSessionPolicyPreview` / `DaemonWorkspaceNewSessionPolicyPreview`, omitted when both model and effort modes are `default`) computed via the same shared effort resolver as launch execution. Agent-default `current` and `providers[].models[].isCurrent` semantics remain untouched so Settings continues to reflect the agent default.
- On the Welcome draft (before a session exists):
  - Pinned model policies display the resolved policy model and its resolved policy `reasoningEffort` immediately. Adjusting only reasoning effort on Welcome keeps the displayed policy model instead of falling back to the agent default.
  - Explicit user selection on Welcome always wins (including explicitly picking back the agent default model, which submits via non-persisting `startupConfig` so the backend does not override it).
  - `last-used` persists per-`(daemonBaseUrl, workspaceCwd)` opaque SHA-256 route digests, public model IDs, and effort selections in `localStorage` (never storing raw base URLs, credentials, or paths) on confirmed model/effort switches and explicit Welcome creations. `inherit` captures the active session's model route and reasoning effort when starting a new chat from an active session. Client-resolved `last-used`/`inherit` selections submit through non-persisting `startupConfig` when supported; an unavailable pinned policy likewise submits the shown fallback model explicitly so a stale pin cannot fail creation silently.
  - When a non-default policy shapes the Welcome draft (and before the user overrides it), a concise provenance line is appended to the model button's tooltip without adding buttons, changing toolbar width, or modifying the button's accessible name (`aria-label`).

## Validation

- Unit and integration tests cover two-scope settings persistence and visibility, effort policy matrices and cross-model sub-session clamping, `workspace-providers-status` preview parity with launch execution, Welcome WYSIWYG rendering and effort-only submission, `last-used`/`inherit` storage privacy and clamping, tooltip provenance without `aria-label` mutation, and managed-host zero-daemon boundaries.
- Catalog presence cannot guarantee provider connectivity; health-aware pool routing and named presets are deferred to follow-up slices (S4/S5).
