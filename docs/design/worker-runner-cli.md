# R8: Worker runner CLI

[English](worker-runner-cli.md) | [简体中文](worker-runner-cli.zh-CN.md)

## Gap and scope

[Runner Fleet](runner-fleet.md) requires separate scripts. Ship the same runtime in Node CLI builds without changing Gateway policy, personal worker services, Native Job or CI routing. Linux user systemd only; no machine-wide install or new credential store.

## Design

- `qwen worker runner start --manager-config PATH [--config PATH]` runs in the foreground. Require explicit operator configuration including a pinned image, pool, isolated directories, labels and resource limits. Optionally override `--repo`, `--slots`, `--labels` at start or enable. Pair via `worker connect --no-shell`. Use the service user's authenticated `gh` CLI. Never put credentials in the unit.
- `enable` validates the same configuration and installs a separate `qwen-worker-runner.service` running `worker runner start`. `status` shows local unit state, not remote job readiness. `drain` stops and disables autostart, `resume` starts and restores autostart, `disable` drains and removes the owned unit. These actions never grant or revoke remote permission. Only one local service; no simultaneous standalone manager.
- CLI command routing and service lifecycle live in `packages/cli/src`. Use `scripts/runner-assets.mjs` as the list of fleet and manager modules for CLI builds, CI cache inputs and release packages. Editing either module invalidates the CLI and its dependents. Resolve runtime from trusted installed paths, not the current directory. Forward termination to fleet and allow cleanup before exit. During `enable`, SIGINT and SIGTERM request rollback of the pending installation. Wait for cleanup and check `status` if rollback fails.

## Operating sequence

Start from the [manager template](../../scripts/ci/ephemeral-runner/config.example.json) and replace the example repository, `runnerGroupId`, pool, labels, image digest, state and log paths. Use a dedicated host and a restricted GitHub runner group. Labels alone do not restrict who can submit jobs. Keep both JSON files and all manager directories outside every workspace. Authenticate `gh` for the service account. Stop any existing standalone manager first. For unattended startup after reboot, check that the service user's systemd manager runs without an interactive login, for example via lingering.

```sh
qwen worker runner enable --manager-config /etc/qwen-ephemeral-runner/config.json --slots 2 --labels self-hosted,Linux,qwen-managed
qwen worker runner status
qwen worker runner drain
qwen worker runner resume
qwen worker runner disable
```

After enabling locally, approve the reported configuration in Local service status. A previous Gateway grant can resume immediately. To retire a machine, first drain in Web Shell, confirm cleanup, then disable the local unit before disconnecting. Stop foreground managers before disconnecting or switching to shell access. For diagnostics use `journalctl --user -u qwen-worker-runner.service`.

All profiles on the account must keep worker roots separate from the installed runner's pairing, configuration, runtime, executable search path, systemd unit and drop-in directories, state, logs and Docker socket. On Linux, worker roots must stay clear of systemd unit trees, their subdirectories and user manager configuration (`environment.d`, `systemd/user.conf`, `systemd/user.conf.d` and `systemd/user-environment-generators`), even before a runner is installed. Disconnecting a different pairing is allowed. The CLI checks installed runner paths before pairing and again before saving, when adding workspace roots, and on every `worker start`. Keep the same `HOME` and `XDG_CONFIG_HOME` for service commands. If systemd loads another unit, the CLI reports its location. After starting or resuming the service, the CLI confirms that systemd reports it active and enabled. Status remains available during a drain.

While a foreground manager runs, the CLI records the pairing path and protected paths under the login account's ~/.qwen/worker-runners directory (0700). Each record is private (0600) and contains no credentials. Other CLI processes can still add unrelated roots. The manager removes its record on exit. After a hard kill, the next pairing check removes it once the OS confirms the process is gone.

The CLI requires an explicit absolute pairing path. Dynamic arguments, an implicit pairing, opaque wrappers or systemd overrides can block `worker connect`, `worker disconnect`, `worker roots add` and `worker start` even for other pairings. When adding or loading roots, the CLI checks the installed unit’s `[Service]` environment, including manual edits and each entry in colon-separated path lists. A single existing file such as issuer:root.pem may contain a colon. Search lists still require absolute entries. Keep HOME, XDG directories, TLS trust files and Git and Docker configuration paths absolute and outside worker roots. Loader options such as `NODE_OPTIONS` and `OPENSSL_CONF` prevent the CLI from verifying the unit. Use absolute launcher paths and a single literal PATH with absolute entries. If systemd reports a stale unit, review the changes and run `systemctl --user daemon-reload`. External environment files, dynamic specifiers and search path overrides can prevent this check. When checking worker roots, the CLI refuses filesystem overrides such as `RootDirectory` or `BindPaths` because paths can resolve differently inside the service. Before disconnecting or switching to shell access, it also checks the host paths corresponding to literal `RootDirectory`, `BindPaths` and `BindReadOnlyPaths` mappings. Dynamic mappings can prevent pairing changes. Stop the runner and remove the override or the manually edited unit before retrying. The CLI checks the login and shell homes, shared user units, dash-prefix drop-ins and `service.d` even when the user bus is offline. Disable the service before pairing with shell access or remote plaintext HTTP. Before enabling a runner, stop other workers on the account and check their roots. Installation sees only its own pairing. Each `worker start` rechecks saved or overridden roots against installed runners and uses the effective shell permission.

Use a trusted service account. Check inherited environment settings (including environment.d and DefaultEnvironment) for references into worker roots. The CLI inspects the unit itself and reserves the manager configuration paths. It cannot establish every value inherited from the user manager.

Use an installed `qwen` launcher or run `cli.js` or `index.js` with Node.js. Both `start` and `enable` check the current PATH, including entries relative to the working directory. Service management looks up `systemctl` and `journalctl` only in `/usr/bin` and `/bin`. The CLI checks the Node.js interpreter and literal PATH assignments in `env` wrappers. Other wrapper assignments, except `QWEN_PERSONAL_WORKER_CONFIG` with an explicit `--config`, can block pairing changes.

Run `qwen worker runner disable` before changing the manager configuration, then run `enable` again. This regenerates the systemd stop timeout from the new drain and shutdown windows. A restart alone keeps the previous deadline. The combined drain and shutdown window must be at most 2,147,153 seconds. The CLI reserves 300 more seconds for systemd cleanup and 30 for the stop command.

## Acceptance and limits

Check foreground reports, invalid inputs, interrupted cleanup, install and rollback, drain/resume across restart, removal and packaging. Verify no personal service changes and no secrets in argv or unit. No open API decisions; macOS, Windows, compiled standalone binaries and editing manager configuration in-place are out of scope.
