# Inbox GitHub PR ingress

[English](inbox-pr-ingress.md) | [简体中文](inbox-pr-ingress.zh-CN.md)

## Problem and scope

Wave 1 defines Inbox GitHub PR task contracts but no trusted observation ingress. This layer adds authenticated delivery parsing, reconciliation against authoritative PR state and an unmounted route. It does not wire the daemon or server, start automatic tasks or depend on later scheduling, Docker and UI slices. Merge is terminal and maps to Wave 1's `pr_closed` observation kind.

## Ingress boundary

- `registerInboxGitHubPrRoutes` registers `POST /inbox/github/webhooks/pull_request` and installs its own `express.raw` parser. This path is outside the generic `/channels/:channelName/webhooks/:source` wildcard and must be mounted before app-wide JSON parsing and before the daemon's app-wide bearer gate. The deferred-runtime gate must also be extended to exempt this path; otherwise GitHub's unauthenticated deliveries receive 401 or are dropped while runtime startup is deferred.
- Require a non-blank secret. Accept only `application/json`, uncompressed, at most 1 MiB (`inflate: false` rejects gzip, deflate and br). Verify `X-Hub-Signature-256` as HMAC-SHA256 over the raw request bytes with a timing-safe comparison before inspecting the event or parsing JSON.
- Return 401 for a missing or invalid signature, 415 for an unsupported content type, 413 for an oversized body, and 400 for malformed JSON or an invalid payload. Return 403 when the repository is outside the allowlist and 503 when the observer rejects; a failed delivery is not remembered so the same ID can be retried. Error responses do not expose secrets or exception text. An optional injected `daemonLog` emits one secret-free warning per non-2xx outcome containing only status, normalized delivery UUID (`<invalid>` when invalid or over-long) and classification; bodies, signatures and exception text are never logged.
- Authenticated non-`pull_request` events and `pull_request` actions outside `synchronize`, `closed` and `reopened` are ignored with 202 without reading authoritative state or invoking the observer.
- `classifyGitHubPrWebhook` validates the delivery UUID, action, repository agreement between top-level and base fields, PR number, SHA-1 or SHA-256 object ID (40 or 64 hex), and the `closed`/`reopened`/`merged` consistency rules. Enterprise `html_url` values are parsed as URLs: the port and leading `www.` are dropped from the repository identity while userinfo, query strings and fragments are rejected. Only `kind`, `deliveryId`, `repository`, `prNumber` and `headSha` are projected; sender-supplied workspace, model and task fields are stripped. `synchronize` maps to `pr_push`, `closed`/merged to `pr_closed`, and `reopened` to `pr_reopened`.

## Reconciliation and decisions

- `createGitHubPrReconciler({ repositories, read, observe })` validates and normalizes allowlist entries and poll hosts (including stripping a leading `www.`) and rejects duplicate or ambiguous keys. `poll` ignores malformed or non-allowlisted identities; `webhook` returns false for repositories outside the allowlist.
- Every poll and accepted webhook candidate reads an authoritative `{ state: open | closed | merged, headSha }` snapshot. Unavailable or malformed snapshots fail closed without admitting an event; retries remain possible.
- Both caches hold at most 4096 entries, with authoritative reads refreshing the per-PR entry's recency while preserving the cap. The delivery cache coalesces concurrent and repeated delivery IDs and removes failed deliveries; delivery IDs are not signed and are not durable replay protection. Each per-PR entry tracks its ordered pending admissions and the highest-order successful admission, suppressing unchanged observations except a push following a reopen, which is re-admitted even at the same SHA. A failed observation removes only its own pending admission, falling back to the highest-order remaining pending or successful admission so retries preserve close/reopen context; settlements of an evicted entry never revive stale state. Both caches are in-memory and reset on restart; durable replay handling belongs downstream.
- Read sequence numbers fence late results from older reads. A rejected stale webhook candidate (a close read as open, or a SHA mismatch) cannot admit its own snapshot or override a newer admitted close or head. A matching push is not swallowed. Closing or merging is not queued behind an unresolved push admission or another read.
- `pr_closed` is emitted for closed or merged states. Once a closed or merged state has been successfully admitted, later non-open snapshots do not emit duplicate `pr_closed` events, including head movement on a closed PR; a closed-to-merged transition is recorded as terminal without another observation. A merged snapshot observed while the close observation is still pending is still admitted so a failed close cannot lose termination. After closure, a poll-detected reopen or an explicit `reopened` webhook emits `pr_reopened`, including at the same SHA. An explicit reopen followed by a push at the same SHA emits `pr_push`. Once a merged state is admitted, later snapshots do not emit further push or reopen events. Stale open webhook candidates are ignored. Poll observations use `poll:<uuid>` delivery IDs.

## Risks and limitations

- Replaying a signed body under a new delivery ID causes another authoritative read but not a duplicate admission while state and SHA are unchanged. Rate limiting is not part of this layer; the 1 MiB body cap and secret check bound the ingress.
- Restarting clears both caches, so a replayed delivery can trigger a fresh read and observation until a downstream layer provides durable dedupe.
- Consumers cannot distinguish a merge from a close in the observation contract. There are no merge- or persistence-specific callbacks in this layer.
- The route is unmounted and inert. A later wiring layer must mount it ahead of the bearer gate and JSON parser and extend the deferred-runtime path filter; until then, deliveries arriving during a deferred startup window cannot reach it.

## Open questions

None block this layer. Persistent delivery replay, daemon wiring and any merge-specific observation contract or callback remain with the later layer that owns persistence and scheduling.

## Validation and acceptance criteria

- In `packages/serve`, run `npm test -- src/routes/inbox-github-pr.test.ts src/inbox/github-pr-reconcile.test.ts src/inbox/events.github-pr.test.ts`: verify raw-byte signatures, rejection of invalid deliveries, malformed bodies, oversized and genuinely compressed bodies, secret-free rejection logging, 202 for authenticated no-op events, Enterprise port/`www.` normalization with query/fragment rejection, SHA-1 and SHA-256 head SHAs, field projection, retry after 503, route coexistence with channel webhooks before JSON parsing, LRU retention of active PRs, closed head-move suppression, and reconciliation of concurrent, stale, closed, reopened and same-SHA events.
- Run `npm run typecheck`, `npm run build`, and the repository lint/format checks for the changed files.
- Acceptance criteria: authentication precedes parsing; rejected or ignored requests never read state; only the five observation fields escape; stale or reordered reads cannot displace newer authoritative state; closure, merge and reopen semantics hold; no daemon wiring, automatic task or future-slice dependency is introduced.
