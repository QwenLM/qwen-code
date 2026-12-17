[English](2026-12-15-sub-session-safe-worktree-follow-up.md) | [简体中文](2026-12-15-sub-session-safe-worktree-follow-up.zh-CN.md)

# Safe recovery and follow-up for existing local worktree sub-sessions

Status: implemented locally; unit verification, build, typecheck and isolated real-daemon verification recorded below.

## Problem

In qwen-code 0.30.0, following up an existing local sub-session that owns a worktree succeeds while the session is live in the bridge, but fails after the session goes cold (for example after idle reaping or a daemon restart). The follow-up path observed a valid worktree sidecar and refused with `Open the destination worktree session before sending a follow-up.` instead of restoring the session. The reported workload saw 2 refusals in 7 follow-ups to existing worktree sub-sessions. The refusal also left no actionable reason and forced the caller to open the destination session manually before retrying.

## Scope

Support safe recovery and follow-up for existing local worktree sub-sessions whose session and worktree sidecar already exist in the caller's workspace. Reuse the normal open/restore validation pipeline: restore admission, archive coordination, worktree ownership lock, sidecar validation, workspace/root containment, ownership marker checks, relocation, and failure cleanup. Restore under the original session identity, original workspace, and original valid worktree before dispatching the follow-up prompt.

Keep existing live-session follow-ups unchanged. Verify permission, workspace trust, ownership/lineage, approval-mode compatibility, and concurrency deduplication. Refuse archived, missing, invalid, retained-snapshot, superseded, out-of-root, ambiguous, untrusted, or otherwise uncertain states with an actionable message. Never recreate a missing worktree or fall back to dispatching the follow-up in the main workspace checkout.

Out of scope: S1 sent-mode timeout/status separation, S2 task-registry persistence, S3 delivery summaries, S7 fleet overview, remote-daemon protocol changes, and new worktree creation. Do not restart shared daemons or change unrelated sessions.

## Design

The sub-session launcher gains an optional `restoreColdWorktreeSession` dependency. Daemon wiring supplies it for the primary, secondary, and dynamic workspace runtimes through `createSubSessionWorktreeRestorer`, which binds the selected runtime, its archive coordinator, the daemon's requested-session-id admission, and the runtime generation guard. Unit harnesses that do not wire a daemon runtime keep the fail-closed behavior.

When `resumeExistingSession` finds a cold target with a valid worktree sidecar, it no longer unconditionally refuses. It first rejects sidecar changes during preparation, invalid sidecars, ambiguous sidecar entries that name different worktrees, retained snapshots (`worktreeRemoved`), superseded sessions (`supersededBy`), and untrusted workspaces, each with a specific refusal. Archived and active/archived-conflict local sessions are also reported explicitly instead of the generic missing-session error. It then calls `restoreColdWorktreeSession` with the normalized session id and the launcher's bound workspace.

The daemon callback calls the new `restoreSessionForFollowUp` helper, which delegates to `restoreSessionCore` with `action: 'resume'`. That reuses the normal restore path: requested-session-id admission, archive coordinator shared lock, `resolveSessionIdForRestore` / `assertSessionRestorable`, creation-metadata lineage, strict worktree sidecar validation under the worktree ownership lock, workspace and original-cwd checks, managed-root containment, ownership marker verification, cwd relocation and `setSessionWorktree`, plus failure cleanup. `restoreSessionCore` gains an explicit `suppressWorktreeContextRestore` option used by this helper so the daemon strict reconcile is the only sidecar/marker writer: a missing checkout, invalid marker, or tampered sidecar is refused without being healed or cleared by the child. This preserves evidence and prevents a later retry from silently resuming in the main workspace. Automatic work remains deferred until cwd restoration completes via the existing restore flags.

After restore, the launcher keeps its target-readiness assertion before dispatch. It verifies the restored session id is the requested identity, the sidecar is unchanged, the persisted worktree path resolves to one canonical root, and the bridge's effective cwd is inside that worktree. The existing approval-mode check reads the restored session's mode and refuses incompatible local tool follow-ups. The follow-up client attached during restore is released by the existing cleanup paths. Live targets keep the warm attach path unchanged.

Refusals are plain errors with actionable text and do not dispatch a prompt. Worktree failures state that the checkout was not recreated and the follow-up was not sent to the main workspace. Typed restore failures (archived, conflict, superseded, retained snapshot, missing marker, interrupted reset, admission conflict, invalid worktree root, missing checkout, containment, workspace mismatch, relocation) are mapped to readable messages naming the next action. The mapping switches on the stable error `name`, not the message text: upstream typed the worktree integrity failures and reworded their messages to embed the session id and a safe path, so keying on the name keeps the actionable follow-up messages intact across such rewording. A focused regression pins the name-based mapping against a reworded message.

Concurrency deduplication comes from the normal restore pipeline: the requested-session-id admission tracks same-bridge pending restores, the archive coordinator serializes against archive/unarchive operations, the worktree ownership lock serializes strict restore/reset/cleanup on the checkout, and the bridge coalesces concurrent cold restores of the same session. Concurrent follow-ups therefore converge on one restored live session instead of forking or duplicating worktrees.

## Risks and limits

- A failed restore of a strict worktree session can leave a restored live entry in the bridge until idle reaping; it is not handed to the prompt path because target readiness still fails, but the entry may be visible to session listings briefly.
- Follow-up-triggered restore uses the daemon restore pipeline without a client-disconnect cancellation predicate, so once started it runs to completion before dispatch or refusal.
- Legacy sidecars without `workspaceCwd` retain the lock-free legacy behavior of normal restore; strict sidecars verify recorded workspace and ownership.
- The cold follow-up recorded-cwd guard distinguishes readable, definitively absent, and unreadable/invalid cwd evidence: unreadable or invalid cwd sidecars and transcript heads fail closed with an actionable refusal, and only a definitively absent cwd sidecar and transcript (legacy records with no cwd evidence) falls through to ordinary resume.
- Workspaces already untrusted or with invalid `worktree.root` keep failing closed.
- The change does not hot-patch installed daemons, does not alter remote daemon protocol, and does not cover Windows/macOS unit jobs that CI skips in the PR phase.
- Real-environment verification uses an isolated daemon and local stub provider; it does not certify a release or an external provider.

## Validation and acceptance

Acceptance criteria:

- A cold local worktree sub-session with a valid sidecar, existing checkout, matching ownership marker and trusted workspace restores through the normal restore pipeline and dispatches the follow-up in its original session, workspace and worktree without changing the sidecar or marker.
- Live worktree follow-ups, approval-mode checks, self-follow-up refusal, consensus permission policy, and linked-caller ownership checks do not regress.
- Missing checkout, missing/wrong ownership marker, sidecar outside managed roots, retained snapshot, superseded session, archived session, ambiguous sidecar entries, and untrusted workspace refuse before dispatch with actionable messages; no prompt reaches the main workspace and no worktree is recreated.
- Restore failures clean up the restored session/client and preserve the sidecar; concurrent follow-ups to one cold worktree session converge on one restored session.
- Focused unit tests, affected-suite tests, build, typecheck, two clean self-audit passes, and isolated real-daemon evidence pass locally.

Local verification results (2026-12-15):

- Focused S4 unit tests: `packages/cli/src/serve/create-sub-session.worktree-recovery.test.ts` covers cold restore in the original session/workspace/worktree, sidecar/marker preservation, missing checkout (no recreation), missing/wrong ownership marker, out-of-root checkout, retained snapshot, superseded session, archived session, untrusted workspace, approval-mode compatibility, ambiguous sidecars, and restore admission; `packages/cli/src/serve/server/session-restore.test.ts` covers suppressed child worktree context restore.
- Affected suites: 7 test files, 415 tests passed (`create-sub-session.test.ts`, `create-sub-session.worktree-recovery.test.ts`, `create-sub-session.worktree.test.ts`, `create-sub-session.linked-followup.test.ts`, `server/session-restore.test.ts`, `routes/session-worktree-restore.test.ts`, `fast-path.test.ts`).
- Typecheck: `packages/cli` `npx tsc --noEmit` and repository-wide `npm run typecheck` passed; targeted Prettier and ESLint checks passed.
- Build: repository-wide `npm run build` hit the local 600s foreground timeout under host load after building most packages; the affected workspace packages (`web-shell`, `web-templates`, core dependencies) and the CLI package were built individually, and CLI `dist/` was rebuilt from the final sources.
- Isolated real-daemon verification (`.qwen/e2e-tests/ss-s4-real-rig.ts`, isolated `HOME`/`QWEN_HOME`/workspace, loopback fake OpenAI provider, real CLI `serve`): active follow-up ran in the worktree; cold follow-up restored the same session and dispatched with transcript cwd in the original worktree while sidecar and marker hashes stayed unchanged and the main checkout stayed clean; marker mismatch, retained snapshot, superseded, and missing-checkout refusals produced actionable messages with no child model prompt and no worktree recreation; two concurrent cold follow-ups returned `202` with the same restored session id and both transcripts recorded the worktree cwd. The final sanitized evidence copy was retained locally at `/tmp/ss-s4-evidence-aaxPnv/sanitized/`.
- Not covered by isolated real-daemon rig: archived and untrusted real-daemon arms (covered by unit/integration wiring tests), macOS/Windows unit jobs skipped by PR CI, remote linked-daemon follow-up with a cold worktree target, and external model providers.
