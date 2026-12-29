# Remote connection failure diagnostics (source and target)

[English](2026-12-18-remote-connection-diagnostics.md) | [简体中文](2026-12-18-remote-connection-diagnostics.zh-CN.md)

## Status and decision

Implemented design, 2026-12-18. Cross-origin remote connection failures are
classified on the source Web Shell, actionable guidance and actions are shown
on both the source gate and the target remote-connection settings card, and the
target records rejected page origins for one-click allow. Slices S1–S6 landed
together.

## Problem statement

A Web Shell page served from one origin connecting to another daemon's remote
entrance can fail in three ways the browser deliberately does not distinguish
from script: the network is unreachable, the target TLS certificate is not
trusted, or the target's CORS wall rejects the page origin. Before this change:

- The connection gate collapsed every such failure into one copy ("The browser
  cannot distinguish a network, certificate, or cross-origin failure") and
  retried the authenticated probe every 2 seconds forever.
- The target's CORS wall returned `403 {"error":"Request denied by CORS policy"}`
  without `Access-Control-Allow-Origin`. The authenticated probe carries
  `Authorization`, so it is preflighted, and a rejected preflight is always an
  opaque `TypeError` in the browser; the existing readable-403 copy was
  unreachable.
- The target settings card only stored a manual origins textarea and an
  `encrypted` boolean: it did not know which page origins had been rejected and
  gave no TLS trust guidance for private CAs (for example mkcert certificates).

A real incident on 2026-12-17 showed all layers at once: the page
`https://215.192.77.27:4170` connecting to daemon
`https://30.220.88.158:14170` missing that origin from its allowlist, plus an
older target build whose preflight/CORS headers did not match the current
source.

## Goals and non-goals

Goals:

- Classify cross-origin failures into `origin-denied`, `cross-origin-blocked`,
  `network-or-cert`, and `allowed-probe-failed`, without depending on the target
  daemon version.
- Give each class a specific, actionable message plus "copy page origin" and
  "open target address in a new tab" actions; tailor the help details to the
  class.
- Make the target's origin denial readable to a simple (non-preflighted)
  cross-origin request and add a machine-readable code.
- Stop hammering the target with a 2-second probe loop for configuration-class
  failures while still recovering automatically once the target is fixed.
- Record rejected page origins on the target and let the local operator allow
  them from the target settings card in one click.
- Show TLS certificate metadata and trust guidance when the remote entrance is
  encrypted.

Non-goals:

- No relaxation of the CORS read barrier: no wildcard origin, no automatic
  allowlist changes, no echo of allowlist detail or credentials.
- No change to the bearer authentication model; management routes remain local
  operator only.
- No token in URLs or logs; no persistence of rejected-origin diagnostics.
- No change to Local Control policies or the bootstrap `denyBrowserOriginCors`
  wall.

## Design

### S1 — Source-side failure classification

`packages/web-shell/client/daemon/connection-diagnosis.ts` runs after the
authenticated probe fails as an opaque error and only for cross-origin targets
(`baseUrl` differs from `window.location.origin`; same-origin keeps the
existing `unreachable` copy). When the probe itself resolves as a readable
`403` with `code: 'cors_origin_denied'` — the tokenless first-connection path —
the gate routes it into the same `origin-denied` state, cache, and retry
cadence without running the ladder; other or non-JSON `403` responses keep the
generic `policy-blocked` copy. Each step has a 5-second timeout driven by an `AbortController` that is
also linked to `retireProbe`/manual retry/unmount aborts.

1. Simple `GET ${baseUrl}/capabilities` with `credentials: 'omit'`,
   `cache: 'no-store'` and no custom headers (so no preflight):
   - readable `403` whose JSON `code === 'cors_origin_denied'` →
     `origin-denied`;
   - any other readable status (for example `401` or `2xx`) →
     `allowed-probe-failed`;
   - fetch error or timeout → step 2.
2. `fetch(${baseUrl}/capabilities, { mode: 'no-cors', cache: 'no-store',
credentials: 'omit' })`:
   - resolves (opaque) → `cross-origin-blocked` (target reachable and
     certificate trusted, blocked by the CORS/preflight layer; this fallback
     covers older daemons that do not return the readable 403);
   - rejects or times out → `network-or-cert`.

An external abort rejects the diagnosis without falling through to the opaque
step and without setting state.

### S2 — Actionable copy and actions

The gate copy replaces the generic message with per-class text (EN and zh-CN,
ru reuses EN): the origin-denied and cross-origin-blocked messages name the
current page origin and the target UI path (`Settings → Connections → Advanced
connection settings → Additional page origins`); the cross-origin-blocked copy
also tells the operator to upgrade the target daemon if the origin is already
added and it still fails. `network-or-cert` points at the target address to
confirm a certificate prompt and check the network.

For any remote failure class the gate renders two actions: "Copy page origin"
(`writeClipboardText`, with brief copied/failed feedback) and "Open target in
new tab" (a real anchor with `target="_blank"` and `rel="noopener noreferrer"`).
`DaemonConnectionHelp` receives the failure class: it omits the duplicate main
message, keeps the page origin line, and filters the generic setup entries to
the class (origin classes → `setupOrigins`, network/cert → `setupHttps`,
allowed-probe-failed → none). When the user expands help manually without a
failure, all four generic entries remain.

### S3 — Retry policy

- Configuration-class failures (`origin-denied`, `cross-origin-blocked`) use a
  fixed 15-second re-probe instead of the 2-second loop; the gate still
  recovers automatically when the target configuration is fixed. This also
  covers a probe that resolves directly as a readable `cors_origin_denied`
  `403`.
- Automatic retries reuse the cached failure classification for the current
  target instead of re-running the diagnostic ladder, so a configuration-class
  cycle sends only the authenticated probe (one rejected request per 15s,
  about four per minute). A target whose failure mode changes while the gate
  is retrying keeps the previous classification until the operator retries or
  the target address changes.
- `network-or-cert` and `allowed-probe-failed` back off exponentially:
  2s → 4s → 8s → 15s → 30s, capped at 30s.
- An operator-initiated probe (manual Retry) immediately probes, re-runs the
  diagnosis, and resets the backoff; changing the target address also resets
  it and clears the cached classification.
- Transient and cold-start paths are unchanged: same-origin `unreachable`,
  `503` starting/not-ready responses, and `Retry-After` handling keep the
  existing 2-second cadence and ceiling.

### S4 — Target-side readable rejection

In `packages/cli/src/serve/auth.ts`, the `allowOriginCors` unmatched-origin
branch (non-`null` `Origin`) keeps the `403`, `Vary: Origin` and the pre-auth
reject marker, and now:

- echoes `Access-Control-Allow-Origin: <origin>` verbatim;
- returns `{ error: 'Request denied by CORS policy', code:
'cors_origin_denied' }`.

The body stays a constant pre-auth response with no credentials or allowlist
detail, so the echo only tells the rejected origin that it was rejected. The
`Origin: null` early return and the bootstrap `denyBrowserOriginCors` wall keep
the bare body without any `Access-Control-*` header, and a rejected preflight
still surfaces as an opaque `TypeError` in browsers by CORS spec — the source
classification therefore uses a simple GET first.

### S5 — Rejected-origin tracking and one-click allow

`RemoteAccessService` records rejected page origins in a bounded in-memory map
(at most 8 entries; per-entry `count` and `lastSeenAt`; 30-minute TTL pruned
lazily). Each `count` increments per rejected HTTP request (simple requests and
preflights), not per user-level connection attempt. Only origins that are canonical `http(s)` origins of at most 512
characters are recorded; `null` and invalid values are ignored. Recording is
hooked from the CORS wall only for `remote-access` listeners (through a
callback carried on the listener identity tag, re-attached when `updateOrigins`
re-tags the listener).

`status()` adds `rejectedOrigins` (most recently seen first). Non-managing
`GET /remote-access` responses keep the reduced shape and never include the
list. `disable()` clears it, `enable()` starts empty, and `updateOrigins()`
drops entries that became allowed.

The target's `RemoteAccessSettingsCard` shows the rejected origins (origin,
count, an "Allow" button, and a hint that applying origins disconnects existing
remote connections — existing `updateOrigins` semantics). "Allow" merges the
origin into the configured list and posts it to the existing
`POST /remote-access/origins` route.

### S6 — TLS certificate metadata and trust guidance

When the remote entrance is encrypted, `status()` includes certificate
metadata parsed from the configured certificate file (subject, issuer,
SHA-256 fingerprint, valid-to), and `RemoteAccessSettingsCard` displays it with
trust guidance for private CAs: trust the issuing root CA on the browser's
machine (for example the mkcert `rootCA.pem`), open the target address once to
accept the certificate, or front the daemon with a trusted HTTPS proxy. No
root-CA download is offered because the daemon only knows the configured
certificate and key paths, not the CA file.

## Constraints and risks

- Older target builds that predate the current CORS middleware ordering still
  fail cross-origin preflight after the origin is added; the classified copy
  points at a target upgrade. The source classification itself works against
  those builds through the `no-cors` fallback.
- Preflight failures remain opaque to browser script by spec.
- Applying origins (including one-click allow) disconnects existing remote
  connections — existing `updateOrigins` semantics, now called out in the UI.
- Rejected-origin diagnostics live in process memory only, are bounded and
  validated, never persist to disk, and are visible only to the authorized
  local operator.
- The 403 echo exposes only a constant denial to the rejected origin; no
  allowlist entries, tokens, or protected route data become readable.

## Validation plan and acceptance

- Unit tests: `packages/cli` (`auth.test.ts`, `remote-access.test.ts`,
  `server.test.ts`) assert the readable 403 + `cors_origin_denied` for
  non-`null` origins, the unchanged `Origin: null`/bootstrap behavior, the
  rejected-origin recording bounds/cleanup, and the non-managing response
  shape. `packages/web-shell` tests cover the diagnosis matrix, per-class copy
  and actions, help filtering, retry cadence with fake timers, and the settings
  card one-click allow including merged origins.
- Live probe: against a target whose allowlist omits the page origin, a simple
  GET returns a readable 403 with `cors_origin_denied` and an echoed
  `Access-Control-Allow-Origin`, while the authenticated probe still fails;
  after adding the origin the simple GET becomes readable and preflight returns
  `204`; the gate shows the classified copy with copy/open actions; the target
  card lists the rejected origin and allows it in one click; logs show the
  slow 15-second re-probe for configuration-class failures.

## Follow-up

- Upgrading older target daemons remains an operational step; the copy and the
  design document call it out.
