# Decompose `packages/cli/src/serve/routes/session.ts` into Domain Route Modules

[English](2026-12-13-split-serve-session-routes.md) | [简体中文](2026-12-13-split-serve-session-routes.zh-CN.md)

## Status and scope

- Status: In progress — **PR 1** (worktree ownership, worktree handoff, transcript/export routes, shared helper foundation, and route-table parity guard) implemented; **PR 2–5** planned as follow-up extractions.
- Date: 2026-12-13
- Baseline: `origin/main` `afe17c296f96` (`packages/cli/src/serve/routes/session.ts` at 14,180 lines). The split was first authored against `ab4b5d675d7d` and re-derived from main's content on each sync.
- Scope: `packages/cli/src/serve/routes/session.ts` and new internal domain route modules under `packages/cli/src/serve/routes/session/`.

## Problem

`packages/cli/src/serve/routes/session.ts` is a 14,180-line production module, far above the file-size guard's 5,000-line hard limit and 2,000-line soft target. Although 18 small helper/sub-route files (non-test `session-*.ts` under `packages/cli/src/serve/routes/`, counted at the baseline above) have been extracted over time, `registerSessionRoutes()` still spans ~13,490 lines in a single function registering 132 Express routes (including nested sub-registrars) alongside ~2,000 lines of closure helpers.

Because every session-related daemon PR touches this file, routine bugfixes and features keep growing it. Under the static-manifest guard that governed this work when it started, ceilings only moved downward, so unrelated PRs repeatedly hit the gate in `Lint & Static` and forced emergency piecemeal extractions (such as `#20305` and the follow-up import fix `#20290`). Upstream has since replaced that manifest with a diff-scoped guard (`#20461`), which budgets per-PR growth instead; the structural problem this design addresses is unchanged.

At the same time, `packages/cli/src/serve/server.ts` is itself a 4,961-line module at the declared baseline, just under the 5,000-line hard limit when counted there, so it cannot absorb the registrations either. The prohibition on moving them up is recorded at the registration site in `routes/session.ts`, above the `registerSessionTitleSuggestionRoutes` call; `server.ts` states the complementary rule that it stays the assembly point for middleware order.

## Goals and non-goals

Goals:

- Break `registerSessionRoutes()` into cohesive, domain-scoped modules under `packages/cli/src/serve/routes/session/` so every resulting module stays well below 1,500 lines — under the guard's 2,000-line soft target, not merely its 5,000-line hard limit.
- Preserve `packages/cli/src/serve/routes/session.ts` as a thin compatibility facade keeping the exact `registerSessionRoutes(app, deps)` signature, return value (`{ resolveSubagentSessionRuntime }`), and testing exports (`workspaceTranscriptCursorExceedsLimitForTesting`, `serializeWorkspaceTranscriptResponseForTesting`), requiring zero edits to `packages/cli/src/serve/server.ts` or existing route-integration tests.
- Keep behavior, HTTP status/error contracts, route ownership/trust enforcement, middleware (`mutate` / `mutate({ strict: true })`), and Express route registration order 100% identical.
- Land the decomposition in small, zero-behavior-change PRs to minimize merge-queue conflicts and avoid losing concurrent upstream edits to `routes/session.ts`.

Non-goals:

- Changing any REST endpoint contract, status code, error code, ownership policy, or payload schema.
- Refactoring `packages/cli/src/acp-integration/session/Session.ts` (tracked separately).
- Moving route registrations into `packages/cli/src/serve/server.ts`.

## Design

### Closure state ownership audit

An AST dependency audit of `registerSessionRoutes()` shows that only 9 stateful closure structures exist across the entire file, and 7 of them are strictly private to a single domain and can move completely inside their owning module:

| Closure state                                                                                           | Consumers                                                             | Ownership                                                |
| ------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- | -------------------------------------------------------- |
| `transcriptCursorMasterKey`, `transcriptCursorCodecs`, `transcriptCursorCodecByRuntime`                 | Transcript / tool-calls / turn-index / turn-hooks routes              | Private to `session/transcript-routes.ts`                |
| `workspaceArtifactCaches` / `artifactCache`                                                             | Artifact library routes                                               | Private to future `session/artifact-routes.ts`           |
| `skillPreparations`                                                                                     | `POST /session/:id/prompt`                                            | Private to future `session/prompt-attachment-routes.ts`  |
| `restartRecoveryCache`, `recoveryContinueFailureCache` (both drained by the shared `addAppDrain`)       | `POST /sessions/recovery`, `POST /sessions/recovery/continue`         | Private to future `session/discovery-recovery-routes.ts` |
| `btwStreams`                                                                                            | BTW stream routes                                                     | Private to future `session/turn-control-routes.ts`       |
| `prepareLiveStateCatalogReconcile` (`createLiveStateCatalogReconciler`)                                 | Live-state routes via `readWorkspaceLiveState`                        | Private to future `session/discovery-recovery-routes.ts` |
| `requestedSessionIdAdmission`                                                                           | `POST /session`, `/session/:id/branch`, `/sessions/recovery/continue` | Shared dependency                                        |
| `activeBranchSessions`, `inFlightBranchWorkspaces`, `clearBranchSessionEntry`, `rollbackBranchCreation` | `POST /session` (write/rollback) and `move`/`delete` (cleanup)        | Shared branch-session tracker                            |

Only one cross-domain handler delegation exists: `POST /session/:id/worktree-restore` delegates its final load step to `restoreSessionHandler('load', fields, worktreeRestoreHandoff)(req, res)`. Passing `restoreSessionHandler` explicitly into the worktree ownership registrar avoids circular dependencies.

### Target module layout

All extracted internal modules live under `packages/cli/src/serve/routes/session/` (`kebab-case.ts`, ESM with `.js` import specifiers, direct core subpath imports; scored by the diff-scoped `scripts/ts-file-size-ratchet.mjs`):

1. **PR 1 (implemented in this change)**:
   - `session/shared.ts`: pure helpers shared by two or more modules (`isValidGitBranchName`, `isSessionNotFoundError`, `sendConversationRuntimeError`) and shared multi-consumer callback types (`CaptureRuntimeGenerationAssertion`, `ResolveRuntimeForSessionRestore`, `RunOwnerRuntimeActivity`).
   - `session/worktree-ownership-routes.ts`: `createWorktreeOwnershipTargetResolver` plus `POST /session/:id/worktree-reset`, `POST /session/:id/worktree-restore`, and `POST /session/:id/worktree-branch`.
   - `session/worktree-handoff-routes.ts`: `POST /session/:id/worktree-handoff` and its `HANDOFF_RESTORE_NOTE_*` constants (imports `createWorktreeOwnershipTargetResolver` directly from `worktree-ownership-routes.ts`).
   - `session/transcript-routes.ts`: private cursor-codec cache, `redactSdkSurfaceEvent`, `readDaemonLocalTranscriptPage`, `handleSessionExport`, `workspaceTranscriptCursorExceedsLimit`, nested `registerAgentTranscriptRoute`, and 11 routes (3 export, 2 transcript, 1 agent-transcript, 1 tool-calls, 2 turn-hooks, 2 turn-index). It consumes the shared `withRequestAbortSignal` from `server/request-helpers.ts` rather than defining its own.
   - `packages/cli/src/serve/routes/session-route-table.test.ts`: golden registration guard asserting all 135 routes in exact order, handler count, `mutate` mode (`none` / `default` / `strict`), the chain of handler names, and that every `mutate` guard is the first handler.

2. **PR 2 (planned)**: `session/topology-routes.ts` (`move`, `subagents`, `branch`, `side-task`, `fork`, `sub-sessions`, `cd`, `retirements`) and `session/discovery-recovery-routes.ts` (`sessions`, `sessions/search`, `live-state`, `sessions/recovery`, `recovery/continue`, `session-info` with private `restartRecoveryCache`, `recoveryContinueFailureCache`, and `prepareLiveStateCatalogReconcile`).
3. **PR 3 (planned)**: `session/prompt-attachment-routes.ts` (`attachment-uploads`, `attachments`, `prompt`, `generate`, `heartbeat`, `detach`, `cancel` with private `skillPreparations`), `session/artifact-routes.ts` (`artifact-library`, `/session/:id/artifacts/*` with private `workspaceArtifactCaches`), and `session/inspection-routes.ts` (`status`, `context`, `context-usage`, `stats`, `supported-commands`, `tasks`, `agents`, `agent-trace`, `saved-workflows`, `lsp`, `mcp-app`, `generated-ui`, `resources`, `hooks`, `sources`, `goal`, `continue`).
4. **PR 4 (planned)**: `session/organization-batch-routes.ts` (`DELETE /session/:id`, batch `delete`/`archive`/`unarchive`, `metadata`, `organization`, `session-groups`) and `session/turn-control-routes.ts` (`model`, `feedback`, `config-option`, `recap`, `mod-row`, `btw` with private `btwStreams`, `mid-turn-messages`, `pending-prompts`, `turns/current`, `turns/:promptId`, `shell`, `message-groups`, `messages/delete`, `rewind`, `approval-mode`, `language`).
5. **PR 5 (planned)**: extract shared runtime/ownership resolvers (`session/runtime-resolvers.ts`) and `session/lifecycle-routes.ts` (`POST /session`, `/load`, `/resume`), shrinking `routes/session.ts` to a ~150-line facade, well under the guard's soft target.

### Route ownership and ordering invariants

- Every extracted route continues to run through the exact ownership/trust resolvers defined by `registerSessionRoutes` (`resolveRuntimeForSessionRestore`, `runOwnerRuntimeActivity`, `resolveQualifiedSessionTarget`, `resolveQualifiedSessionRuntime`, `resolveTranscriptSessionRuntime`, `captureRuntimeGenerationAssertion`), never introducing bare `workspaceRegistry` lookups or primary-runtime fallbacks.
- Each sub-registrar is invoked at the exact line position previously occupied by its inline routes inside `registerSessionRoutes`, preserving the registration order verbatim (the 132 routes present at the baseline, plus routes main adds later in their own positions — currently the three PR action routes from `#20346`, for 135 total; including order-sensitive pairs such as `GET /session/:id/turns/current` before `GET /session/:id/turns/:promptId`).
- Each sub-registrar takes a narrow dependency interface containing only the fields it actually reads (no speculative or dead options).

## Constraints and risks

- **Merge-conflict fidelity**: while `routes/session.ts` is being decomposed across PR 1–5, concurrent PRs may edit lines being moved. Keeping each PR strictly move-only (no logic edits mixed in) and splitting by cohesive domains minimizes overlap; a conflict resolution still has to port main's edit into the extracted module and is verified by `npm run build && npm run typecheck`, the route-table guard (which pins handler names, not bodies), and a textual comparison of the ported block against main's original.
- **Explicit type annotations on extracted functions**: extracting typed closures across module boundaries can drop inferred return/parameter types (`TS7022` / implicit `any`). Every extracted function keeps explicit TypeScript signatures, verified via `npm run build && npm run typecheck`.
- **Import cleanup without missing symbols**: removing moved blocks from `routes/session.ts` must never drop an import still referenced by remaining routes (as happened in `#20290`). Full workspace `build` and `typecheck` catch any missing symbol immediately.

## Verification and acceptance criteria

For PR 1 (and repeated for each follow-up PR):

1. `packages/cli/src/serve/routes/session-route-table.test.ts` passes. It reads the Express router stack (not wrapped `app.<verb>` calls), so it observes every registration shape, and pins the 135 `(method, path, handlers, mutate, chain)` tuples in order, one terminal handler per route, every `mutate` guard registered first, and both `*ForTesting` exports. Guard position is asserted separately from guard presence because wrappers such as `withOwnerMutableSession` return a two-arg handler that never calls `next()`: a guard moved behind one never runs, yet leaves the first four columns unchanged. The `chain` column is the `|`-joined `Function.name` of every handler in the route (`<anon>` for unnamed ones), so a same-arity middleware substitution is caught too: the two owner scopes return identically shaped handlers but differ in archive coordination and the generation guard, so both are named at construction (`ownerMutableHandler`, `ownerReadHandler`) and a swap between them changes the row. Renaming or replacing an unnamed inline handler is still outside its reach. The fixture's provenance is recorded in the test file: it was first derived from the pre-split monolith at `ab4b5d675d7d`, and after each main sync it is re-derived from the router stack and extended only by routes main added after that baseline (currently `turn-chapter-title` plus the three PR action routes from `#20346` — `update-branch`, `blocking-reviews`, `reviews/:reviewId/dismiss` — bringing the table to 135). It therefore matches the pre-split table _on the routes that existed at the baseline_, not row-for-row — `turn-chapter-title` does not exist at `ab4b5d675d7d`. A green run thereafter proves head == fixture; it does not re-derive the base on every run.
2. Existing route suites pass without modification: `packages/cli/src/serve/routes/session-worktree-reset.test.ts`, `packages/cli/src/serve/routes/session-worktree-restore.test.ts`, `packages/cli/src/serve/routes/session-worktree-branch.test.ts`, `packages/cli/src/serve/routes/session-worktree-handoff.test.ts`, `packages/cli/src/serve/routes/session-worktree-custom-root.test.ts`, `packages/cli/src/serve/routes/session-persisted-index-trust.test.ts`, `packages/cli/src/serve/routes/session-pr-refresh-route.test.ts`, `packages/cli/src/serve/routes/session-telemetry.test.ts`, `packages/cli/src/serve/multi-workspace-sessions.test.ts`, `packages/cli/src/serve/server/session-list-worktree-workspace.test.ts`, and `packages/cli/src/serve/server/telemetry-catalog.test.ts`.
3. `npm run build && npm run typecheck` passes cleanly across all workspace packages.
4. `node scripts/ts-file-size-ratchet.mjs --base origin/main --head HEAD` and `npx vitest run --config ./scripts/tests/vitest.config.ts scripts/tests/ts-file-size-ratchet.test.js` pass. The guard is diff-scoped (`#20461` removed the static manifest), so it scores this PR's own delta: the session route module shrinks and every new module stays under 1,500 lines. Passing the base explicitly matters, and not for the reason one might assume: with neither `--base` nor `BASE_SHA` the guard computes no merge-base at all — it falls back to diffing the working tree against `HEAD` plus untracked files, so a clean checkout measures **zero** files and reports success while every pushed commit on the branch goes uninspected. Pass `--base origin/main` so the run scores this branch's own commits.
5. ESLint and Prettier pass on all added and modified files.
