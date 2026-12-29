# Fast-model health alerts

[English](fast-model-health-alerts.md) | [简体中文](fast-model-health-alerts.zh-CN.md)

## Problem

Web Shell users can select a fast model that fails without a durable, actionable
signal. A failed session-title suggestion returns HTTP 200 with
`reason: "model_error"` and the UI shows a generic "failed to generate title"
message; the underlying model error is only written to the debug log. When the
configured fast model is not resolvable (unknown id, unsupported role, or
missing credential), most consumers silently degrade and the sidebar shows
nothing.

The sidebar already surfaces daemon resource warnings (load, memory, disk) at
the top-left. Fast-model configuration problems are workspace-scoped, not
daemon-host resource samples, so they need a separate workspace-scoped alert.

## Current state

- `packages/core/src/services/sessionTitle.ts` collapses every thrown model
  error into `model_error`; `packages/cli/src/acp-integration/session-title-suggestion.ts`
  preserves that reason and maps a child timeout to `model_error`.
- `packages/web-shell/client/components/sidebar/sessionTitleSuggestion.ts`
  differentiates only `empty_history` and `transcript_too_large`; all other
  reasons fall back to `sidebar.renameAiSuggestFailed`.
- `packages/cli/src/serve/routes/workspace-settings.ts` serves the fast-model
  selector value but no validity diagnostic.
- `packages/web-shell/client/components/sidebar/SidebarHealthStrips.tsx` renders
  host resource strips from `/daemon/status`; there is no workspace model alert.

## Goals

1. Surface actionable, non-secret failure categories for Web Shell AI title
   generation (rate limit, auth, network, timeout, invalid response, no model).
2. Compute a static, credential-free fast-model diagnostic on the workspace
   settings response without probing the network.
3. Show a compact warning strip at the top-left of the sidebar only while the
   active workspace's configured fast model is invalid; clicking it opens the
   fast-model picker. Keep zero added UI footprint when the config is healthy
   or unset.

## Non-goals

- No background endpoint health probing.
- No permanent alert for transient endpoint failures or for an unset fast model.
- No automatic fallback to the main model on runtime failure for user-triggered
  title generation.
- No changes to daemon-wide resource monitoring or `/daemon/status` issues.

## Proposed solution

### S1: Actionable title-suggestion failure reasons

Extend the title-suggestion failure reason union with:

- `rate_limited` (HTTP 429, provider quota, capacity overload)
- `auth_error` (HTTP 401/403 or auth classification)
- `network_error` (transport/network failures)
- `timeout` (request timeout, including the child's generation timeout)
- `invalid_response` (schema-invalid or empty JSON response)

`tryGenerateSessionTitleFromHistory` classifies thrown errors with
`classifyRetryError`, walking `Error.cause` when the SDK wraps the underlying
error. Existing reasons stay unchanged. The bridge allowlist, SDK type, Web
Shell failure copy, and `/rename --auto` copy gain matching cases. The Web Shell
maps each reason to a localized, actionable message (including `no_model`).
The daemon title route logs a sanitized warning (`sessionId`, `reason`) for
failure reasons and an info record for expected no-title results such as an
empty history.

### S2: Static fast-model diagnostic

Add `packages/cli/src/serve/fast-model-diagnostic.ts` and publish an optional
`fastModelDiagnostic` field on the workspace settings status payload:

```ts
interface DaemonFastModelDiagnostic {
  state: 'ok' | 'unset' | 'invalid';
  model?: string; // matched model id display; omitted for unrecognized selectors
  issue?:
    | 'malformed_selector'
    | 'no_active_auth'
    | 'model_not_found'
    | 'unsupported_role'
    | 'missing_credential';
}
```

The diagnostic mirrors `Config.getFastModel` resolution using `ModelsConfig`
and the workspace settings snapshot:

- empty/absent setting → `unset`
- selector parse failure → `malformed_selector`
- a bare selector has no active auth type → `no_active_auth`
- no configured model id matches → `model_not_found`
- only voice/image/vision-only matches → `unsupported_role`
- a pinned endpoint (`\0<baseUrl>`) matching a usable row selects that declared
  row; an unmatched pin is dropped and resolves through the default first-match
  path (plain id first), matching `Config.getFastModel`, so it is not reported
  as invalid
- matched row declares an `envKey` absent from the runtime environment snapshot
  (when a non-empty snapshot is available) and does not share the main model's
  auth type with a resolved parent credential → `missing_credential`; default
  side-query routing inherits the main model's resolved credential for a
  same-auth-type target regardless of `envKey`, while cross-auth-type targets
  need their own key
- otherwise → `ok`

No network call is made; unexpected evaluation errors omit the diagnostic
rather than failing the settings request.

### S3: Sidebar warning strip

`SidebarHealthStrips` accepts `fastModelDiagnostic` and
`onOpenFastModelSettings`. When the diagnostic state is `invalid`, it renders a
compact warning strip (`data-web-shell-fast-model-strip`) using the existing
warning-strip styling and a model-specific icon. Tooltip/aria text includes the
localized issue detail and, when the selector matched a configured model, its
sanitized display value. Clicking invokes
`onOpenFastModelSettings`, wired in `App.tsx` to open the fast-model picker.
Healthy/unset states render nothing and add no width. The rail strip count
supports the additional strip.

## Constraints

- The selector published in diagnostics must pass through
  `publicAuxModelSelectorValue`, strip the `\0endpoint` suffix, and reject
  URL-shaped or credential-bearing display values (embedded `://`,
  query/fragment, userinfo, whitespace/control characters, leading path
  separators, or overlong strings). Only selectors that matched a configured
  model id are displayed: an unrecognized selector, bare or auth-qualified, may
  be a pasted credential, so it is omitted while the issue code remains. Matched
  ids still pass the shape checks above. No credentials or URL userinfo can leak
  through the diagnostic payload or sidebar accessibility text.
- Diagnostic computation must not turn a settings GET into a 500.
- Warning copy lives in a small language copy module like the existing
  resource/disk strip copy, so no huge i18n catalog coupling is introduced for
  the strip; title failure copy uses the existing per-language i18n catalogs.

## Validation plan

- Unit tests for title failure classification in core, CLI outcome mapping,
  bridge allowlist normalization, and Web Shell failure copy.
- Unit tests for `diagnoseFastModelSetting` covering each state and secret
  sanitization.
- Settings route tests asserting `fastModelDiagnostic` on GET and credential
  scrubbing.
- Component tests for `SidebarHealthStrips` showing/hiding the strip and
  invoking the open-settings callback.
- `npm run build --workspace=@qwen-code/sdk`,
  `npm run build --workspace=@qwen-code/acp-bridge`, targeted vitest runs, and
  `npm run build && npm run typecheck` (as required by repo guidelines).

## Acceptance criteria

- A 429/rate-limit, auth, network, timeout, invalid-response, or missing-model
  failure produces a specific localized title-generation message instead of the
  generic failure string.
- An invalid configured fast model appears as a sidebar warning strip with the
  issue and, when the selector matched a configured model, its sanitized id;
  clicking opens the fast-model picker.
- An unset or healthy fast model produces no strip; the settings GET remains
  200 even when diagnostics cannot be evaluated.
- No raw provider error, API key, or credential-bearing URL appears in the
  diagnostic payload or UI copy.

## Open questions

- Runtime failure tracking with hysteresis (repeated side-query failures) is
  deferred to a follow-up; this change only covers static config diagnostics
  and action-local failure reasons.
- Immediate propagation of a saved fast-model change to active sessions is
  deferred; the alert clears when the settings snapshot refreshes.
