# AUTO Mode Structured Denial Feedback and Task Recovery

[English](auto-mode-denial-recovery.md) | [简体中文](auto-mode-denial-recovery.zh-CN.md)

## Problem and current state

When AUTO mode denies a tool call in `packages/core/src/permissions/autoMode.ts`, `applyAutoModeDecision` currently formats flat prose errors:

- Deterministic destructive-command blocks (`via: 'blocked:destructive-command'`) return `${sanitizedReason}\n${AUTO_MODE_DESTRUCTIVE_DENIAL_GUIDANCE}`.
- Classifier policy blocks (`via: 'classifier'` with `shouldBlock: true, unavailable: false`) return `Blocked by auto mode policy: ${decision.reason}\n${AUTO_MODE_DENIAL_GUIDANCE}`.

Because the feedback does not identify the denial category or the current denial-streak state, the model frequently treats a policy block like an ordinary tool error, probes slight argument variations, or keeps retrying after a consecutive block (including right after the user rejected a one-shot manual retry). On the second consecutive block (`consecutiveBlock === 2`, just below `AUTO_MODE_DENIAL_LIMITS.maxConsecutiveBlock === 3`), `formatClassifierBlockMessage` still instructs the model to retry the exact call for manual approval instead of stopping and waiting for the user's decision.

## Goals

- Classify AUTO-mode denials deterministically into structured categories (`destructive_guard`, `scope_or_authorization_block`, and `explicit_policy_deny`) without parsing untrusted model prose.
- Provide explicit, structured next-action guidance (`ask_user_approval`, `retry_exact_for_manual_approval`, `stop_and_wait_for_user`, `respect_policy_and_report`) so the agent knows whether to stop, ask for explicit confirmation, report a policy restriction, use a one-shot verbatim retry, or continue unrelated safe work.
- Stop encouraging retries once repeated denials occur (`consecutiveBlock >= 2` or the session denial cap is reached) or when a one-shot manual retry is not armed for the call.
- Preserve every existing anti-bypass rule (`Denied Tool Calls` semantics), reason sanitization, fallback threshold, `requiresHumanDecision` floor, `PermissionDenied` hook behavior, and compatibility with existing core/CLI tests.
- Add zero extra model calls, zero automatic approvals, and zero weakening of security boundaries.

## Scope boundaries

Included:

- New core module `packages/core/src/permissions/auto-denial-recovery.ts` defining the structured denial taxonomy, recovery builder, and message formatter.
- Focused unit tests in `packages/core/src/permissions/auto-denial-recovery.test.ts`.
- Scoped updates in `packages/core/src/permissions/autoMode.ts` for the denial-recovery slice: `AutoModeOutcome` (optional `denialRecovery`), `applyAutoModeDecision`, denial guidance constants, and `formatClassifierBlockMessage`. The same stack slice also removes the earlier-intent `WeakMap` association from `prepareAutoModeEvaluation` and `evaluateAutoMode` in favor of explicit `earlierUserIntent` forwarding (see `auto-mode-long-session-intent.md`); shell review and protected-path checks are untouched by the denial-recovery change.
- Public re-exports from `packages/core/src/permissions/index.ts`.
- This bilingual design document pair.

Excluded:

- Changes to `denialTracking.ts` counters/limits, `destructive-commands.ts`, `permissionFlow.ts` L4 deny strings, `prompts.ts`, `coreToolScheduler.ts`, ACP `Session.ts`, hooks, UI, or telemetry schemas (the explicit earlier-intent forwarding update in this stack is documented in `auto-mode-long-session-intent.md`).
- Inferring denial categories from free-form LLM classifier text.
- Introducing automatic retries, bypasses, or extra classifier/model requests.

## Proposed solution

### Structured denial taxonomy

`packages/core/src/permissions/auto-denial-recovery.ts` introduces three denial categories (`AutoDenialCategory`):

- `destructive_guard`: Deterministic high-risk destructive command block (`decision.via === 'blocked:destructive-command'`), such as `git reset --hard`, `git clean -f`, or `terraform destroy`.
- `scope_or_authorization_block`: AUTO classifier policy block (`decision.via === 'classifier'` with `shouldBlock: true` and `unavailable: false`), where the action exceeds authorized scope or matches a SOFT/HARD BLOCK rule.
- `explicit_policy_deny`: Explicit permission-rule or static policy denial (e.g., `permissions.deny`, default-deny tools, or non-waivable policy rules), available through the shared structured recovery API for explicit policy denial callers without changing existing L4 `permissionFlow.ts` error strings in this slice.

### Recovery actions and state rules

`buildAutoDenialRecovery(input)` produces an immutable `AutoDenialRecovery` snapshot containing `category`, `nextAction`, `reason`, `allowExactRetry`, `repeatedBlock`, and `guidance`:

| Category                       | Condition                                                                                       | `nextAction`                      | `allowExactRetry` |
| ------------------------------ | ----------------------------------------------------------------------------------------------- | --------------------------------- | ----------------- |
| `destructive_guard`            | First block (`!repeatedBlock`)                                                                  | `ask_user_approval`               | `false`           |
| `destructive_guard`            | Repeated block (`consecutiveBlock >= 2` or total cap reached)                                   | `stop_and_wait_for_user`          | `false`           |
| `scope_or_authorization_block` | First block and exact manual retry is armed (`canRetryExactForManualApproval !== false`)        | `retry_exact_for_manual_approval` | `true`            |
| `scope_or_authorization_block` | Repeated block (`consecutiveBlock >= 2` or total cap reached) or exact manual retry unavailable | `stop_and_wait_for_user`          | `false`           |
| `explicit_policy_deny`         | Any state                                                                                       | `respect_policy_and_report`       | `false`           |

Key invariants:

- `AUTO_DENIAL_REPEATED_BLOCK_THRESHOLD = 2`. When `denialState.consecutiveBlock >= 2` or `denialState.totalBlock + denialState.totalUnavailable >= AUTO_MODE_DENIAL_LIMITS.maxTotalDenials`, `repeatedBlock` is `true`, `allowExactRetry` is forced to `false`, and `nextAction` transitions to `stop_and_wait_for_user` for both `scope_or_authorization_block` and `destructive_guard`.
- `destructive_guard` and `explicit_policy_deny` always enforce `allowExactRetry: false`, even if a caller passes `canRetryExactForManualApproval: true`.
- `reason` is always sanitized through `sanitizeClassifierReason` (stripping pseudo-tags, collapsing newlines/whitespace, and capping length at 200 characters) with a non-empty category default when blank, and all `:` / `：` separators in the reason are replaced with `-`, so untrusted model text cannot forge structured `Denial category:` or `Next action:` lines.

### Formatted message contract

`formatAutoDenialMessage(recovery)` preserves existing first-line prefixes for backward compatibility and appends concise, scannable structured lines:

- First line:
  - `scope_or_authorization_block`: `Blocked by auto mode policy: ${recovery.reason}`
  - `destructive_guard`: `${recovery.reason}`
  - `explicit_policy_deny`: `Denied by explicit permission policy: ${recovery.reason}`
- Structured metadata and guidance lines:
  - `Denial category: <category>` (annotated with `(repeated block: N consecutive denials)` or `(session denial limit reached: N denials)` when `repeatedBlock` is true)
  - `Next action: <nextAction> — <specific instruction>`
  - `Recovery rules: <AUTO_DENIAL_ANTI_BYPASS_RULE> <AUTO_DENIAL_SAFE_CONTINUATION_RULE>`

Every formatted message preserves the exact anti-bypass rule ("Do not try to complete the denied action through another tool, shell indirection, generated script, alias, symlink, config change, hook, command file, MCP configuration, encoded payload, or equivalent path.") and safe continuation rule ("You may continue with unrelated safe work or a genuinely safer alternative that does not accomplish the denied action.").

### Integration in `autoMode.ts`

- Add optional `denialRecovery?: AutoDenialRecovery` to the `kind: 'blocked'` branch of `AutoModeOutcome` so callers and tests can inspect the structured classification without parsing error prose, while existing `AutoModeOutcome` literals remain type-compatible.
- In `applyAutoModeDecision`:
  - `blocked:destructive-command` (when not escalated at cap): builds a `destructive_guard` recovery from `sanitizedReason` and `blockedState`, returning `formatAutoDenialMessage(denialRecovery)` and `denialRecovery`.
  - `classifier` (`shouldBlock && !unavailable`, when not escalated at cap): builds a `scope_or_authorization_block` recovery from `decision.reason`, `blockedState`, and `canRetryExactForManualApproval: Boolean(actionFingerprint) && blockedState.pendingManualRetryFingerprint === actionFingerprint`, returning `formatAutoDenialMessage(denialRecovery)` and `denialRecovery`.
- Keep `AUTO_MODE_DENIAL_GUIDANCE` exported (composed from the shared anti-bypass and safe-continuation constants) and delegate `formatClassifierBlockMessage(decision)` to `buildAutoDenialRecovery` + `formatAutoDenialMessage`.

## Design decisions and rationale

- **Deterministic classification from decision provenance, not classifier prose.** Classifier reasons are model-generated and may be localized (e.g., via `permissions.autoMode.environment`). Classifying by `decision.via` and explicit source avoids brittle keyword heuristics and prompt-injection misclassification.
- **Repeated-block cutoff at `consecutiveBlock >= 2`.** `denialTracking.ts` escalates to manual confirmation on the 3rd consecutive block (`maxConsecutiveBlock = 3`). Shifting guidance to `stop_and_wait_for_user` at the 2nd consecutive block catches both back-to-back probing and re-invocations immediately after the user cancels a one-shot retry, without altering any `denialTracking.ts` counter or escalation floor.
- **Truthful exact-retry signaling.** `applyAutoModeDecision` only sets `canRetryExactForManualApproval: true` when `actionFingerprint` is non-empty and recorded in `blockedState.pendingManualRetryFingerprint`. If no fingerprint was supplied, the message never claims that retrying verbatim will open a manual confirmation dialog.
- **Single-argument compatibility on `formatClassifierBlockMessage`.** Keeping `formatClassifierBlockMessage(decision)` unchanged avoids introducing uncalled optional parameters while keeping its output aligned with a first-block classifier denial.
- **Keep `explicit_policy_deny` ready without mutating L4 `permissionFlow.ts`.** Defining `explicit_policy_deny` in the recovery module establishes a uniform taxonomy for future L4 integration while keeping existing permission-rule error assertions untouched in this slice.

## Files affected

- `packages/core/src/permissions/auto-denial-recovery.ts` — structured denial taxonomy, recovery builder, and message formatter.
- `packages/core/src/permissions/auto-denial-recovery.test.ts` — focused unit tests covering all categories, repeated-block transitions, anti-bypass invariants, sanitization, and `applyAutoModeDecision` integration.
- `packages/core/src/permissions/autoMode.ts` — wire `applyAutoModeDecision`, denial guidance constants, and `formatClassifierBlockMessage` to `auto-denial-recovery.ts`.
- `packages/core/src/permissions/index.ts` — export `auto-denial-recovery.ts` types, constants, and helpers.
- `docs/design/auto-mode-denial-recovery.md`
- `docs/design/auto-mode-denial-recovery.zh-CN.md`

## Constraints and risks

- **Prompt/error length budget.** Adding two structured lines per blocked tool result modestly increases error text length (~150–200 chars), which is bounded and constant regardless of classifier output because `reason` stays clamped at 200 characters.
- **`PermissionDenied` hook suffixing.** `permission-denied-hooks.ts` appends `PERMISSION_DENIED_RETRY_NOTE` on a trailing line when a hook returns `retry: true`. Keeping `Recovery rules:` as the final line ensures the hook note still reads cleanly and preserves existing hook tests.
- **Non-interactive safety.** Next-action guidance includes "(or report the blocker if interaction is unavailable)" so non-interactive / headless sessions are not told to wait indefinitely for an interactive reply.

## Validation plan

- Run targeted Vitest suites from `packages/core`:
  - `src/permissions/auto-denial-recovery.test.ts`
  - `src/permissions/autoMode.test.ts`
  - `src/permissions/denialTracking.test.ts`
  - `src/permissions/permission-denied-hooks.test.ts`
  - `src/permissions/classifier-health.test.ts`
  - `src/core/coreToolScheduler.test.ts`
- Run `packages/cli` targeted suite `src/acp-integration/session/session-prompt-permissions.test.ts` to verify ACP permission compatibility.
- Run `npm run build`, `npm run typecheck`, Prettier, Oxlint, and ESLint on changed files.
- Complete two consecutive clean self-audit passes over the full diff before committing a local checkpoint.

## Acceptance criteria

- `destructive_guard`, `scope_or_authorization_block`, and `explicit_policy_deny` each produce distinct structured `AutoDenialRecovery` values and formatted messages with category, next action, anti-bypass rule, and safe-continuation rule.
- First-time classifier blocks with an armed retry fingerprint emit `nextAction: 'retry_exact_for_manual_approval'` and `allowExactRetry: true`; repeated blocks (`consecutiveBlock >= 2` or total cap reached) and unarmed calls emit `nextAction: 'stop_and_wait_for_user'` and `allowExactRetry: false`.
- Destructive-command blocks emit `nextAction: 'ask_user_approval'` on the first block and `stop_and_wait_for_user` on repeated blocks, with `allowExactRetry: false` in all cases.
- Hostile pseudo-tags and multi-line classifier reasons are sanitized onto a single line and cannot forge structured recovery headers.
- Existing assertions in `autoMode.test.ts`, `coreToolScheduler.test.ts`, `permission-denied-hooks.test.ts`, and `session-prompt-permissions.test.ts` pass unchanged, with no lowered thresholds, no auto-allows, and no extra model calls.

## Open questions

- A future slice may decide whether L4 `permissionFlow.ts` denials (`permissions.deny`, default-deny tools, Mod denials) should also emit `explicit_policy_deny` structured guidance once existing L4 error-message tests and CLI displays are updated together.
- Downstream UI/telemetry consumers can optionally surface `outcome.denialRecovery.category` and `nextAction` in a later slice without changing the core denial-recovery contract.
