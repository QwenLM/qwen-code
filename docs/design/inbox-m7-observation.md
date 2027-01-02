# Inbox M7: Observe suggestions

[English](inbox-m7-observation.md) | [简体中文](inbox-m7-observation.zh-CN.md)

## Boundary

`case-plan.ts` calls `completeInboxDecisionWithUsage` only in `observe` mode and optionally returns sanitized M6 `usage` alongside the simulated plan; non-observe (`assist` / `automatic`) plans keep calling `completeInboxDecision` with unchanged contracts. `case-execution.ts` holds simulated plans without proposing them. A simulation is neither a real outcome nor human feedback. Before the same hold, pass only a valid observe suggestion (with optional sanitized `usage`) from the current case and settings revision through a separate synchronous hook wired in `daemon-agent.ts`. Capture failure must not affect the hold. No episode, replay, promotion, execution, outcome, SDK or HTTP read path consumes this log.

## Lifetime and scope

> Evolved by [M8](inbox-m8-observation-visibility.md): bounded `0600` persistence (`*.observations.json`), offline-revocation cleanup, read-only `GET /daemon/inbox/agent/learning/observations`, TypeScript SDK support, and Web Shell observation visibility now build on this M7 capture boundary while keeping the same non-execution and data-minimization invariants.

`daemon-agent-learning.ts` owns a per-instance memory log. A second audit file could survive a crash between learning deletions or a revocation while offline. Restart therefore loses observations. Keep only workspace ID, case UUID and revision, local timestamp, action, optional dispatch playbook, enumerated PR signals and optional sanitized M6 `usage` (`configuredModel`, `responseModel`, `inputTokens`, `outputTokens`, `cacheReadTokens`, `cacheCreationTokens`). Malformed usage is dropped without discarding a valid observation. Never copy model text, `reason`, `expectedOutcome`, thinking content, price guesses, external evidence, session IDs or credentials.

On write, scoped read and reconciliation, prune by current local trust, scope, learning switch, retentionDays and global maxEpisodes. Clear the log when the effective mode is `off`, including after model revocation. Expiration is lazy; transitions between checks are not observable. Return detached copies. Clear the corresponding observations only after episode deletion succeeds, even if the episode count is zero. A failed deletion leaves observations intact. Only episodes count toward `deletedCount`. A plan finishing after deletion is a new observation if still authorized.

## Acceptance

Use temporary settings, stub models and mocked protocol fetches. Check sanitized usage pass-through in observe mode, unchanged non-observe contracts, malformed usage stripping, invalid replies, disabled learning, revocation, scope isolation, capacity, expiration, deletion and restart. Verify the hook runs before hold, even a throwing hook leaves no executable plan, and episode history stays empty.
