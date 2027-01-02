# Run and manage the daemon

[English](./qwen-serve-manage.md) | [简体中文](./qwen-serve-manage.zh-CN.md)

These commands find, inspect, and control the [daemon](./qwen-serve.md) processes running on this machine. For service-manager supervision and startup after reboot, use the [local launch templates](./qwen-serve-deploy-local.md) instead.

For encrypted snapshots, read-only snapshot verification, directory schedules and restore drills, see [Backup and disaster recovery](./backup-recovery.md).

## Inspect and control a local daemon

`qwen serve` publishes a local discovery record for each live listener, so a second terminal does not have to parse stdout or search `ps`:

```bash
qwen daemon start --port 4170      # detached; waits for the discovery record
qwen daemon status                 # ports, PIDs, workspaces, and health
qwen daemon status --json          # one JSON object per daemon
qwen daemon status --detail        # version, uptime, sessions, and issues
qwen daemon status --offline       # local listener-slot counts without HTTP
qwen daemon logs --port 4170 -f    # follow the recorded log file
qwen daemon stop --port 4170       # SIGTERM the recorded process
qwen daemon restart --port 4170    # stop, then start with the recorded settings
qwen daemon cleanup --dry-run      # preview what background cleanup would reclaim
qwen daemon cleanup                # run one cleanup pass now
```

Records live under the runtime directory (`$QWEN_RUNTIME_DIR`, `$QWEN_HOME`, or `~/.qwen`) in `daemon/daemon-<port>.json`. They are `0600` on POSIX and never contain the bearer token. A record left by a crashed daemon is reported as `stale`; `status --prune` or `stop` removes it. `stop` sends `SIGTERM` only after the listener answers `/health` or its PID is still alive; `--force` adds `SIGKILL` after the graceful timeout. When more than one daemon is registered, pass `--port`; `stop` also accepts `--all`.

`qwen daemon cleanup` runs one pass of the daemon's background disk reclaim (expired tool-result payloads, unreferenced managed npm update versions, and stale ephemeral agent worktrees) without waiting for the scheduled interval. `--dry-run` reports counts and reclaimable bytes without deleting anything; `--category tool-results,updates` limits the pass; `--json` prints the full report. It uses the same discovery and listener-identity verification as `status --detail`. For a daemon that requires a bearer, it sends `QWEN_SERVER_TOKEN` or, when that is not set, the token saved with `--save-token`. It exits `1` when the report carries errors or when every requested category was skipped — a skipped category means the reclaim did not run, so it is never reported as a completed pass. The scheduled cadence and retention are configured by [`serve.cleanup.*`](./configuration/settings.md); session-scoped sweeps belong to the housekeeping engine driven by `general.cleanupPeriodDays`.

`status --offline` reads the last local sample of occupied listener slots without making HTTP requests. It shows the total, a breakdown by stream surface and listener, and the sampling time. The regular `qwen serve` listener refreshes the sample every five seconds. A sample is stale when it is at least 15 seconds old or dated in the future. A confirmed process exit in the reader's PID namespace also makes the sample stale. Across PID namespaces, liveness is unknown, health stays `unchecked`, and the sample's `stale` flag is based on its timestamp.

In JSON output, `streamOccupancy` includes `asOf` and `stale`. A managed-only gateway has a discovery record with occupancy shown as unavailable (`null` in JSON), the same display used when a sample is missing or unreadable. Run `--detail` and `--prune` separately.

`status --detail` asks the daemon for its own status: version, uptime, active sessions, and issue count. It sends `QWEN_SERVER_TOKEN` only when the record says the daemon uses a bearer and the recorded process is alive, addressable, and started when the record says it did; a record whose recorded PID namespace this process cannot address is never sent the bearer. It does not read a saved token: without `QWEN_SERVER_TOKEN`, a daemon that requires a bearer reports that authentication is required.

With `status --detail --json`, each daemon's `detail` also preserves the available `runtime.process`, `runtime.memory`, and `limits.memory` diagnostics from `/daemon/status`. Values retain their original units and nulls; fields unavailable on older daemons are omitted. `runtime.process` describes the daemon process, not its process tree. Child RSS is a sampled sum: check `children.sampled` and `oldestReadingAgeMs`, since sampling requires an active SSE/WS watcher and zero samples do not mean zero child memory use.

`qwen daemon start` spawns `qwen serve` detached, waits for its discovery record, and prints the bound URL, PID, log path, and stop command. It drops the launching session's identifiers and private capability bindings so the child is a fresh daemon, keeps the operator's model/auth environment, and passes `--no-token-qr` so the startup log cannot contain a token. Workspaces are canonicalized, relative runtime directories are pinned to the launching directory before spawn, and Windows drive-relative roots are resolved against the launching drive. A non-loopback bind requires `QWEN_SERVER_TOKEN`; use `qwen serve` directly if you want an ephemeral token. The startup log is `0600` and is removed after a successful start. Without `--wait`, a published record is re-probed for a short grace window: if the daemon exits or reports a runtime startup error, the command prints the startup-log tail and exits non-zero; a runtime still booting when the window closes is reported as started. `--wait` waits until the runtime is serving (no `daemon_runtime_starting` issue and not `error`); a timeout keeps the startup log and exits non-zero.

For an authenticated background daemon with a reusable local credential, supply a stable token through the environment and opt in to the token sidecar:

```bash
export QWEN_SERVER_TOKEN="$(openssl rand -hex 32)"
qwen daemon start --require-auth --save-token --wait
qwen daemon token --port 4170          # print the saved bearer; treat the output as a secret
qwen daemon token --port 4170 --remove # delete only the local sidecar
```

Prefer `QWEN_SERVER_TOKEN` over `--token`, which is visible in the shell process list. `--save-token` requires an explicitly supplied token and refuses to spawn without one. The sidecar is `daemon/daemon-<port>-<pid>.token` under the same runtime directory as the discovery record; it is `0600` on POSIX and is never included in the discovery record or daemon log. `qwen daemon stop` removes it, while `qwen daemon restart` carries it to the replacement instance. `qwen daemon token --remove` deletes the local copy but does not change or revoke the running daemon's credential; stop and start the daemon with a new token to rotate it. Ordinary `qwen serve`, including `--open-with-auth`, does not write this sidecar.

`qwen daemon restart` stops one registered daemon through `daemon stop` and starts it again through `daemon start --wait` on its recorded port and hostname, with its recorded startup workspaces, Conversations working-directory root, Web Shell mode, and `--require-auth` setting; `--web`/`--no-web` and `--require-auth`/`--no-require-auth` override the record. Persisted workspace registrations are restored by the new daemon itself, not replayed as `--workspace`. Every other `qwen serve` option (for example `--profile`, `--channel`, `--allow-origin`, or rate limits) resets to its default, so relaunch a daemon configured with those through `qwen serve`. Before stopping anything, restart refuses an HTTPS daemon, a startup workspace that no longer exists, a run from inside a shell the daemon hosts (such as its Web Shell terminal), and a bearer daemon without `--token` or `QWEN_SERVER_TOKEN`; a running bearer daemon must accept the token, so restart never rotates the credential. A token kept only in a workspace `.env` or settings file is not read by `qwen daemon`. `--force` is forwarded to `daemon stop` only when you pass it. If the recorded port is taken, the daemon starts on the next free port and restart exits non-zero.

The Conversations root recorded by a current daemon is preserved by `daemon restart`, even if `QWEN_CONVERSATIONS_DIR` in the restarting shell has changed. Older discovery records without this field use the launch environment or default again; they cannot guarantee the previous selection. To choose a different root, stop the daemon and start it with the new value. See [Conversations working directory](./qwen-serve-config.md#conversations-working-directory) for persistence and recovery requirements.

## Daemon log file

`qwen serve` appends diagnostic records across normal restarts at the stable
active path:

```
${QWEN_RUNTIME_DIR or ~/.qwen}/debug/daemon/daemon.log
```

Every file record includes a random per-start `runId` and the daemon PID, and
once the listener is up, the actual `port=` as well. Each stderr record's
header starts with `pid=` and, after listening, `port=` (an error's stack
frames follow as indented continuation lines under that header), so daemons
that share one log sink stay attributable per record when you filter by PID.
A successful stable owner also updates
`debug/daemon/latest` to `daemon.log` on platforms that support symlinks. On
macOS/Linux, follow rotation with:

```bash
tail -F ~/.qwen/debug/daemon/daemon.log
```

On other platforms, configure the viewer to reopen the pathname after it is
replaced. A viewer that keeps only the old file handle will remain on the
archive after rotation.

The log captures lifecycle messages, route errors (with `route=` and `sessionId=` context), ACP child stderr, and — when `QWEN_SERVE_DEBUG=1` is set — extra bridge breadcrumbs. Lifecycle messages, warnings, and errors logged through `info` / `warn` / `error` still go to stderr; for them the file log is **additive**, not a replacement. The boot record is file-only. ACP child stderr is not: the bridge writes each child line to stderr as it arrives, prefixed with the child's pid and workspace, and also records it in the file. A chatty child therefore still grows an external capture, and this change does nothing about that.

The exceptions are the routine per-request access record (`INFO ... request completed`) and the aggregated `access polls aggregated` summary described below; both carry the same opt-in. While the stable file log is healthy, that record is written to the file only, so steady-state UI polling cannot grow an external capture that has no rotation of its own (`launchd`, `systemd`, or shell redirection). Read those records with `tail -F ~/.qwen/debug/daemon/daemon.log`. Access records for status 400 and above are WARN and still reach stderr, as does every access record when the file log is degraded, when this daemon writes to a fallback family, or when file logging is disabled with `QWEN_DAEMON_LOG_FILE=0`. A record whose file copy is refused or lost while the daemon runs — queue pressure, a failed write, a failed rotation — also reaches stderr. A record still queued when the process exits can be lost like any buffered file write, so the last requests before a kill may be missing from both destinations; the same is true if the stderr write itself fails, for example when the capture's volume is full. Once any log issue is reported, this daemon mirrors access records to stderr again for the rest of its run.

Steady-state `304 Not Modified` polling is aggregated rather than recorded per request. Each revalidation is counted per route, and about once a minute the log gets one `INFO ... access polls aggregated` line per tracked route carrying `polls=` and `windowMs=` (measured from the first `304` counted in that window). At most 32 distinct routes are tracked per window; beyond that the least-polled routes' counts are folded into a single `route=(other routes)` line and are no longer individually visible. Only `304` revalidations are aggregated; every other status that the access log records is still written per request, apart from the `GET /health`, `POST */heartbeat` and successful `GET */events` exclusions and the access log's 60-record / 2-per-second limit, which coalesces excess lines into an `access logs suppressed` warning. The pending window is also written during graceful shutdown.

Failed standalone creation adds `Standalone session creation failed.` with the validated target `sessionId`, failed `phase`, safe `reason`, `dispatchState` and `cleanupOutcome`. Child creation retains the child ID and records the validated parent separately as `relatedSessionId`. Correlate `source_persistence_failed` lines by session ID for private source acknowledgement or transport details; `write_not_confirmed` does not identify a filesystem cause. A completed quarantine is distinct from rollback, and `unknown` does not establish cleanup success. Public error codes and retry behavior remain unchanged. These diagnostics omit raw causes, prompts and source payloads.

The active file rotates before it would exceed 10 MiB. Each family retains
four archives under `archive/`, and each file record is capped at 256 KiB. The
in-memory queue accepts at most 4 MiB of unsettled file payload. Queue pressure,
rotation failures, or filesystem failures can therefore drop file copies;
`GET /daemon/status?detail=full` exposes logger health, issues, and dropped
record/byte counters.

Only one daemon may own the stable family in a log namespace. A concurrent
daemon writes to `debug/daemon/runs/run-<runId>/daemon.log`; the startup banner
and full status contain the authoritative path. `runs/recent-fallback` is a
best-effort locator for a recent fallback family and may point to one that is
still live. A healthy namespace converges to roughly 100 MiB: about 50 MiB for
stable plus one inactive fallback family. Live or not-yet-stale fallback
families are retained, so concurrent daemons or crash/restart storms can
temporarily use more.

One runtime directory is one ownership and retention namespace. Use distinct
`QWEN_RUNTIME_DIR` values when daemons need independent history. New daemon log
directories are private to the user (`0700`) and new files use `0600` on POSIX.
There is no age-based expiry.

### Disabling

Set `QWEN_DAEMON_LOG_FILE=0` (or `false`/`off`/`no`) to skip file logging entirely. Every record that reached stderr before still reaches it, and routine access records return to stderr as well, because there is no file left to hold them. This setting therefore does not reduce an external capture's growth; it increases it.

### Relation to session debug logs

Session-scoped debug logs (`~/.qwen/debug/<sessionId>.txt` and the `~/.qwen/debug/latest` symlink) are independent. The daemon log lives in a sibling `daemon/` subdirectory; per-session debug semantics are unchanged by this feature.

### External rotation

Do not point an external logrotate rule at the active `daemon.log`. The daemon
is the sole supported writer and rotator; external rename, deletion, or
truncation invalidates its size model. Copying or shipping records without
mutating the family is safe. Older `serve-<pid>.log` and
`serve-<pid>-<workspaceHash>.log` files are left untouched and are not counted
by the new retention policy.
