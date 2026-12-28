# Desktop System Tray Real-Time Task Center & Lifecycle Protection Gates

[English](desktop-tray-task-center.md) | [简体中文](desktop-tray-task-center.zh-CN.md)

## Goal

Turn Qwen Code Desktop into a resident menu bar / system tray companion that keeps local daemon status and active tasks visible at a glance, lets users jump directly to any active or recent session from the tray, and protects in-flight turns from silent interruption during updates, app quit, or manual daemon stops.

## Non-Goals

- Adding new daemon HTTP routes or modifying `packages/serve/src/daemon-status-health.ts` or `packages/serve/src/routes/health.ts` when existing read-only routes already expose the required signals.
- Replacing the Web Shell UI or adding a custom popup webview window for the tray (native OS tray menus keep memory overhead and cross-platform complexity minimal).
- Supporting remote daemons in the tray task center; scope is strictly the Desktop-managed local bundled `qwen serve` daemon.

## Architecture

### 1. Reused Read-Only Daemon Endpoints

The Desktop Rust shell polls the bundled loopback daemon using its existing bearer token (`Authorization: Bearer <token>`):

- `GET /health?deep=true` — reads daemon readiness, `activePrompts`, `activeWork`, `activeWorkReporting`, `activeWorkStaleMs`, `pendingPermissions`, `sessions`, `channelAlive`, and `status`/`reason` (including readable HTTP 503 `degraded` payloads).
- `POST /sessions/catalog` with `{"workspaces":"all","options":{"sortBy":"recencyAt","archiveState":"active","size":100}}` — fetches active and recently updated sessions across all registered workspaces with `sessionId`, `workspaceCwd`, `displayName`, `hasActivePrompt`, `pendingPromptCount`, `hasRunningBackgroundTasks`, `activeWorkState`, `isWaitingForPermission`, `isWaitingForUserQuestion`, `hasTurnError`, and recency timestamps. When a workspace response carries `nextCursor`, Desktop follows per-workspace cursor pages (up to 5 pages / 500 rows per workspace) within one shared 8s catalog budget. Remaining pagination beyond the cap, workspace `error`, `liveMergeFailed`, `truncated`, or a malformed response missing the `workspaces` array marks the probe incomplete instead of silently treating missing rows as idle.

No CLI server changes are required.

### 2. System Tray / Menu Bar (`packages/desktop/src-tauri/src/tray.rs`)

Enable Tauri's `tray-icon` feature in `Cargo.toml` and initialize a native tray icon during `setup_app` using the bundled app icon. Tray initialization failures (for example headless Linux environments without an indicator host, or Linux missing `libayatana-appindicator3`/`libappindicator3` whose loader panics) are caught, logged, and degraded gracefully without blocking app startup.

#### Status Representation

- **Running · Active**: header `Daemon: Running · N active task(s)`, tooltip `Qwen Code — Running · N active task(s)`, macOS menu bar title `N`.
- **Running · Activity Unknown**: daemon answered but activity reporting is degraded/incomplete; header `Daemon: Running · activity unknown`, tooltip `Qwen Code — Running · activity unknown`, macOS menu bar title `?`. New Session remains enabled, and the menu shows any known active rows/overflow.
- **Running · Idle**: header `Daemon: Idle`, tooltip `Qwen Code — Idle`, macOS menu bar title cleared.
- **Starting**: header `Daemon: Starting…`, tooltip `Qwen Code — Starting daemon…`, macOS menu bar title `…`.
- **Stopped**: header `Daemon: Stopped`, tooltip `Qwen Code — Daemon stopped`, macOS menu bar title cleared. When the last start failed, the tooltip includes `Qwen Code — Stopped (<error>)` and the menu adds a second disabled `tray:status-error` row with the truncated error. A verified tray Stop navigates the main window to the bootstrap `stopped` screen (`Local daemon stopped`) with a live Retry control, making Retry the recovery path after a manual stop.

#### Dynamic Menu Layout

1. Disabled status header (`Daemon: …`).
2. Separator.
3. **Active Tasks** section (when active sessions exist or the active count has overflow, capped at 5 items, with an overflow summary item `… and M more active` rendered even when the visible active list is empty because only health counters were available). Waiting-for-input sessions sort ahead of active prompts and background/unknown work before the cap is applied, then by recency. Each item is prefixed with a compact status symbol (`◆` waiting for permission/question, `●` running prompt, background work, or unknown activity with suffix `(unknown)`), safely truncated to 44 Unicode scalar values, and tagged with workspace folder basename when multiple workspaces are present. `activeWorkState: "unknown"` and `"unsupported"` are treated as active/incomplete (fail closed) so they never appear as completed recent sessions with a misleading `✓`; unsupported rows render with the `(unknown)` suffix. Dynamic menu labels escape `&` as `&&` because the native menu layer treats a single ampersand as a mnemonic marker.
4. **Recent Sessions** section (up to 5 non-active recently updated sessions, prefixed with `✕` when `hasTurnError` is true or `✓` otherwise).
5. Quick controls:
   - `Open Qwen Code` — unminimizes, shows, and focuses the main window.
   - `New Session` — focuses the main window and starts a fresh session (disabled when the daemon is not running).
   - The tray offers `Restart Local Daemon` and `Stop Local Daemon` while running or starting, and `Start Local Daemon` while stopped. Start checks the current state again so a stale menu or workspace picker cannot replace a live or pending daemon.
   - Updater entry: `Restart and Update to v<version>…` when a newer desktop release has been detected, otherwise `Check for Updates…`. Checking a build with no configured feed shows `Desktop updates are not available in this build.` instead of claiming the app is up to date.
   - `Quit Qwen Code` — routes through the unified exit protection gate.

#### Polling, De-duplication & Click Navigation

- A background poller refreshes every 5 seconds and wakes immediately via a condition variable whenever daemon lifecycle events or update checks change state. If the registered daemon's health probe cannot be read, the tray renders `RunningUnknown` with empty lists instead of freezing a stale snapshot; the last cached active-work hint is kept only until its TTL expires so a genuinely wedged daemon still fails open for quit/update.
- Rebuilt snapshots are compared for equality (`PartialEq`) before calling `set_menu` / `set_tooltip` / `set_title`, avoiding unnecessary native menu rebuilds or flicker. The target map is swapped before `set_menu` so a click cannot observe a new menu with stale targets, and restored if `set_menu` fails; session menu item IDs embed an unambiguous `(section, workspace identity, session ID)` tuple (workspace ID falling back to cwd) instead of the list index so an event from a stale menu cannot resolve to a different session or workspace after a refresh.
- Clicking a session item focuses the main window. If the webview is already on the bundled daemon origin, Desktop dispatches `window.dispatchEvent(new CustomEvent('qwen:open-session', { detail: { sessionId, workspaceCwd } }))` (already handled by `packages/web-shell/client/App.tsx`). If the webview is still on the bootstrap page, Desktop navigates to `/session/<encodedId>?workspace=<encodedWorkspaceId>#token=<token>`.
- Clicking `New Session` focuses the main window and dispatches `window.dispatchEvent(new CustomEvent('qwen:new-session'))` when on the daemon origin (handled by a minimal listener in `App.tsx` invoking `createNewSession({ kind: 'inherit', leaveLive: true })`), or navigates back to the authenticated Web Shell root.
- Platform click defaults: macOS opens the menu on left click (`show_menu_on_left_click(true)`); Windows focuses the main window on left click/double-click and opens the menu on right click (`show_menu_on_left_click(false)`); Linux uses its native indicator menu.

### 3. Lifecycle & Update Protection Gates (`packages/desktop/src-tauri/src/lifecycle_gate.rs` + `runtime.rs`)

#### Active Work Probe (Tri-State: Idle / Active / Unknown)

Before interrupting the bundled daemon, Desktop runs a 2s health probe against `GET /health?deep=true` (accepting readable HTTP 503 `degraded` payloads) and, when needed, fetches active session rows/titles via `POST /sessions/catalog` using a separate 8s catalog budget shared across pagination because cold-cache catalog reads exceed the 2s health budget. The probe returns three states:

- **Idle**: `status: "ok"`, `activeWorkReporting` is `full` (or absent for backward compatibility), counters are zero, and the needed catalog response is complete.
- **Active**: counters or catalog rows prove active work (including background-task-only rows even when `activeWork` is false).
- **Unknown**: daemon answered but activity reporting is `partial`/`none`, health status is `degraded` (even with counters), catalog failed or was malformed, a catalog workspace member reported an `error`, pagination remained after the page cap, or the catalog page carried `truncated`/`liveMergeFailed`. Dialogs say active work could not be verified (or report "at least N" when counters were present), and the tray renders the activity-unknown status rather than staying frozen.

If the health request itself cannot be read (network/auth/timeout), Desktop falls back to the latest non-stale tray snapshot hint, including an unknown hint, and otherwise fails open so a genuinely wedged daemon cannot trap updates or quit. Only a reply that was actually read may fail closed.

#### Graceful Daemon Stop & Exit Observation (`runtime.rs`)

`DesktopRuntime::stop_gracefully` stops the daemon cleanly before update installation or guarded exit and reports its own observation (`NoChild`, `Exited`, or `Unverified`) instead of re-probing a PID that `command_group` has already reaped:

- **Unix** sends `SIGTERM` to the process group and polls `try_wait()` every 50 ms for up to 5 seconds. After `SIGKILL`, polling continues for up to 2 seconds. Both phases require the leader to exit and the group to have no live members. Linux checks `/proc` for non-zombie members and other Unix systems use `kill(-pgid, 0)`.
- **Windows** creates the daemon suspended, assigns it to a kill-on-close Job Object, then resumes it. This ensures even the first workers belong to the same job. Stop terminates the job even when the leader has already exited. It polls `QueryInformationJobObject` for up to 2 seconds and requires `ActiveProcesses == 0`.
- A per-child `OnceLock` shares the result of the first stop with every caller. Cleanup records `Unverified` in the app-wide `stop_unconfirmed` flag before releasing waiters. The installer checks this flag again after stopping, even when startup cleanup has already removed the pending handle and the stop returns `NoChild`.
- `stop_runtime_gracefully` merges runtime and pending-stop observations (Unverified dominates), serializes concurrent graceful stops, and shares `graceful_stop_serial` + `runtime_spawn_serial` with the start task's spawn/pending registration and finalization so a stop cannot observe `NoChild` during spawn, a start cannot spawn while a graceful stop is in flight, and a stale start cannot overwrite new origin/navigation. It records `Unverified` into `stop_unconfirmed` before releasing the stop gate.
- Update installation, tray Stop/Restart, and quit all require a verified outcome; on `Unverified`, the update is cancelled, tray Stop/Restart is refused with an error dialog instead of starting a second daemon, and quit is cancelled with an error dialog instead of leaving a possibly-live daemon behind. `mark_stop_unconfirmed` sets a process-wide `stop_unconfirmed` flag that rejects subsequent tray/bootstrap/Web Shell starts and update installations until the app is relaunched after checking for a lingering daemon. Once latched, every quit entry point (tray/menu Quit, `ExitRequested`, non-macOS window close) stays gated and requires an explicit `Quit Anyway` confirmation that names the possible lingering daemon; a subsequent verified stop observation then permits exit instead of locking the user out permanently.

#### Update Install Gate

All update paths (`install_update` command, `check_updates_silently`, and tray `Check for Updates…` / `Restart and Update…`) converge on one guarded flow protected by an atomic `update_in_progress` flag and a shared lifecycle-action lock that serializes updates against tray daemon start/restart/stop actions:

1. Reject the update up front, before committing, and after claiming `exit_confirmed` when `stop_unconfirmed` is set (rolling the claim back on the post-claim check). Otherwise probe active daemon work. If active tasks exist, show a warning dialog listing the active count and up to 3 session titles (`Install & Restart Anyway` / `Later`).
2. Download and verify the update signature first (`update.download(...)`) while the daemon remains untouched. Network or signature failures leave the running daemon unaffected. After download, re-probe active work; if new work appeared and the user has not already approved interrupting active work, show the active-work warning before committing.
3. Immediately before `update.install(&bytes)`, atomically claim `exit_confirmed` (losing the claim to a concurrent quit cancels the update), gracefully stop the bundled daemon, and require the stop observation to be verified. If the stop outcome is `Unverified` or the stop task itself fails to join, the update is cancelled without auto-restarting a daemon (the tray is marked with the unconfirmed-stop error and later starts/updates are rejected until relaunch) instead of installing over a possibly-live process. While `exit_confirmed` is set, bootstrap/Web Shell start/restart, Conversations-folder changes, and tray daemon actions are rejected, and user-initiated window close/Cmd+Q is ignored until the update finishes or is rolled back. Bootstrap/Web Shell start commands also take the same lifecycle-action lock as tray daemon controls.
4. If `update.install` (or its blocking task) fails after a verified stop, clear `exit_confirmed`, report the error, and automatically restart the local daemon if it had been running or starting. On success, call `app.request_restart()`.

#### Quit & Window-Close Protection Gate

Protected by `exit_confirmed` (bypass once confirmed or restarting for update) and `exit_prompt_open` (prevents stacked dialogs):

- Triggered from `RunEvent::ExitRequested`, tray `Quit Qwen Code`, non-macOS `WindowEvent::CloseRequested` (macOS window close retains its hide-window behavior), and on macOS a custom app menu whose `Quit Qwen Code` item (`CmdOrCtrl+Q`) routes through the same gate instead of the default native terminate menu item. Dock Quit / Force Quit are OS-level termination that cannot be cancelled, but `RunEvent::Exit` still performs a graceful stop.
- On non-macOS, `CloseRequested` also stays prevented after `exit_confirmed` is claimed so a second window close during the graceful stop cannot terminate the process before the daemon exits. `CloseRequested` and `ExitRequested` also stay prevented while `stop_unconfirmed` is latched and route into this gate for the explicit force-quit confirmation.
- If no daemon is running but `stop_unconfirmed` is latched, the gate shows a 2-choice warning (`Quit Anyway` / `Cancel`) instead of exiting or refusing forever; `Quit Anyway` records the confirmation, requires the current stop observation to be verified, and then exits.
- Always executes off the main UI event loop (`spawn_blocking`) to avoid dialog deadlocks.
- If no daemon is running or active task count is 0: atomically claims `exit_confirmed` (a concurrent update commit wins and keeps the app alive), saves window state, gracefully stops the daemon, and calls `app.exit(0)`.
- If active tasks (or unknown activity) exist: with a tray available, displays a 3-choice native warning dialog (`YesNoCancelCustom`):
  - **Keep Running in Tray** — hides the main window and leaves the daemon running in the tray.
  - **Quit Anyway** — sets `exit_confirmed = true`, gracefully stops the daemon, and exits.
  - **Cancel** — aborts quit and keeps the window open.
  - Without a tray (or when hiding is impossible), the same gate uses a 2-choice dialog (`Quit Anyway` / `Cancel`) instead.
- Manual tray `Restart Local Daemon` and `Stop Local Daemon` run the same active-work probe and show a warning confirmation before stopping the daemon; traffic from bootstrap/Web Shell start commands is serialized through the lifecycle-action lock.

## Verification

- Rust unit tests (`cargo test --manifest-path packages/desktop/src-tauri/Cargo.toml`):
  - Active task classification (including fail-closed `unknown`/`unsupported` activity), active/recent partitioning, waiting-first ranking, max-5 truncation, overflow rendering with empty catalog, multi-workspace labeling, menu mnemonics escaping, unknown tray status, UTF-8 safe title truncation, tooltip/title formatting, and safe JS event script generation (`tray.rs`).
  - Active work probe parsing against a local mock loopback HTTP server (200/503 degraded, counters, background-only rows, catalog member errors, malformed catalog envelope, pagination success and page-cap unknown, shared-deadline expiry, truncation markers, slow catalog beyond the 2s health budget), tri-state fallback semantics, lifecycle-action serialization, commit/failure-recovery/exit-guard predicates, exit dialog result interpretation, tray-init panic degradation, and warning/update/unavailable-update message formatting (`lifecycle_gate.rs`, `main.rs`).
  - Graceful `SIGTERM` shutdown, escalation fallback, process-group member observation after leader exit, and `NoChild`/`Exited`/`Unverified` stop observations on Unix (`runtime.rs`).
  - The bootstrap harness in `packages/desktop/scripts/test-release.js` checks the stopped screen, Retry visibility and the static status dot. It also checks that cancellation or failure of the workspace picker preserves newer runtime events.
- Web Shell tests (`packages/web-shell`): TypeScript `typecheck` and targeted `vitest` tests verifying `qwen:new-session` drops a Live session context both for cwd-less drafts and when `leaveLive` falls back to a trusted primary workspace or standalone draft, alongside `qwen:open-session`.
- Platform-specific manual/CI verification required on macOS (menu bar badge/left-click menu, Cmd+Q guard, hide-to-tray) and Windows (tray left/right click, NSIS/MSI update file-lock release after graceful stop).
