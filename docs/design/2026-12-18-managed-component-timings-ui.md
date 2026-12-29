# Managed Component Timings & Turn Trace UI (S3)

[English](2026-12-18-managed-component-timings-ui.md) | [简体中文](2026-12-18-managed-component-timings-ui.zh-CN.md)

- **Status**: Implemented (S3 slice; parent integration completed in the same PR)
- **Date**: 2026-12-18
- **Package**: `packages/web-shell`

## Problem Statement

Managed Agent dogfooding sessions expose model and tool metrics in the Usage &
Time panel, but cross-component latency across `harness`, `runtime_worker`,
`session_store`, `client_files`, and `event_dispatch` — along with per-turn
`traceId` correlation links — is not visible in the Web Shell UI. Adding this
visibility must stay zero-cost when the backend capability is disabled, never
pollute the shared daemon/Managed usage panels, and preserve strict session
isolation and link security.

## Goals & Scope Boundaries

### Goals

1. Provide a self-contained, collapsed-by-default `ManagedComponentTimingsSection`
   that queries `POST /api/agent/web-shell/v1/session-component-timings/query`
   only when `enabled === true` (`capabilities.componentTimings`) and the user
   expands the section.
2. Render the 5 cross-component call groups (`harness`, `runtime_worker`,
   `session_store`, `client_files`, `event_dispatch`) with call count, total
   duration, mean duration, max single-call duration, error count, and phase
   breakdowns in milliseconds, plus recent slow calls and recent turn traces.
3. Provide a standalone `ManagedTurnTraceList` component rendered inside
   `ManagedComponentTimingsSection`, with one-click `traceId` copy (including
   non-secure-context fallback) and strict external `traceUrl` allowlist
   validation.
4. Keep the module self-contained across all 5 Web Shell languages (`en`,
   `zh-CN`, `zh-TW`, `ru`, `ar`), dark/light themes, RTL layouts, and scaled
   typography tokens without modifying any shared files in this slice.

### Non-Goals / Slice Boundaries

- S3 does **not** edit `ManagedUsageTab.tsx`, `ManagedDiagnosticsPanel.tsx`,
  `TokenUsagePanel.tsx`, `java-managed-agent-client.ts`,
  `java-managed-agent-provider.ts`, `managed-agent-provider.ts`,
  `token-usage-messages.ts`, `i18n-zh-tw.ts`, `App.tsx`, or any Java files.
  Parent integration wires these components in a few lines.
- No `daemon/**` imports are permitted so Managed entrypoints and
  `build-artifact.test.ts` boundaries remain intact.

## Shared S2 ↔ S3 Contract

Route: `POST /api/agent/web-shell/v1/session-component-timings/query`
Request body: `{ "sessionId": string }`

Response (`schemaVersion: 1`):

- `schemaVersion`: must be `1`
- `sessionId`: must equal the requested `sessionId`
- `availability`: `'available' | 'not_recorded' | 'disabled'`
- `scope`: `'process_memory'`
- `capturedSince`: `number | null`
- `updatedAt`: `number | null`
- `truncated`: `boolean`
- `groups`: `ManagedComponentTimingGroup[]` (`harness`, `runtime_worker`,
  `session_store`, `client_files`, `event_dispatch`)
- `slowCalls`: `ManagedComponentSlowCall[]`
- `recentTurns`: `ManagedComponentTurnTrace[]`

## Proposed Architecture & Design Decisions

### Module Layout (Zero Shared File Overlap)

| File                                                                  | Responsibility                                                                                                                                              |
| --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `client/components/managed/managed-component-timings-types.ts`        | S2 ↔ S3 TypeScript contract and `ManagedComponentTimingsReader` abstraction                                                                                |
| `client/components/managed/managed-component-timings-client.ts`       | `validateManagedComponentTimingsSnapshot`, `sanitizeSafeTraceUrl`, and identity error class (HTTP transport is handled by `JavaManagedAgentClient`)         |
| `client/components/managed/managed-component-timings-messages.ts`     | Self-contained 5-locale (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`) dictionary and memoized `useManagedComponentTimingsText` hook                                  |
| `client/components/managed/ManagedComponentTimingsSection.module.css` | Scoped CSS Module using semantic color tokens, `--web-shell-text-*` scaled typography tokens, RTL logical properties, and `overflow-x: auto` table wrappers |
| `client/components/managed/ManagedTurnTraceList.tsx`                  | Reusable turn status, duration, `traceId` copy, and validated external `traceUrl` list                                                                      |
| `client/components/managed/ManagedComponentTimingsSection.tsx`        | Capability-gated, collapsed-by-default, lazy-loaded timing section wrapping `UsageSection`                                                                  |

### Key Invariants

1. **Zero-cost disabled & collapsed states**:
   - `ManagedComponentTimingsSection` short-circuits to `null` before mounting
     any inner hooks when `enabled !== true`.
   - The inner section uses `UsageSection` with `defaultOpen={false}` and
     `lazy`, so collapsed rendering never mounts the fetching body and ignores
     persisted open-board state in `localStorage`.
2. **Fail-closed identity & contract guard**:
   - Both the HTTP client and the component validate `schemaVersion === 1`,
     `sessionId === expectedSessionId`, `scope === 'process_memory'`, and valid
     `availability` / array shapes.
   - Mismatches throw `ManagedComponentTimingsIdentityError` and degrade the
     view to an unavailable state without rendering foreign-session data or a
     raw mismatch alert.
   - Session switches, collapses, `active={false}`, and unmounts abort
     in-flight requests via `AbortController` and drop stale responses.
3. **Honest coverage & numeric hygiene**:
   - The expanded view displays an explicit notice that cross-component timings
     overlap with model/tool durations and cannot be summed directly, and that
     data comes solely from the server's `process_memory` window.
   - When `truncated === true`, a dedicated warning status notice is shown.
   - Non-finite or negative numbers (`NaN`, `Infinity`, `-1`) and zero-count
     averages are sanitized so the UI never displays `NaN`, `Infinity`, or
     negative durations. Prototype-polluting keys (`__proto__`, `constructor`,
     `prototype`) in `phasesMs` are stripped.
4. **Link & clipboard safety**:
   - `sanitizeSafeTraceUrl` enforces an absolute `http:` / `https:` allowlist,
     rejects ASCII control characters, embedded credentials (`user:pass@`),
     relative URLs, protocol-relative URLs, and non-HTTP schemes (`javascript:`,
     `data:`, `vbscript:`, `file:`), and is enforced in both client parsing and
     `ManagedTurnTraceList` rendering.
   - External links always carry `target="_blank"` and
     `rel="noopener noreferrer"`.
   - `traceId` copy delegates to `writeClipboardText` (supporting non-secure
     HTTP contexts via `execCommand('copy')` fallback), catches all rejections,
     and uses a monotonic invocation token so stale clipboard settlements
     cannot overwrite newer copy states.

## Risks & Constraints

- **Process-memory scope**: Observations reset across server restarts and
  reflect only the serving process; UI copy calls this out explicitly.
- **Font-size ratchet**: `raw-px-font-size-ratchet.test.ts` forbids unscaled
  raw `px` `font-size` declarations. All font sizes in
  `ManagedComponentTimingsSection.module.css` use `--web-shell-text-*` scale
  tokens.
- **Polling load**: Polling runs only while `enabled && open && active` and
  `document.visibilityState === 'visible'` at the Managed 5-second cadence,
  and pauses automatically on error until the user retries.

## Validation Plan & Acceptance Criteria

- Unit tests:
  - `managed-component-timings-client.test.ts`: `schemaVersion` / `sessionId`
    fail-closed checks, abnormal number and prototype-key sanitization,
    `sanitizeSafeTraceUrl` allowlist, 5-language completeness.
  - `ManagedTurnTraceList.test.tsx`: duration formatting, copy success/failure
    and race protection, malicious `traceUrl` rejection, empty/localized/RTL
    rendering.
  - `ManagedComponentTimingsSection.test.tsx`: disabled zero-DOM/zero-request,
    collapsed zero-request, lazy expand, 5-group/slow-call/turn rendering,
    `process_memory` & `truncated` notices, session-switch abort & anti-bleed,
    fail-closed identity mismatch, polling lifecycle, retryable error recovery.
- Package checks: `build-artifact.test.ts`, `raw-px-font-size-ratchet.test.ts`,
  ESLint/Oxlint, Prettier format check, and `packages/web-shell` TypeScript
  typecheck all pass.

## Parent Integration Wiring

- **`ManagedUsageTab.tsx`**: Pass `componentTimingsEnabled` (from
  `capabilities.componentTimings === true`) and a reader wrapping
  `diagnostics.getComponentTimings`, rendering
  `<ManagedComponentTimingsSection enabled={...} sessionId={sessionId} clientId={clientId} reader={...} active={active} />`
  via `TokenUsagePanel`'s `footer` slot.
- **`ManagedComponentTimingsSection.tsx`**: Renders
  `<ManagedTurnTraceList turns={snapshot.recentTurns} copyText={copyText} />`
  inside both `available` and post-restart `not_recorded` states so persisted
  turn traces remain accessible after in-memory timings reset.
  `ManagedDiagnosticsPanel.tsx` keeps its own turn list and does not mount
  `ManagedTurnTraceList`.
