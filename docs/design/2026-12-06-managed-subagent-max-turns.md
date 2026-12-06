# Managed Agent Extension Subagent `maxTurns`

[English](2026-12-06-managed-subagent-max-turns.md) | [简体中文](2026-12-06-managed-subagent-max-turns.zh-CN.md)

Status: implemented for Issue #19276.

## Problem and baseline behavior

Extension packages declare `maxTurns` in subagent frontmatter (`agents/*.md`, for example `maxTurns: 64` or `maxTurns: 2`). The local Qwen Code daemon parses `maxTurns` via `parseMaxTurns` (accepting positive integers and positive numeric strings) and maps it into `runConfig.max_turns` for the subagent's reasoning loop.

In Managed Agent today:

1. `compileManagedExtensionPackage` (`packages/core/src/extension/managed-package.ts`) neither rejects nor projects `maxTurns` onto `ManagedPackageAgent`, so the subagent author's declared limit is silently dropped.
2. Opening a public child Session for a packaged extension subagent (`packages/cli/src/serve/hosted-harness-session/session-open.ts`) restores `systemPrompt`, `toolNames`, and package pins from the pinned `contributions.agents` descriptor, but carries no per-subagent round limit.
3. The Hosted Harness model loop (`packages/cli/src/serve/hosted-harness-model.ts`) reads only `config.getMaxSessionTurns()` (which defaults to `-1`, unlimited in Managed Agent).
4. Recovery and takeover paths do not consistently preserve consumed round counts or round-limit classification:
   - `takeover-routes.ts` calls `runHostedHarnessTextTurn` with `resumeFromToolResults` without passing `initialRound`, resetting the round counter to `0`, and omits `HostedModelRoundLimitError` from its failure classification (falling back to generic `error` / `hosted_turn_failed` instead of `model_round_limit` / `hosted_turn_limit_exceeded`).
   - `turn.ts` passes `initialRound` only when `resumeApproval` is present, resetting `round` to `0` on `resumeFromToolResults`-only recovery (such as skill or memory park recovery).

## Design and scope boundaries

### In scope

- **Compile-time projection and validation (`packages/core/src/extension/managed-package.ts`)**:
  - Add optional `maxTurns?: number` to `ManagedPackageAgent`.
  - Parse `metadata['maxTurns']` using the shared `parseMaxTurns` helper (`packages/core/src/subagents/agent-frontmatter-schema.ts`), treating `undefined`, `null`, and `""` as omitted (matching `approvalMode`).
  - Require the parsed value to be a positive safe integer (`Number.isSafeInteger(parsed)` and `parsed > 0`); reject invalid values (zero, negative, fractional, non-numeric strings, booleans, objects, or unsafe integers) with `ManagedPackageCompatibilityError` (`<file>.maxTurns: invalid`).
  - Omit `maxTurns` from the projected `ManagedPackageAgent` object when unset, preserving byte-identical output for existing definitions without `maxTurns`.
- **Child Session binding from the pinned package revision (`packages/cli/src/serve/hosted-harness-session/session-state.ts`, `session-open.ts`)**:
  - Store `extensionAgentMaxTurns?: number` on `HostedSession`.
  - During `publicChildExtensionAgent` resolution in `session-open.ts`, validate `agent.maxTurns` (when present, it must be a positive safe integer; otherwise reject with `Child extension descriptor changed.`) and copy it to `session.extensionAgentMaxTurns`.
  - Because `session-open.ts` reads directly from the immutable pinned `contributionsRef` on create, reload, passive recovery, and takeover, the limit stays bound to the exact pinned package revision without modifying `PublicChildLaunchSnapshot`, `ManagedExtensionAgentLaunch`, or database schemas, and the parent Session's round budget remains independent.
- **Effective model-round limit in the Hosted Harness (`packages/cli/src/serve/hosted-harness-model.ts`)**:
  - Add optional `maxRounds?: number` to `runHostedHarnessTextTurn` and compute the effective cap via `resolveHostedMaxRounds(config.getMaxSessionTurns(), input.maxRounds)`:
    - When `maxRounds` is omitted, keep the existing runtime `config.getMaxSessionTurns()` behavior unchanged.
    - When `maxRounds` is set and runtime `config.getMaxSessionTurns()` is `<= 0` (unlimited), enforce `maxRounds`.
    - When both are positive, enforce `Math.min(runtimeMaxRounds, maxRounds)` so any stricter runtime limit still applies.
  - Enforce the effective cap per Turn in the existing model-round loop (`round >= maxRounds` throws `HostedModelRoundLimitError`) and mid-turn user-message claiming guard (`round + 1 >= maxRounds`), matching `model.maxSessionTurns` and the daemon's per-message `maxTurnsPerMessage` semantics.
- **Consumed round preservation on recovery and takeover (`packages/cli/src/serve/hosted-turn-history.ts`, `turn.ts`, `takeover-routes.ts`)**:
  - A model round that ends in a Stop-hook continuation commits no record, so counting committed assistant records alone under-counts the rounds a Turn has spent. The Hosted tool turn therefore stamps the live loop round onto each model-initiated tool-call batch it commits (`ChatRecord.hostedModelRound`).
  - Add `consumedHostedModelRounds(records, promptId)` to return the round to resume at for the active Turn: one past the round stamped on the last model-initiated assistant record (`entry.daemonPromptId === promptId && entry.type === 'assistant' && !entry.clientInitiatedSkills`), excluding client-initiated skill invocations that run before round `0`. Records committed before the stamp existed carry none; for them the function falls back to counting those records.
  - In `turn.ts`:
    - Forward `maxRounds: session.extensionAgentMaxTurns` when set.
    - Preserve `resumeModel.round` (prepared-model recovery) and `resumeApproval.plan.round + 1` (approval-park recovery), and pass `initialRound: consumedHostedModelRounds(projected, promptId)` for `resumeFromToolResults`-only recovery.
  - In `takeover-routes.ts`:
    - Forward `maxRounds: session.extensionAgentMaxTurns` when set and `initialRound: consumedHostedModelRounds(projected, promptId)`.
    - Classify `HostedModelRoundLimitError` as `failureReason = 'model_round_limit'`, aligning takeover settlement with normal Turn settlement (`turn_error` code `hosted_turn_limit_exceeded` / public `turn.failed` error code `hosted_turn_limit_exceeded`).

### Out of scope

- Legacy nested `runConfig.max_turns` and `runConfig.max_time_minutes` frontmatter fields.
- Expanding the locked `managed-child_run` v1 parent relay enum (`CHILD_AGENT_STOP_REASONS`) beyond `child_failed`; the child Turn itself settles with `stopReason = 'model_round_limit'` and projects `hosted_turn_limit_exceeded`, consistent with `model.maxSessionTurns` and `deadline_exceeded`.
- Adding a separate `HarnessFeature` capability gate (unlike privilege-granting features such as `approvalMode` or `allowedTools`, `maxTurns` only narrows execution and introduces no new wire/policy protocol).

## Verification and acceptance criteria

1. Extension packages declaring valid `maxTurns` (positive integer or numeric string, e.g. `maxTurns: 2` or `maxTurns: 64`) compile and prepare cleanly with `maxTurns` projected onto `ManagedPackageAgent`; empty/omitted `maxTurns` leaves the field unset; invalid values (`0`, negative, fractional, non-numeric, unsafe integer) are rejected at compile time.
2. Launching a Managed Agent extension subagent declaring `maxTurns: 2` against a deterministic model fixture that continues requesting tools stops after 2 model rounds and settles the child Turn with `stopReason: 'model_round_limit'` / `turn_error` code `hosted_turn_limit_exceeded`.
3. Recovery (`resumeApproval`, `resumeModel`, `resumeFromToolResults`) and Runtime takeover (`/continue`) preserve both the consumed round count (including rounds that ended in a Stop-hook continuation) and `maxTurns` from the same pinned package revision, never resetting the round counter and settling with `model_round_limit` / `hosted_turn_limit_exceeded` once the total budget is exhausted.
4. A child without `maxTurns` keeps the existing default, any stricter runtime `maxSessionTurns` still applies (`min(runtimeMaxRounds, maxTurns)`), and the parent Session's round budget remains independent.
