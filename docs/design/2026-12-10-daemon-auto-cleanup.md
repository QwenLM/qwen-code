# Daemon Cleanup: Managed Update GC, Tool Results, Agent Worktrees

> Language: English | [简体中文](./2026-12-10-daemon-auto-cleanup.zh-CN.md)

## Background and Motivation

Long-running `qwen serve` daemons accumulate disk usage on surfaces that no background pass reclaimed:

1. **Unbounded managed npm update versions**: `~/.qwen/updates/npm/<launcherId>/versions/*` retains every downloaded release indefinitely, accumulating multiple gigabytes on daemons that auto-update frequently.
2. **Stale ephemeral agent worktrees**: the interactive sweep only runs during `Config.initialize()` on a 30-day cutoff, never periodically across trusted daemon workspaces.
3. **Expired tool-result payloads**: `~/.qwen/tmp/<projectHash>/tool-results/*` had no daemon-side reclamation.
4. **No pressure-driven reclamation**: `/daemon/status` already surfaces a hysteretic filesystem indicator (`runtime.diskSpace`, sampled by `disk-space-monitor.ts`, merged in #19842), but nothing turned that signal into cleanup.

### Relationship to the daemon housekeeping engine (#19848)

The session-scoped sweeps — `file-history`, session `debug` logs, `subagents`, empty `~/.qwen/projects/*`, and OpenAI logs — plus LRU idle-session eviction are owned by the daemon housekeeping engine that landed in #19848 (`packages/cli/src/serve/daemon-housekeeping.ts`, attached from `run-qwen-serve.ts`; see [its design](./2026-12-10-daemon-housekeeping-and-idle-eviction.md)). This change **does not duplicate them**: it adds the three categories that engine does not cover and the operator controls around them. The two controllers never sweep the same directory, and each keeps its own throttle marker.

## Scope and Non-Goals

### In Scope

- A cleanup controller (`packages/cli/src/serve/daemon-cleanup.ts`) running scheduled and disk-pressure-triggered passes over exactly three categories: `tool-results`, `updates`, `agent-worktrees`, with non-symlink-following byte measurement.
- Lock- and cross-process PID-lease-protected managed npm update version GC (`pruneManagedNpmUpdateVersions`).
- Process-global routes `GET /daemon/cleanup` and `POST /daemon/cleanup` (with `dryRun` preview and per-category filtering) and the CLI command `qwen daemon cleanup`.
- User/system-scoped settings under `serve.cleanup` (workspace settings cannot override daemon-wide policy; configuration read failures fail closed by disabling automatic deletion).
- Single-source shared defaults (`packages/serve/src/support/config/serve-cleanup-defaults.ts`) consumed by the settings schema, the cleanup controller, and managed update GC.
- Disk-pressure triggering that **reuses the shipped `disk-space-monitor.ts`** as the single `statfs` sampler and the single operator-facing disk indicator. No second sampler, status field, issue family, or Overview row is added.

### Non-Goals

- Any sweep already owned by the #19848 housekeeping engine (see above), including its live-session exclusion machinery.
- Automatic deletion of user conversation transcripts (`chats/*.jsonl`), user-named worktrees, or worktree snapshots.
- Idle worktree disposable-artifact stripping (`node_modules`/`dist`) and cold transcript compression.
- `ENOSPC` write-admission rejection at critical disk pressure.
- A configurable percent-used pressure ladder; the shipped monitor's hysteretic thresholds remain the single policy.

## Architecture and Key Decisions

### 1. Disk Pressure Trigger (single shipped sampler)

`disk-space-monitor.ts` (#19842) remains the only `statfs` sampler and the only disk status surface (`runtime.diskSpace`, `daemon_disk_low` / `daemon_disk_critical`). `registerDaemonControlRoutes` (`daemon-maintenance.ts`) polls `getDiskSpaceSnapshot()` on the monitor's cadence (`DISK_SPACE_SAMPLE_MS`) and feeds it to `cleanupController.notifyDiskPressure(snapshot)`. The controller triggers an immediate (forced) pass when the snapshot is `enabled` and its level is `warning` or `critical`, subject to the startup-delay window and a 30-minute cooldown. Because the trigger consumes the same snapshot the operator sees, the cleanup policy and the displayed verdict cannot disagree.

### 2. Managed npm Update Version GC and Cross-Process PID Leases

`pruneManagedNpmUpdateVersions` in `packages/cli/src/utils/managed-npm-update.ts` enforces fail-closed invariants:

- Always retains the version named by `active.json`, the pinned running version (`QWEN_CODE_MANAGED_NPM_PIN`), any version referenced by an active cross-process PID lease, the newest `keepVersions` semver versions (clamped to `>= 1`, default `2`), and any version directory modified within `minAgeMs` (default `24h`).
- Long-lived processes register atomic lease files under `<updateRoot>/<launcherId>/leases/<pid>[-<8hex>].json` recording version, PID, `pidNs`, and `procStart`, and remove their own lease on exit. Only a record proven stale in the same PID namespace and boot — process gone or start token changed — is reclaimable; foreign, missing, or unreadable identity keeps protecting its version. A bare PID filename is reused only when the writer's identity matches; otherwise a random 8-hex suffix avoids overwriting it. Publication uses an atomic same-directory hard link, falling back to atomic exclusive `writeFile` (`wx`) where hard links are unsupported (`EPERM`/`EOPNOTSUPP`/`ENOTSUP`/`ENOSYS`/`EXDEV`), and removes a partially written target if the fallback fails mid-write. Publication and candidate deletion serialize on a per-version lock (`leases/.prune-<version>`), re-checking the observed directory identity before publication and re-reading `active.json` and leases before removal. Stale `leases/.tmp-<pid>-<8hex>` files older than 5 minutes are reaped on non-dry-run sweeps.
- Shares the `proper-lockfile` lock on `active.json` with `activateManagedNpmUpdate`. Contention (`ELOCKED`), unreadable `active.json`/leases, or a compromised lock aborts affected removals and reports `incomplete: true`. **Any** per-item failure — a launcher whose root or `versions` directory cannot be examined, or a version, staging directory, or temporary activation payload that could not be inspected or removed — likewise reports `incomplete: true` (`managed_updates_unreadable` for an unexamined launcher, `managed_updates_removal_failed` for a removal failure), so a partial sweep is retried on the next tick instead of sealed by the marker for a full interval. A vanished launcher or `versions` directory (`ENOENT`) remains an ordinary skip.
- Verifies `realpath` containment under `updateRoot`, `versionsDir`, and `leasesDir` before every removal, and refuses a `leases/` entry that is not a real directory. Every prepared staging directory carries a `.qwen-owner.json` creator manifest (version, PID, `pidNs`, `procStart`); immediate reclamation requires that creator to prove stale in the reader's namespace/boot with matching filename PID and version. Unproven staging directories and temporary activation payloads (`active.json.<pid>[-<8hex>]`), including previous-boot, foreign-namespace, and legacy pre-owner artifacts, stay protected while fresh and are reclaimed past `max(minAgeMs, 24h)`. Activation payloads carry the writer's identity only during the temporary stage and are rewritten to the original four-field payload before promotion, so the final `active.json` format is unchanged.

### 3. Cleanup Controller & Trust Boundaries

`createDaemonCleanupController` runs inside `registerDaemonControlRoutes` (skipped in the `hosted-harness` profile):

- Reads `serve.cleanup` via `loadSettings(primaryWorkspace, { skipLoadEnvironment: true, skipWorkspaceSettings: true })` so untrusted workspace settings cannot alter daemon-wide policy. If settings cannot be loaded or parsed, `resolveDaemonCleanupSettings` fails closed with `enabled: false`.
- `intervalHours` must be an integer in `[1, 596]`; `keepUpdateVersions` and `staleAgentWorktreeDays` must be integers `>= 1`. Anything else — fractional, out of range, or non-numeric — falls back to the built-in default. 596 is the largest whole hour whose derived `intervalMs` stays below the Node 32-bit timer maximum (`2_147_483_647`), so a configured interval can never become a 1 ms busy loop. An out-of-range value now falls back to the default where it previously clamped to that maximum (~24.8 days), so an operator who used a very large value to approximate "effectively never" gets the default 6-hour cadence instead. The accepted range is enumerated in the settings suite to show no post-hoc clamp is needed.
- Scheduled passes re-arm with `setTimeout` **from each pass's completion**, so the next pass lands a full interval after the previous one finished; a fixed period equal to the throttle freshness window would otherwise skip every tick right after a completed pass. The re-arm test pins both a lower and an upper bound on that gap plus a bound on settings reads, so a busy retry loop cannot pass as the shipped shape.
- `tool-results` is runtime-base scoped: every distinct workspace runtime root (`advanced.runtimeOutputDir` / `QWEN_RUNTIME_DIR`) plus the daemon's own base is swept on a fixed 24-hour cutoff. A non-`ENOENT` failure anywhere in the scan — the root, a project directory, or a `tool-results`/legacy-output subtree — increments `errors` and marks the category `enumeration_incomplete`. The category is also incomplete when deletions fail inside a readable subtree, because `completed` only describes the root scan. Only direct file children of `tool-results/` are reclaimed; nested directories are left alone, matching the flat layout every current writer uses.
- `agent-worktrees` runs only on **trusted** workspaces, resolves each workspace's `worktree.root` through the runtime-scoped reader, and passes `protectedWorkspaceCwds` (every registered workspace root, including non-`active` entries, resolved via `realpath`) so a live workspace inside a worktree is never reclaimed while its stale siblings still are. It applies `serve.cleanup.staleAgentWorktreeDays` (default **7 days**, independent of the interactive 30-day cutoff) and preserves the existing fail-closed dirty/unmerged-commit guards. An unusable `worktree.root` rejected by the runtime-scoped reader refuses that workspace's sweep and counts as `errors`, so the pass is not certified. The sweeper reports `completed: false` when it could not enumerate at all — an invalid root value, unsafe containment, or an unreadable worktrees directory — which is otherwise byte-identical to the common "never used worktrees" result; the controller turns that flag (and any thrown failure) into `errors` plus `skipped: enumeration_incomplete`, so a silent enumeration failure never certifies the pass or stamps the marker.
- Cross-process throttling uses a per-daemon `.daemon-cleanup-<workspaceHash>` marker via `runThrottledOnce` (default every 6h after a 60s boot delay). Keying by the bound primary workspace keeps two daemons sharing one `$QWEN_HOME` from starving each other, while processes of the same daemon share the key and its single-flight. A pass that skipped any category does **not** stamp the marker (both the throttled and forced branches), so skipped work is retried on the next tick. Manual runs and pressure triggers execute immediately with single-flight mutual exclusion (`DaemonCleanupInProgressError`); dry-run previews stay available during a mutating pass.
- Stops cleanly via `serveAppLifecycle.addAppDrain`, which also releases the process's managed version lease.

### 4. Operational Route & CLI Command

- **Route ownership**: `GET /daemon/cleanup` and `POST /daemon/cleanup` are **process-global**, gated to the primary listener and runtime credential via the shared `createPrimaryRuntimeCredentialGate` helper (matching `/daemon/update`), with `mutate({ strict: true })` on `POST`. The `hosted-harness` profile registers update/status routes only.
- `POST /daemon/cleanup` strictly validates `{ dryRun?: boolean; categories?: DaemonCleanupCategory[] }` (`400` on non-object bodies, unknown keys/categories, or an empty array; `415` on unparsed non-JSON bodies; `409 cleanup_in_progress` on concurrent mutating runs). Responses carry `cleanup` (the report) and `cleanupStatus` (the controller snapshot); disk readings stay on `/daemon/status` (`runtime.diskSpace`), whose ready-runtime projection adds `runtime.cleanup`.
- `qwen daemon cleanup [--port <n>] [--dry-run] [--category <name>...] [--json]` discovers the local target, surfaces unreadable discovery records, probes listener liveness before contacting the endpoint (reporting discovery-record and token-sidecar removal failures independently), uses an explicit undici dispatcher whose `headersTimeout`/`bodyTimeout` exceed the 10-minute client abort deadline, and only sends the ambient `QWEN_SERVER_TOKEN` (or a persisted sidecar token) to an `auth: 'bearer'` record whose listener identity is verified. Daemon-reported fields are validated before use, strings and paths are sanitized before printing, and `totalErrors > 0` exits `1` in both human and `--json` modes. A category argument yielding no valid names is rejected before discovery and never becomes a full destructive sweep.

## Acceptance Criteria

1. The cleanup controller owns exactly `tool-results`, `updates`, and `agent-worktrees`; no directory it sweeps is also swept by the #19848 housekeeping engine.
2. Scheduled and pressure-triggered passes reclaim expired tool results, unreferenced managed releases, and stale clean agent worktrees while protecting active/pinned/recent releases, leases whose staleness cannot be proven, registered workspace roots, and untrusted workspaces; settings read failures disable automatic deletion; a skipped-category pass never stamps the throttle marker.
3. `POST /daemon/cleanup` with `dryRun: true` reports accurate counts and reclaimable bytes without deleting files or mutating `lastRun`, and remains available while a mutating pass is in flight.
4. `qwen daemon cleanup` works against authenticated and open local daemons, refuses to transmit tokens to unverified listeners or `auth: 'none'` records, reports stale/unreachable targets, and sanitizes daemon-reported output.
5. All touched packages build, typecheck, pass `check-serve-boundary.mjs` and the serve fast-path bundle closure check, stay within `ts-file-size-ratchet.json` ceilings, and pass collocated unit tests.
