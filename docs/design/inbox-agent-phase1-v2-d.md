# Inbox Agent phase 1 V2-D: production restricted execution wiring

[English](inbox-agent-phase1-v2-d.md) | [简体中文](inbox-agent-phase1-v2-d.zh-CN.md)

## Goal and action capability boundary

V2-D connects the [V2-A](inbox-agent-phase1-v2-a.md)–[V2-C](inbox-agent-phase1-v2-c.md) restricted native thread stack to the default production daemon scheduler (`daemon-agent.ts` and `server.ts`) under strict fail-closed action gating:

- **`create_session` (enabled only when every hard condition holds):** `supports(workspaceId, 'create_session')` returns `true` only when all of the following are simultaneously true:
  1. Daemon and restricted runtime are open (not closing or sealed) and `serve.inboxAgent.mode !== 'off'`.
  2. `workspaceId` is authorized in `serve.inboxAgent.workspaceIds`, resolves to a local trusted, non-internal, non-SSH workspace runtime with `sessionRuntimeBaseDir`, an open generation guard, and (when managed) an active entry matching the same runtime and guard.
  3. `serve.inboxAgent.session.useWorktree === false` (the default `true` is rejected).
  4. `serve.inboxAgent.executionModelServiceId === undefined` (per-execution model override is not supported and never silently downgraded).
  5. A trusted external JavaScript CLI bundle resolves via `findCliEntryPath()` outside AOT mode (`aotBundleDir() === undefined`) and satisfies the shared `assertRestrictedThreadPaths()` checks (canonical realpath, regular JS file, outside `workspaceCwd`, canonical `runtimeBaseDir` and `stateDir` outside `workspaceCwd`, and `stateDir` mode with `!(mode & 0o077)`).
  6. The shared daemon `requestedSessionIdAdmission` coordinator is wired and `runtime.bridge.reservePrivateSession` is available.
  7. Pure user-level settings plus the frozen daemon environment resolve a valid inherited OpenAI-compatible model (below).
  8. Active plus in-flight private workers are strictly below `maxConcurrentThreads` (default `4`).
- **`dispatch_playbook` and `resume_session` (kept `false` in production):** Both stay unconditionally closed (`supports === false`) in production. Existing PR maintenance playbooks require local code/git/test tools whereas V2-A enforces a deny-all tool ceiling; S3/S6 requires `resume_session` to return a durable `turnId` whereas V2-C cold restore performs zero generation and S4 restricts `resume_session` to the developer session. Neither validation is relaxed, and ordinary ACP bridges are never exposed as restricted capabilities.

## Pure user-level inherited model resolution

`resolveInboxRestrictedModel(settings, env)` in `packages/cli/src/serve/inbox/restricted-runtime.ts` reads only `server.ts`'s `loadLiveSettings()` (`skipLoadEnvironment: true`, `skipWorkspaceSettings: true`, `workspaceTrusted: false`) and the frozen daemon environment (`deps.modelSelectionBaseEnv ?? daemonEnvAtBoot`). Project `.env`, `.qwen/settings.json`, and `process.env` are never consulted.

Resolution fails closed (`undefined`) unless every requirement is satisfied:

- Effective auth type (and `security.auth.enforcedType` when set) is `AuthType.USE_OPENAI` (OpenAI Chat Completions only; `openai-responses`, `wireApi: 'responses'`, `anthropic`, `gemini`, `vertex-ai`, `qwen-oauth`, and `qwen-subscription` are rejected).
- Model ID is non-empty, contains no control characters, and is not a non-chat/media/vision-only/voice-only/image-only/realtime-only model. Duplicate OpenAI-family provider IDs without an exact `model.baseUrl` disambiguator, or a mismatched `model.baseUrl`, are rejected without falling back to another endpoint.
- `baseUrl` has no whitespace, control characters, userinfo, query, or hash, and uses `https://` or `http://127.0.0.1` (matching `restricted-worker.ts`'s `assertBaseUrl`).
- `apiKey` is non-empty after trim and contains no control characters. When a matched provider declares `envKey`, only `env[envKey]` is accepted — never falling back to `OPENAI_API_KEY` or `security.auth.apiKey`.
- `contextWindowSize` is an explicit positive safe integer (`modelProvider.generationConfig.contextWindowSize` for provider-backed models; `settings.model.generationConfig.contextWindowSize` for non-provider models). Auto-detected `knownTokenLimit` guesses and `/props` or network probes are never used.

## Daemon-level restricted runtime governance

`packages/cli/src/serve/inbox/restricted-runtime.ts` reuses `assertRestrictedThreadPaths` and `connectRestrictedThread` from `restricted-thread.ts` without duplicating or weakening path, bridge, or worker verification:

- **Default production wiring:** `daemon-agent.ts` wires `createInboxRestrictedRuntime` into `createInboxRestrictedAdmission({ registry, stateDir, supportsCreate, createThread })` when `deps.adapters` is omitted (preserving explicit `adapters` injection for tests) and retains V2-B `createInboxRestrictedTurns(...).completedTurn` wiring into `createInboxPrEvidence`.
- **Server line-budget convergence:** `mountDaemonInboxAgent` in `daemon-agent.ts` encapsulates router creation, admission boot, and drain registration so `server.ts` passes `requestedSessionIdAdmission` and `userSettings: loadLiveSettings` while bringing its net line delta against the `main` baseline snapshot (`b9536f40d57d`) down to `+24` lines (`-5` against PR 6 `1b4d1bbc2a17`), within the `+30` ratchet limit.
- **Concurrency and idle reclamation:** Active and in-flight worker creation slots are atomically reserved before any async step against `maxConcurrentThreads`. Idle workers are closed after `idleTimeoutMs` (default `5` minutes), releasing the bridge reservation and removing the temporary `worker-*` `HOME` directory while preserving the session transcript and durable admission receipt. Busy workers are spared and rescheduled.
- **Authorization, revocation, and shutdown:** Pausing (`mode: 'off'`), revoking workspace authorization, enabling `useWorktree`, setting `executionModelServiceId`, untrusting or removing/closing a workspace generation, changing/invalidating the inherited model or key (tracked via a salted-free SHA-256 fingerprint without storing plaintext secrets), or stopping the daemon aborts in-flight worker handshakes via `AbortSignal` and gracefully closes all affected private workers before resolving.
- **Internal V2-E boundaries retained:** `restoreThread` and `runToolFreeTurn` remain internal runtime methods governed by the same concurrency, idle, authorization, and shutdown controls, without exposing `resume_session` or `dispatch_playbook` in `supports()`.

## Restart reconciliation and evidence refresh

- **Cold reconciliation for committed `create_session` receipts:** When `case-execution.ts` reconciles an unacknowledged `create_session` intent after a daemon restart (no live bridge owner, `owner.kind === 'not_found'`), a non-worktree intent with a durable committed receipt whose `boundSource` matches `(runtime, key, caseId, target)` is reconciled via `matchesColdRestrictedCreate(runtime, target, receipt.id)`. That helper verifies the bridge has no live or pending registration, both `active` and `archived` worktree session records are strictly `missing`, the active transcript is a non-symlink non-empty regular file owned by `runtime.workspaceCwd`, and its creation metadata records `sourceType === 'inbox-agent'`, `sourceId === receipt.id`, and no `parentSessionId`. Once acknowledged, the case binds `sessionId` and returns to `pending`, where `resolveInboxSession` sees the bound cold session (`resume_candidate`) and never offers or duplicates `create_session`.
- **Conservative failure handling:** Dangling `in_flight` claims (without committed `id`), corrupt receipts, tampered transcripts, worktree-bearing intents without a live owner, foreign owners, and `ambiguous`/`unavailable` owner states fail closed and keep the case in `awaiting_user` without replay.
- **Post-create evidence cooldown key:** `pr-evidence.ts` scopes the 5-minute read cooldown key by `created ? sessionId : undefined` so a case that just bound its single agent-created session can run its next decision round without waiting 5 minutes, while preserving the 5-minute cooldown for retries and redirects.
- **On-demand PR refresh event forwarding:** `refreshBoundSessionPr` / `refreshNow` in `session-pr-refresh.ts` forwards committed active-session PR snapshots to `observePrs` when the workspace generation is still open, matching periodic sweep visibility in `daemonInbox`.

## Verification and follow-up

- **Unit tests:** `restricted-runtime.test.ts` and `restricted-runtime.integration.test.ts` cover positive/negative model resolution, independent failure of every `supports` gate, concurrency limits, idle reclamation, in-flight abort, revocation/pause/shutdown, internal cold-restore/tool-free turn seams, restart reconciliation (committed vs dangling/tampered/foreign/ambiguous), default `daemon-agent.ts` wiring, and compatibility with existing manual/Autopilot APIs.
- **Bundled daemon HTTP E2E:** Verified against a freshly built `dist/cli.js` daemon with a blank temporary `QWEN_HOME`, random port, loopback model server, fake `gh`, and a temporary Git repo containing `SessionStart` hook and MCP counters plus decoy `QWEN.md`/`.env`: (a) default `useWorktree: true` denies `create_session`; (b) `useWorktree: false` + `allowCreate: true` + `strategy: new_per_case` forks a real private `--inbox-restricted-worker`, records `session_source` and durable receipt, binds the new `sessionId`, offers only `defer`/`escalate_human` on the next round, keeps hook/MCP counters at `0` with zero extra generation or `/props` probes, exits the worker on pause/stop, and does not duplicate creation after restart.
- **Next step (V2-E):** Introduce an explicit, audited, workspace-scoped tool allowlist or read-only inspection/analysis playbook contract (and/or explicit user-approved worktree isolation support) before opening `dispatch_playbook` or `resume_session` in production.
