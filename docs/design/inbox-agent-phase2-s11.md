# Inbox Agent phase 2: deterministic policy replay on frozen episodes (S11)

[English](inbox-agent-phase2-s11.md) | [简体中文](inbox-agent-phase2-s11.zh-CN.md)

2026-12-23 · This increment compares a candidate policy to the current settings without applying it. Live preview alone cannot show whether a change would repeat actions that an operator rejected or undid. The replay engine and a standalone `POST /daemon/inbox/agent/learning/replay` handler are provided here. **The daemon does not mount this route yet.**

## Scope and boundaries

- `packages/serve/src/inbox/policy-replay.ts` and `policy-replay.test.ts` implement and exercise the in-memory comparison.
- `packages/serve/src/routes/inbox-agent-learning-replay.ts` and `inbox-agent-learning-replay.test.ts` define and test the HTTP boundary. Mounting, ledger access, SDK and UI integration are separate work.
- Replay neither calls a model or GitHub nor reads live sessions, writes files, consumes runner budgets or changes Settings. Eligibility is an estimate from recorded evidence, not a grant to execute. Live trust, target availability and capacity must still be checked at execution time.

## Input and reproducibility

`InboxReplayEpisode` is a read-only projection of an episode, independent of the ledger implementation. It requires `id`, `workspaceId`, `eventKind`, `prSignals`, `sessionOwnership`, `hadActiveWatch`, `humanAction` and `recordedAt`. It also accepts `proposedAction`, `proposedPlaybook`, `proposedMode`, `selectedTargetKind`, `outcome` and `policyIds`. Historical policy IDs, free text and other metadata are not part of the digest.

`replayInboxPolicies` first intersects `authorizedWorkspaceIds` with the optional `workspaceIds` filter. It drops all other episodes and those older than `now - sinceDays * 86_400_000` when a window is supplied. Excluded episodes cannot affect the samples, counts or digest.

For both settings, replay uses the same projection: deduplicate and sort signals, order episodes by `recordedAt` then `id` with locale-independent string comparison (break ties by `workspaceId` then canonical projection), and serialize with sorted object keys. `corpusDigest` is the SHA-256 hex digest of that corpus. The report ID is `replay-` plus the first 16 hex digits of the hash of the digest, sorted workspace scope and both settings. The clock supplies `computedAt`, not an extra input to the ID. `computeInboxReplayCorpusDigest` expects an already scoped corpus.

## Matching and guardrails

A mainline `InboxFact` carries at most one matched PR signal. For `pr_attention`, replay constructs one fact per distinct signal and calls `matchInboxPolicies` **once per settings set** with all facts for the episode. Each known signal gets its own matching evidence. This intersects actions and playbooks, takes the strictest mode and caps partial coverage at `assist`. A missing or unknown signal carries no PR evidence and cannot authorize execution. Other event kinds need just one fact. A multi-signal episode still counts once.

- No matched policy means `off` and `unmatched`, never an implicit grant from an empty intersection. Distinct non-empty instructions yield `conflict` and block execution. Unknown events, `permission_requested`, `question_asked`, `pr_ready_to_merge`, `daemon_issue` and active watches are ineligible.
- `dismiss_event` requires `turn_completed` or `sub_session_completed`. `complete_case` requires a `completed` outcome. `archive_session` requires `on_completion`, `agent_private` and either `pr_merged_cleanup` or a `completed` outcome.
- `create_session` requires actionable PR attention without `behind`, `allowCreate: true`, `useWorktree: false`, no `executionModelServiceId` override, a strategy other than `existing_only`, and ownership `none` (also `developer` for `new_per_case`).
- Replay models only `diagnose_pr_readonly` for `dispatch_playbook`. It requires a reusable `agent_private` session, a `pr_attention` event and at least one signal. Every signal must be actionable. A sample requiring `resume_session` is ineligible. Policy proposals additionally require the playbook to be registered in Settings. Replay excludes mutating playbooks and never executes a diagnosis.
- Only `assist` and `automatic` can admit execution. An admitted candidate against `reject`, `cancel`, `undo` or `none` counts as `false_positive`. `defer` and `escalate_human` alone never count as execution.

## Report semantics

`InboxReplayReport` distinguishes matched and eligible episodes from exact action matches, conflicts and false positives. `agreementRate` divides agreements by matched episodes, rounded to four decimals (zero for no matches). `estimatedHumanDelta` is candidate minus baseline interventions; only automatic execution avoids intervention. `estimatedCallsSaved` is baseline minus candidate planning opportunities, including passive choices. `modeShiftCounts` reports `toOff`, `toObserve`, `toAssist`, `toAutomatic` and `unchanged`; transitions to `off` (unmatched candidate or a disabled agent) increment `toOff`, so the buckets always sum to `sampleCount`. For `redirect`, `agree` means the candidate does not repeat the original action: it is an exact match only when redirecting to a new session and the candidate admits `create_session`; a candidate that admits no execution still counts as `agree` without incrementing `exactActionMatchCount`, while any other admitted execution counts as `disagree`.

Aggregates cover the entire scoped corpus. `samples` contains at most `MAX_INBOX_REPLAY_SAMPLES` (50). When truncated, it prioritizes `false_positive`, `conflict`, `disagree`, `agree`, then `unmatched`, preserving corpus order within each group.

## HTTP contract and follow-up wiring

`registerInboxAgentLearningReplayRoutes(app, deps)` is a process-global control route with live workspace authorization. It sets `Cache-Control: no-store` before `strictGate` and requires the primary listener and its credential. The strict body is `{settings, workspaceIds?, sinceDays?}`. `settings` must pass `inboxAgentSettingsSchema`, including the registered playbook vocabulary. `workspaceIds` must contain 1–200 distinct nonblank IDs without control characters; `sinceDays` is an integer from 1 to 365.

- `400`: invalid body or settings, including an unregistered playbook. Reject before reading the snapshot.
- `401`: strict gate rejection. `403`: wrong listener or credential, or unauthorized candidate or filter scope. Policy workspace IDs must be within the candidate scope.
- `503`: unavailable snapshot or replay. `200`: the report, with no stored episodes or settings returned verbatim.

Future wiring must supply `InboxAgentLearningReplayDeps` with the live gate, token and a fresh `InboxAgentLearningReplaySnapshot` containing authorized workspace IDs, baseline settings and episodes. Never fall back to another workspace. Policy proposals can call `replayInboxPolicies` directly with `ReplayInboxPoliciesInput` and `InboxReplaySettings`.

## Acceptance checks

Run `npx vitest run src/inbox/ src/routes/inbox-agent` in `packages/serve`. Reordering or duplicating signals must not bypass a second restriction, alter the digest or double-count an episode. Verify negative actions, conflicts, partial coverage, unknown signals, workspace and time filters, and truncation. On an isolated loopback Express listener, require a real `200` with one exact match and one false positive for an eligible `create_session` candidate, plus rejection and failure responses with no stored data changes. This does not test a mounted daemon.
