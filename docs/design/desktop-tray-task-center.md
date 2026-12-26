# Desktop System Tray Real-Time Task Center & Lifecycle Protection Gates

[English](desktop-tray-task-center.md) | [简体中文](desktop-tray-task-center.zh-CN.md)

## Goal

Turn Qwen Code Desktop into a resident menu bar / system tray companion that keeps local daemon status and active tasks visible at a glance, lets users jump directly to any active or recent session from the tray, and protects in-flight turns from silent interruption during updates, app quit, or manual daemon stops.

## Non-Goals

- Adding new daemon HTTP routes or modifying `packages/cli/src/serve/daemon-status-health.ts` when existing read-only routes already expose the required signals.
- Replacing the Web Shell UI or adding a custom popup webview window for the tray (native OS tray menus keep memory overhead and cross-platform complexity minimal).
- Supporting remote daemons in the tray task center; scope is strictly the Desktop-managed local bundled `qwen serve` daemon.

## Architecture

### 1. Reused Read-Only Daemon Endpoints

The Desktop Rust shell polls the bundled loopback daemon using its existing bearer token (`Authorization: Bearer <token>`):

- `GET /health?deep=true` — reads daemon readiness, `activePrompts`, `activeWork`, `pendingPermissions`, `sessions`, and `channelAlive`.
- `POST /sessions/catalog` with `{"workspaces":"all","options":{"sortBy":"recencyAt","archiveState":"active","size":20}}` — fetches active and recently updated sessions across all registered workspaces with `sessionId`, `workspaceCwd`, `displayName`, `hasActivePrompt`, `pendingPromptCount`, `hasRunningBackgroundTasks`, `activeWorkState`, `isWaitingForPermission`, `isWaitingForUserQuestion`, `hasTurnError`, and recency timestamps.

No CLI server changes are required.

### 2. System Tray / Menu Bar (`packages/desktop/src-tauri/src/tray.rs`)

Enable Tauri's `tray-icon` feature in `Cargo.toml` and initialize a native tray icon during `setup_app` using the bundled app icon. Tray initialization failures (for example headless Linux environments without an indicator host) are logged and degraded gracefully without blocking app startup.

#### Status Representation

- **Running · Active**: header `Daemon: Running · N active task(s)`, tooltip `Qwen Code — Running · N active task(s)`, macOS menu bar title `N`.
- **Running · Idle**: header `Daemon: Idle`, tooltip `Qwen Code — Idle`, macOS menu bar title cleared.
- **Starting**: header `Daemon: Starting…`, tooltip `Qwen Code — Starting daemon…`, macOS menu bar title `…`.
- **Stopped**: header `Daemon: Stopped`, tooltip `Qwen Code — Daemon stopped`, macOS menu bar title cleared.

#### Dynamic Menu Layout

1. Disabled status header (`Daemon: …`).
2. Separator.
3. **Active Tasks** section (when active sessions exist, capped at 5 items, with an overflow summary item `… and M more active` when more than 5 exist). Each item is prefixed with a compact status symbol (`◆` waiting for permission/question, `●` running prompt, background work, or unknown activity with suffix `(unknown)`), safely truncated to 44 Unicode scalar values, and tagged with workspace folder basename when multiple workspaces are present. `activeWorkState: "unknown"` is treated as active (fail closed) so it never appears as a completed recent session. Dynamic menu labels escape `&` as `&&` because the native menu layer treats a single ampersand as a mnemonic marker.
4. **Recent Sessions** section (up to 5 non-active recently updated sessions, prefixed with `✕` when `hasTurnError` is true or `✓` otherwise).
5. Quick controls:
   - `Open Qwen Code` — unminimizes, shows, and focuses the main window.
   - `New Session` — focuses the main window and starts a fresh session (disabled when the daemon is not running).
   - Daemon lifecycle controls: `Restart Local Daemon` and `Stop Local Daemon` while running/starting, or `Start Local Daemon` while stopped.
   - Updater entry: `Restart and Update to v<version>…` when a newer desktop release has been detected, otherwise `Check for Updates…`.
   - `Quit Qwen Code` — routes through the unified exit protection gate.

#### Polling, De-duplication & Click Navigation

- A background poller refreshes every 5 seconds and wakes immediately via a condition variable whenever daemon lifecycle events or update checks change state.
- Rebuilt snapshots are compared for equality (`PartialEq`) before calling `set_menu` / `set_tooltip` / `set_title`, avoiding unnecessary native menu rebuilds or flicker. The target map is committed only after `set_menu` succeeds, and session menu item IDs embed the session ID instead of the list index so an event from a stale menu cannot resolve to a different session after a refresh.
- Clicking a session item focuses the main window. If the webview is already on the bundled daemon origin, Desktop dispatches `window.dispatchEvent(new CustomEvent('qwen:open-session', { detail: { sessionId, workspaceCwd } }))` (already handled by `packages/web-shell/client/App.tsx`). If the webview is still on the bootstrap page, Desktop navigates to `/session/<encodedId>?workspace=<encodedWorkspaceId>#token=<token>`.
- Clicking `New Session` focuses the main window and dispatches `window.dispatchEvent(new CustomEvent('qwen:new-session'))` when on the daemon origin (handled by a minimal listener in `App.tsx` invoking `createNewSession({ kind: 'inherit', leaveLive: true })`), or navigates back to the authenticated Web Shell root.
- Platform click defaults: macOS opens the menu on left click (`show_menu_on_left_click(true)`); Windows focuses the main window on left click/double-click and opens the menu on right click (`show_menu_on_left_click(false)`); Linux uses its native indicator menu.

### 3. Lifecycle & Update Protection Gates (`packages/desktop/src-tauri/src/lifecycle_gate.rs` + `runtime.rs`)

#### Active Work Probe

Before interrupting the bundled daemon, Desktop runs a short-timeout (2s) live probe against `GET /health?deep=true` and, when active work is detected, fetches up to 3 active session titles via `POST /sessions/catalog` for the confirmation dialog. If the live probe fails, Desktop falls back to the latest non-stale tray snapshot hint if it reported active work, and otherwise fails open so a wedged daemon cannot trap updates or quit.

#### Graceful Daemon Stop & PID Exit Verification (`runtime.rs`)

`DesktopRuntime::stop_gracefully` stops the daemon cleanly before update installation or guarded exit:

- **Unix**: sends `SIGTERM` to the child process group (`command_group::UnixChildExt::signal`) and polls `try_wait()` every 50ms up to 5 seconds, escalating to `SIGKILL` (`child.kill()`) + `wait()` on timeout.
- **Windows**: terminates the process-group Job Object (`child.kill()`) and waits for the job completion port and child handle (`child.wait()`).
- **PID Exit Verification**: after reaping, polls OS process liveness (`libc::kill(pid, 0)` expecting `ESRCH` on Unix; `OpenProcess` + `WaitForSingleObject` on Windows) up to 2 seconds to ensure executable and file handles are released before installer file replacement.

#### Update Install Gate

All update paths (`install_update` command, `check_updates_silently`, and tray `Check for Updates…` / `Restart and Update…`) converge on one guarded flow protected by an atomic `update_in_progress` flag and a shared lifecycle-action lock that serializes updates against tray daemon start/restart/stop actions:

1. Probe active daemon work. If active tasks exist, show a warning dialog listing the active count and up to 3 session titles (`Install & Restart Anyway` / `Later`).
2. Download and verify the update signature first (`update.download(...)`) while the daemon remains untouched. Network or signature failures leave the running daemon unaffected. After download, re-probe active work; if new work appeared and the user has not already approved interrupting active work, show the active-work warning before committing.
3. Immediately before `update.install(&bytes)`, atomically claim `exit_confirmed` (losing the claim to a concurrent quit cancels the update), gracefully stop the bundled daemon, and wait for PID exit verification to release file locks. If PID verification does not confirm exit, the update is cancelled and the daemon is restored instead of installing over a live process. While `exit_confirmed` is set, bootstrap/Web Shell start/restart, Conversations-folder changes, and tray daemon actions are rejected, and user-initiated window close/Cmd+Q is ignored until the update finishes or is rolled back.
4. If stopping or `update.install` fails (including a blocking-task join failure), clear `exit_confirmed`, report the error, and automatically restart the local daemon if it had been running or starting. On success, call `app.request_restart()`.

#### Quit & Window-Close Protection Gate

Protected by `exit_confirmed` (bypass once confirmed or restarting for update) and `exit_prompt_open` (prevents stacked dialogs):

- Triggered from `RunEvent::ExitRequested`, tray `Quit Qwen Code`, and non-macOS `WindowEvent::CloseRequested` (macOS window close retains its hide-window behavior).
- Always executes off the main UI event loop (`spawn_blocking`) to avoid dialog deadlocks.
- If no daemon is running or active task count is 0: atomically claims `exit_confirmed` (a concurrent update commit wins and keeps the app alive), saves window state, gracefully stops the daemon, and calls `app.exit(0)`.
- If active tasks exist: displays a 3-choice native warning dialog (`YesNoCancelCustom`):
  - **Keep Running in Tray** — hides the main window and leaves the daemon running in the tray.
  - **Quit Anyway** — sets `exit_confirmed = true`, gracefully stops the daemon, and exits.
  - **Cancel** — aborts quit and keeps the window open.
- Manual tray `Restart Local Daemon` and `Stop Local Daemon` run the same active-work probe and show a warning confirmation before stopping the daemon.

## Verification

- Rust unit tests (`cargo test --manifest-path packages/desktop/src-tauri/Cargo.toml`):
  - Active task classification (including fail-closed `unknown` activity), active/recent partitioning, max-5 truncation, overflow counting, multi-workspace labeling, menu mnemonics escaping, UTF-8 safe title truncation, tooltip/title formatting, and safe JS event script generation (`tray.rs`).
  - Active work probe parsing against a local mock loopback HTTP server, fallback semantics, lifecycle-action serialization, exit dialog result interpretation across `Yes`/`No`/`Cancel`/`Custom` variants, and warning message formatting (`lifecycle_gate.rs`).
  - Graceful `SIGTERM` shutdown, escalation fallback, and PID exit verification on Unix (`runtime.rs`).
- Web Shell tests (`packages/web-shell`): TypeScript `typecheck` and targeted `vitest` test verifying `qwen:new-session` event handling alongside `qwen:open-session`.
- Platform-specific manual/CI verification required on macOS (menu bar badge/left-click menu, Cmd+Q guard, hide-to-tray) and Windows (tray left/right click, NSIS/MSI update file-lock release after graceful stop).
