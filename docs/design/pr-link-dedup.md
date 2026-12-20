# Private GitHub CI delivery

[English](pr-link-dedup.md) | [简体中文](pr-link-dedup.zh-CN.md)

## Problem

The GitHub adapter keys bound comments by message. PR Watch keys a failing edge by head and detection time. Both can enqueue a turn for one failure. GitHub App notices without mentions are already filtered. A PAT account can still post a notice as a user.

## Decision

Keep the existing target selection, watch gate, role templates and private retry paths. The GitHub adapter recognizes only a single production Patrol v5 notice from the explicitly configured `trustedCiBotLogin` after sender and route checks. This setting grants no access. Preserve mentions, mixed batches, ordinary comments and ambiguous notices. Never route a matched private notice to public fallback.

PR Watch observation supplies `pending[].ciFailure` only for a single verified GitHub Actions failure. It carries the verified `endpoint` (host with non-default port), `headSha`, `runId`, `runAttempt`, `workflowName` and `checkName`. A name, a timestamp or the current head cannot prove this identity. `parseGhPrView` extracts a `singleActionsFailure` candidate only when the rollup drops no malformed entries and contains exactly one failing latest entry that is a completed, same-protocol, same-host, same-repository Actions `CheckRun` with non-empty `workflowName`, non-empty `name`, 40-hex `headRefOid` and safe positive `runId` and `jobId`. Only on a new subscribed `ci_failure` edge for an unrenamed same-host PR, observation runs one bounded `gh api repos/<owner>/<repo>/actions/jobs/<jobId>` lookup outside the watch-file lock (respecting `AbortSignal`, tick deadline and shared rate-limit scopes) and cross-verifies `id`, `run_id`, positive integer `run_attempt`, `head_sha`, `status`, `conclusion`, `name`, `workflow_name`, `html_url` and optional `url`/`run_url`. It never guesses or defaults `runAttempt`. Any multi-failure rollup, non-Actions check, renamed repository, mismatch, missing field or lookup failure omits `pending[].ciFailure` without blocking observation, tripping `viewFailures` or altering P2 lifecycle updates.

If the endpoint is absent or differs from the recipient URL, retain the transition key. Only `www.github.com` aliases `github.com`. Otherwise, both live and restored drains use the same admission key as the adapter for this tuple, host, repository, PR and actual role. The session owner scopes the receipt to its workspace. Keep the original transition key for queue settlement and keep `ciFired` once-per-head. Do not change schedules or UI.

## Limits and verification

The first successful admission wins, including its role instructions. The synchronous receipt check covers either arrival order and retries while the turn runs. A failed enqueue must not consume the key. Receipts are process-local (128 per scope, 1024 scopes). A session's private CI scope is separate from its ordinary receipts. The durable Channel cursor and Watch delivery history still handle source retries. On restart, eviction or target change, prefer repeat delivery to losing an event. No exactly-once guarantee across processes.

Replay both arrival orders (`watch-first` and `worker-first`) against a mock upstream API without injecting `pending`, using a real non-1 `runAttempt`, and verify one enqueue per matching session and role. Verify a different `runAttempt` on the same run and an ambiguous multi-failure view each deliver independently without suppressing either source. Check rejection, mention, missing identity and zero public writes.
