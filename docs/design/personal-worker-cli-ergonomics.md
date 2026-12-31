# Personal Worker CLI & Pairing Ergonomics

[English](personal-worker-cli-ergonomics.md) | [简体中文](personal-worker-cli-ergonomics.zh-CN.md)

Status: Implemented

## Problem Statement

Deploying a Personal NAT Worker on a remote workstation (such as a macOS laptop connecting to a Linux `managed-local` server) currently hits three operational friction points:

1. **Manual background service authoring.** `qwen worker` only supports foreground `connect`, `start`, `status`, and `disconnect`. Users must hand-author macOS `launchd` LaunchAgent plists or Linux `systemd --user` units and handle macOS `launchctl bootout`/`bootstrap` teardown races by hand.
2. **Root-list drift.** Because there is no CLI command to edit `allowedRoots` in `personal-worker.json`, users pass `--root` overrides inside service files, causing `~/.qwen/personal-worker.json` (and `qwen worker status`) to drift out of sync with the running worker.
3. **Loopback gateway confusion and plaintext token exposure.** `WorkerPairingDialog` defaults `--server` to a loopback gateway URL (e.g. `http://127.0.0.1:8780`) without explaining how a remote machine can bridge it via an SSH reverse tunnel, and formats the quick-start command with plaintext `--token <secret>` instead of piping via `--token-stdin`.

## Goals and Scope Boundaries

### Goals

- Add `qwen worker roots` (`list`, `add <dirs..>`, `remove <dirs..>`) operating atomically on `personal-worker.json` while preserving `0o600` permissions, device credentials, and root-policy security invariants.
- Add `qwen worker service` (`install`, `uninstall`, `status`, `restart`, `logs`) and `qwen worker connect --install-service` supporting macOS (`launchd`) and Linux (`systemd --user`), storing zero secrets in service files.
- Surface loopback SSH reverse-tunnel guidance in `WorkerPairingDialog` whenever the gateway URL is a loopback address, and switch `buildWorkerEnrollCommand` to `--token-stdin` with safe POSIX and Windows quoting.

### Non-Goals

- No changes to Worker Gateway protocols, `packages/serve`, or `packages/managed-agent-server`.
- No automatic remote SSH execution or tunnel lifecycle management from Web Shell.
- No Windows Task Scheduler / NSSM automation in this change (unsupported platforms fail cleanly with actionable guidance).

## Proposed Solution

### 1. Root Management (`qwen worker roots`) and Policy Hardening

- **Policy hardening (`packages/cli/src/worker/personal-worker-policy.ts`)**:
  - Extend `isUnsafeRoot` so it rejects filesystem root, `os.homedir()` and its ancestor directories (e.g. `/Users`, `/home`, `C:\Users`), `~/.qwen` (including descendants and ancestors of symlinked `~/.qwen`), and `QWEN_HOME` (when set, including descendants and ancestors) unless `--allow-unsafe-root` is explicitly passed. Additionally, `canonicalizeAllowedRoots` accepts an optional `configPath` and rejects any root containing the lexical path, the entry in the physical parent directory or the fully resolved file target (closing symlink replacement gaps during atomic writes); this check applies to `worker connect`, `worker start --root` overrides, and `worker roots add`.
  - Extend `canonicalizeAllowedRoots` with an optional `{ allowUnsafeRoot?, requireAbsolute?, configPath? }` object parameter (retaining backwards compatibility with the boolean signature) so root mutation commands enforce explicit absolute paths.
  - Reject empty `--config ""` values via `resolveExplicitConfigPath`, and share atomic `0o600` file writes (`writeFileAtomic`) and `resolveCanonicalMaybe` with `personal-worker-service.ts`. CLI config path resolution (`connect` install-failure guidance, `status`, `disconnect`, `roots list`, `removePersonalWorkerRoots`, and `service install`/`service status` via `resolveServiceConfigPath`) shares `resolvePersonalWorkerConfigPath`, which composes `resolvePhysicalConfigPath` with `resolveRawConfigPath` — the single explicit-vs-default decision (`resolveExplicitConfigPath` validation + `QWEN_PERSONAL_WORKER_CONFIG`/`~/.qwen` default fallback). `connect`, `start --root` overrides, and `roots add` reuse `resolveRawConfigPath` for the pre-physical spelling their config containment checks need, keeping physical-path semantics in one place.
  - Add `addPersonalWorkerRoots` and `removePersonalWorkerRoots`:
    - Require an existing valid `personal-worker.json` (`--config` supported).
    - `add` validates all supplied paths via `canonicalizeAllowedRoots(..., { allowUnsafeRoot, requireAbsolute: true })`, resolves symlinks, deduplicates against existing roots, and atomically writes `0o600` JSON when changes occur while preserving `deviceToken`, `nodeId`, `serverUrl`, `displayName`, `allowShell`, and `allowInsecureHttp`.
    - Pairing commits, service installs, disconnects, `add` and `remove` share a `proper-lockfile` lock on the physical config path (`stale: 10_000`, 60 retries with 40–200 ms backoff for a ~11.7 s budget that exceeds `stale`; exhausted `ELOCKED` is translated into an actionable message; `onCompromised` aborts the in-flight write signal instead of throwing from a timer, and aborted writes never commit). Resolve the existing prefix with `realpathSync.native`, preserving `link/..` semantics and literal backslashes in POSIX file names. Pairing waits for the gateway outside the lock. `remove` accepts absolute paths to deleted directories and refuses to remove the last root.
- **CLI subcommands (`packages/cli/src/commands/worker.ts`)**:
  - `qwen worker roots list [--config <path>] [--json]`
  - `qwen worker roots add <dirs..> [--config <path>] [--allow-unsafe-root] [--restart]`
  - `qwen worker roots remove <dirs..> [--config <path>] [--restart]`
  - Print added/already-authorized or removed/not-configured items and current `allowedRoots` without ever printing `deviceToken`.
  - Restart only when `--restart` is set and the installed service uses the edited config. Give a foreground reminder if absent, and warn when the service configuration differs or cannot be identified.
  - `qwen worker disconnect [--config <path>]` checks the installed service under the config lock before deleting the file. If the service uses the config or its definition cannot be identified — including an installed definition that fails to read with any error other than `ENOENT` — the command keeps the file and directs the user to `qwen worker service uninstall`. Only a missing definition (`ENOENT`) counts as not installed; an installed-but-unreadable definition is never treated as absent. The installed-service config and the disconnect target are both physically normalized before comparison, so different symlink spellings of the same file still refuse. Installation holds the same lock from config validation through activation or rollback. Both operations acquire the service definition lock after the config lock so a failed switch to another config cannot expose a temporary definition to disconnect.

### 2. Background Service Management (`qwen worker service`)

- **Service module (`packages/cli/src/worker/personal-worker-service.ts`)**:
  - Only `ENOENT` indicates a fresh installation. Abort on any other error reading the old definition before touching the service. Config attribution (status, disconnect gating, roots reminders) likewise reports a non-`ENOENT` read failure as installed-but-unidentifiable, never as absent. Status derives the config from the installed command and reports config and manager failures separately.
  - **macOS (`launchd`)**:
    - Label: `com.qwen.personal-worker`
    - Plist path: `~/Library/LaunchAgents/com.qwen.personal-worker.plist` (`0o600`)
    - Logs go to `~/.qwen/logs/personal-worker.out.log` and `~/.qwen/logs/personal-worker.err.log`. Installation tightens the log directory to `0o700` best-effort, skipping `chmod` on a symlink; a tightening failure (such as `EPERM`/`EROFS`/`EACCES` on a read-only or foreign-owned mount) writes a warning and continues instead of aborting the install. Install and restart retain the last 2 MiB of oversized regular files as raw bytes, set mode `0o600`, and truncate in place so existing `tail -f` readers stay attached.
    - Includes `RunAtLoad`, `KeepAlive`, `ThrottleInterval=5`, XML-escaped `ProgramArguments`, and a sanitized `PATH` in `EnvironmentVariables` (no secrets).
    - Handles `launchctl bootout`/`bootstrap` races by polling `launchctl print` after `bootout` until confirmed not-found (only status `113` / `Could not find service` counts as unloaded; other errors keep polling, bounded 3s wait with explicit timeout error) and retrying `bootstrap` on transient race errors (`status 5`/`37`, `Input/output error`, `already in progress`), rolling back or removing the plist on write or bootstrap failure and re-bootstrapping the previous plist only if this installation unloaded it; rollback failures are reported alongside the original error.
  - **Linux (`systemd --user`)**:
    - Unit: `qwen-personal-worker.service` under `$XDG_CONFIG_HOME/systemd/user/` (default `~/.config/systemd/user/`, `0o600`)
    - Uses `Type=simple`, systemd-escaped `ExecStart`, sanitized `Environment="PATH=..."`, `Restart=on-failure`, `RestartSec=5`, `SuccessExitStatus=143` (matching `SIGTERM` exit code `143` in `worker.ts`), and `StandardOutput=journal` / `StandardError=journal`.
    - Activates via `systemctl --user daemon-reload`, `enable`, and `restart`; on failure a fresh install runs `disable --now` before removing the unit file, while a reinstall captures prior `ActiveState`/`UnitFileState` and, on failure, restores the previous unit file, runs verified `daemon-reload`, restores enablement if changed and restores the prior running state only if restart was attempted.
  - **Entry resolution and zero-secret guarantee**: Prefers a validated executable `QWEN_CODE_CLI` stable launcher (verified via `isUnusableScriptEntry` for `#!` shebang on script extensions and rejecting symlinks to `.ts`/`.tsx` or `scripts/dev.js` or `scripts/start.js`, surviving managed-npm version pruning), omits virtual `/$bunfs/...` `argv[1]` under compiled Bun binaries (`isCompiledBun`), and fails fast under interpreted Node when `cliEntry` is missing or points to a `.ts`/`.tsx` dev entry. Appends `--config <resolvedPath>` only when a non-default config path (from `--config` or `QWEN_PERSONAL_WORKER_CONFIG`) differs from `~/.qwen/personal-worker.json`. Credentials remain exclusively in `0o600` `personal-worker.json`.
  - **Subcommands**:
    - `qwen worker service install [--config <path>]` validates the paired config and probes manager state after startup. On macOS the probe is a short bounded liveness poll (up to 4 `launchctl print` attempts at 250 ms, exiting early once the job is running or the install is aborted), because launchd spawns `RunAtLoad` jobs asynchronously after `bootstrap` returns; a job still not found (status `113`) or not running after the poll reports `running: false`. The probe follows `service status` rules. A missing launchd job or a systemd unit in `active (exited)` with no main PID produces a warning that startup may still be in progress or the worker may have exited. A failed query leaves `running` unknown.
    - `qwen worker service uninstall` (on macOS, runs `bootout` and polls `launchctl print` up to 3s to confirm the job actually left the launchd domain — since `bootout` returns before asynchronous unload completes — and treating only status `113` / not-found as unloaded (transient launchctl errors keep polling), before removing the plist, failing without deleting the plist on timeout; on Linux, removes the unit only when `disable --now` succeeds or `systemctl --user show --property=LoadState,ActiveState` confirms `not-found`/`inactive`/`failed`, then verifies `daemon-reload`; preserves `personal-worker.json`)
    - `qwen worker service status [--config <path>]` (returns structured JSON with service manager state including multi-word launchd states, PID, log paths/command, and non-secret worker config summary)
    - `qwen worker service restart` (uses `launchctl kickstart -k` with `bootstrap` fallback on macOS; `systemctl --user restart` on Linux)
    - `qwen worker service logs [--lines|-n <count>] [--follow|-f]` (reads a bounded 2 MiB tail window of `~/.qwen/logs/personal-worker.{out,err}.log` or follows with `tail -n <N> -f -- ...` on macOS, and queries `journalctl --user` on Linux with a 32 MiB `maxBuffer` covering the full `--lines` range up to 10,000)
    - Service commands search only `/usr/bin` and `/bin` for `systemctl` and `journalctl` on Linux and for `tail` when following logs on macOS. A tool installed only in a custom PATH will be reported as missing.
  - **`connect --install-service`**: Mutually exclusive with `--start`; checks both service platform support and a runnable CLI entry point up front before consuming the enrollment token, then installs and starts the background service immediately after pairing completes. Manager commands run asynchronously so the CLI can handle signals during installation. If interrupted, no success summary is printed and `process.exitCode` is set to `sig.exitCode()` (130 for SIGINT, 143 for SIGTERM), while an install rejection racing an abort still prints the diagnostic naming the saved config and `qwen worker service install`. If pairing succeeds but service installation fails outside an abort, the error states that credentials were already saved and directs the user to `qwen worker service install` after fixing the cause.
  - **Unsupported platforms**: Non-macOS/non-Linux platforms fail cleanly with an actionable message pointing to `qwen worker start`.

### 3. Loopback SSH Reverse-Tunnel Guidance and `--token-stdin` in Web Shell

- **`buildLoopbackReverseTunnelCommand(gatewayUrl)` (`packages/web-shell/client/components/managed/compute-nodes/worker-gateway-client.ts`)**:
  - Detects loopback gateway URLs (`127.0.0.0/8`, `localhost`, `::1`, `[::1]`) with valid `http:`/`https:` scheme and port (explicit or default 80/443), returning `ssh -N -o ExitOnForwardFailure=yes -R "<bindHost>:<port>:<bindHost>:<port>" user@remote-host` (`127.0.0.1` for `localhost`, `[::1]` for IPv6 loopback) and `null` for non-loopback or invalid URLs.
- **Same-origin `managed-local` gateway port discovery (`client.getGatewayPublicUrl`)**:
  - When `WorkerPairingDialog` opens against a same-origin daemon client (where `DaemonStatusDialog` passes the daemon origin such as `http://127.0.0.1:4170`), it queries `/managed/local/ops/status` best-effort to resolve the actual Worker Gateway `publicUrl` (e.g. `http://127.0.0.1:8780`) unless the user has already edited the gateway URL field, ensuring Step 1, Step 2, and the Device code tab all display the real gateway port.
- **`buildWorkerEnrollCommand(enrollmentToken, gatewayOrigin, root)`**:
  - Rejects empty tokens and control characters (including lone UTF-16 surrogates `0xd800..0xdfff`) via shared `hasEnrollControlChars`.
  - **POSIX**: `printf '%s' '<escapedToken>' | qwen worker connect --server <server> --root <root> --token-stdin --start` so the one-time token never appears in `qwen` process arguments.
  - **Windows**: fails closed on tokens outside strict ASCII `[A-Za-z0-9_.-]+` (rejecting PowerShell Unicode smart quotes `U+2018`–`U+201B` and `cmd.exe`/PowerShell metacharacters). Uses `echo <token> | qwen ... --token-stdin --start` for letter/underscore-leading safe tokens (compatible with both `cmd.exe` and PowerShell, excluding `on`/`off`), and `powershell -NoProfile -Command "'<token>'" | qwen ... --token-stdin --start` for digit/dot/hyphen-leading safe ASCII tokens or `on`/`off` (also compatible with both `cmd.exe` and PowerShell), while keeping existing MSVC quoting and `hasWindowsEnrollShellSpecials` guards for `--server` and `--root`.
- **`WorkerPairingDialog.tsx` & `compute-nodes-messages.ts`**:
  - Displays a responsive, bilingual (`en` / `zh-CN`) loopback SSH reverse-tunnel callout with a dedicated copy button (`Copy SSH command` / `复制 SSH 命令`) in Step 1 setup, Step 2 enrollment command view, and the Device code tab whenever a loopback gateway URL is active; hides it immediately for non-loopback HTTPS URLs.
  - Validates the effective preflight gateway origin (honoring `serverEdited` vs discovered origin) and `buildWorkerEnrollCommand` before entering Step 2 (and guards render) so malformed gateway responses surface an inline error alert rather than throwing during render. `buildWorkerEnrollCommand` throws `WorkerEnrollCommandError` tagged `'arguments'` (control characters in origin/root or Windows shell specials in origin/root — mapped to localized `invalidSettings`) vs `'token'` (empty/control-character token or unsupported Windows token charset — mapped to `invalidEnrollmentToken`), so argument-side failures never tell users to regenerate a valid one-time token.

## Design Decisions and Rationale

- **No auto-restart by default on `roots add`/`remove`**: Blindly restarting a running Personal Worker could interrupt an active remote coding session. Printing a tailored reminder by default and offering explicit `--restart` plus `qwen worker service restart` gives operators safe control.
- **Separate `out.log`/`err.log` on macOS vs `journald` on Linux**: `launchd` writes directly to file paths (`~/.qwen/logs/`), whereas `systemd --user` manages rotation and timestamps natively through `journald` without unbounded file growth.
- **No `deviceToken` or shell environment dump in service definitions**: Copying full `process.env` into a `launchd` plist or `systemd` unit would expose unrelated secrets (such as API keys). Exporting only a sanitized `PATH` ensures `node`/`git` resolution under minimal service environments without leaking credentials.

## Constraints and Risks

- **macOS logs**: `launchd` does not rotate logs while a job runs. Install and restart skip linked files and avoid truncating files observed growing during the trim; the retained tail is written at offset 0 before the in-place truncate so attached `tail -f` readers never see a replay. If trimming or closing the log file fails, the warning names the failed operation and the file path. Service startup continues. Operators should arrange rotation for long-running workers. A non-follow read is capped at 2 MiB per file and reports when this prevents returning the requested lines.

- **Linux headless sessions**: `systemd --user` stops user services on logout unless `loginctl enable-linger` is enabled; `service install` prints this tip explicitly.
- **CLI entry path stability**: Service definitions prefer the stable `QWEN_CODE_CLI` launcher (surviving managed-npm version pruning) or the standalone compiled Bun binary when `isCompiledBun()` is true, falling back to `[nodeExecPath, cliEntry]` under interpreted Node. Re-running `qwen worker service install` updates the unit/plist if Node or Qwen Code is relocated.
- **Shell history**: Piping via `printf '%s' '...' | qwen ... --token-stdin` keeps the one-time enrollment token out of `qwen`'s process `argv` (`ps`) while remaining copy-pasteable; because one-time tokens are short-lived and single-use, residual shell history exposure is minimal.

## Validation Plan

1. **Policy & roots unit tests (`packages/cli/src/worker/personal-worker-policy.test.ts`)**: Verify `~/.qwen` rejection, `requireAbsolute`, atomic `0o600` writes, symlink canonicalization, deleted-root removal, non-empty `allowedRoots` invariant, and credential preservation.
2. **Service lifecycle unit tests (`packages/cli/src/worker/personal-worker-service.test.ts` and `personal-worker-service-guards.test.ts`)**: Verify XML/INI escaping, control-character rejection, zero-secret invariant, `PATH` construction, macOS `bootout` wait + `bootstrap` race retry + rollback, Linux `daemon-reload`/`enable`/`restart`/rollback, config lock coverage, consistent install and status probes, `restart` fallback, byte-preserving log trimming and live follow (including an operation-order witness that the tail write at offset 0 precedes the truncate, and close-failure warn+continue), post-bootstrap liveness polling (delayed spawn reports running; persistent exited/not-found reports not running), best-effort log-dir permission tightening, unreadable-definition attribution (mocked `EACCES` and a real `EISDIR` directory at the service path), and unsupported platform errors using mocked commands and temporary directories (zero real OS service mutations).
3. **CLI integration unit tests (`packages/cli/src/commands/worker-ergonomics.test.ts` and `worker-ergonomics-signals.test.ts`)**: Verify yargs parsing and output for `worker roots`, `worker service`, and `worker connect --install-service` (including `--start` conflict and zero secret leakage), disconnect refusal for unreadable definitions and symlink-alias spellings of the same config, and real SIGINT/SIGTERM delivery while a slow real manager command is in flight (exit 130/143, no install summary), pinning the asynchronous manager-command execution.
4. **Web Shell unit & component tests (`worker-gateway-client.test.ts`, `WorkerPairingDialog.ergonomics.test.tsx`, `RemoteComputeNodesCard.test.tsx`, `managed-local-ops-dialog-integration.test.tsx`)**: Verify `--token-stdin` command generation (POSIX + Windows + MSVC parsing), loopback SSH reverse-tunnel guidance visibility/copying/hiding, EN/ZH localization, and narrow-viewport wrapping classes.
5. **Repository checks**: `npm run build`, `npm run typecheck`, `npm run format`, and `npm run lint`.

## Acceptance Criteria

- `qwen worker roots list|add|remove` atomically manages `allowedRoots` in `personal-worker.json` with `0o600` permissions, rejects unsafe/relative/non-directory roots, never leaves `allowedRoots` empty, and never logs `deviceToken`.
- `qwen worker service install|uninstall|status|restart|logs` and `qwen worker connect --install-service` work cleanly on macOS (`launchd`) and Linux (`systemd --user`) with zero secrets in service files and graceful unsupported-platform errors elsewhere.
- `WorkerPairingDialog` surfaces accurate SSH reverse-tunnel guidance for loopback gateway URLs and generates `--token-stdin` enrollment commands with safe POSIX and Windows quoting.
- All targeted unit tests, build, typecheck, format, and lint checks pass cleanly.
