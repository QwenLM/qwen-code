# systemd units

[English](README.md) | [简体中文](README.zh-CN.md)

Templates for the accepted single-host topology: one Hosted Harness, one Java
control plane, and MySQL on the same trusted Linux host. These units manage the
Harness and the control plane only; MySQL is outside their scope. Review every
path and user before enabling them.

## Optional: upgrade the host from Managed Web Shell

Pass `enableDeploymentUpgrade={true}` to `ManagedAgentWebShell` or `WebShell` only on the administrator site. For standalone deployments a trusted gateway can add `"enableDeploymentUpgrade": true` to the same-origin `/managed/boot` response. Omission or `false` hides the control and makes no upgrade requests. The control mounts in any view outside `hostSessionOnly`, including non-interactive ones, so a panel switch cannot discard a running upgrade's completion report; non-interactive views disable the check and apply buttons while polling and reporting continue. This does not replace proxy authentication.

Keep hooks in the foreground. Each hook and CLI command has a 30-minute limit. A timeout kills its process group, not detached services; inspect systemd jobs before recovery. The journal reports command labels and exit details, not raw output. For a `harness-env` warning, preflight must confirm the `harness` hook can migrate the affected settings after backup; `start` rejects unmigrated settings. Changed unit templates still require manual intervention.

Trusted single-host administration sites only. Downtime affects all tenants. This grants the proxy authority to trigger root operations, never ordinary sessions, workspace processes or client-supplied identity headers. Isolate untrusted same-origin content. Disabled by default.

1. Use `/opt/qwen-managed-agent` for the live installation. As root, verify the release and matching Harness offline and publish the extracted directory atomically at `/opt/qwen-managed-agent-candidates/<version>/` with `manifest.json` at its root. Publication authorizes execution. No in-place changes, non-root writers or references to untrusted files. Use SemVer such as `0.1.0-alpha.1` or `x.y.z` without build metadata.
2. Install five root-only executables in `/etc/qwen-managed-agent/upgrade-hooks/`. Each receives only the target version and stops the operation on nonzero exit. `preflight` checks configuration, units, V1 schema compatibility, backup space, matching Harness and existing credentials; reject manual migrations. `drain` blocks admission and waits for work to settle; `harness` switches the staged matching version and `harness.env`; `verify` checks installed versions, historical sessions and a real turn through trusted ingress; only `resume` restores traffic. Bound site operations, keep administration reachable and never log secrets.
3. Copy `bin/qwen-managed-agent-upgrade.mjs`, `bin/managed-web-upgrade.mjs` and `bin/managed-upgrade-runner.mjs` to a separate `/usr/local/lib/qwen-managed-upgrade/` and both `qwen-managed-upgrade.*` units to `/etc/systemd/system/`. Check `/usr/bin/node` is Node 22+. Set `MANAGED_UPGRADE_ORIGIN=https://admin.example.org` in `/etc/qwen-managed-agent/upgrade.env` using the actual page origin without path or trailing slash. Root must control all files and parent directories.
4. Set the socket's `SocketGroup` to a dedicated proxy group. Enforce deployment administrator authentication for `GET /managed-upgrade/v1/status` and `POST /managed-upgrade/v1/apply`, overwrite `X-Managed-Admin: 1`, preserve path, Origin and `X-Managed-Upgrade`, disable caching, CORS and POST retries and forward to `/run/qwen-managed-upgrade.sock`. Deny all other access. Run `systemctl daemon-reload` and `systemctl enable --now qwen-managed-upgrade.socket`.
5. Check and confirm in Managed Web Shell. The service runs preflight, drain, stop, backup, install, Harness switch, start, verification and resume. Failure or interruption never triggers automatic rollback or retry. Check `journalctl -u qwen-managed-upgrade.service`; on failure the UI version is the pre-upgrade snapshot. Follow the deployment guide to reconcile database, state and both services manually. After recovery with no active job, stop the socket and service, move `/var/lib/qwen-managed-upgrade/state.json` aside and restart the socket. Update the independent coordinator separately when idle.

## Install

1. Extract the distribution to `/opt/qwen-managed-agent`.
2. Create the service account and directories:

```bash
useradd --system --home /var/lib/qwen-managed-agent \
  --shell /usr/sbin/nologin qwen-managed-agent
install -d -o qwen-managed-agent -g qwen-managed-agent /srv/qwen-workspace
install -d -m 0750 -o root -g qwen-managed-agent /etc/qwen-managed-agent
```

3. Install the environment files and the key ring, then edit all three. Run
   these commands from this `systemd/` directory:

```bash
install -m 0600 -o qwen-managed-agent -g qwen-managed-agent \
  harness.env.example /etc/qwen-managed-agent/harness.env
install -m 0640 -o root -g qwen-managed-agent \
  server.env.example /etc/qwen-managed-agent/server.env
install -m 0600 -o qwen-managed-agent -g qwen-managed-agent \
  ../config/application.example.yml /etc/qwen-managed-agent/application.yml
```

The control plane reads `application.yml` and `harness.env` as
`qwen-managed-agent`, so those files are owned by the service account at
`0600`. The preflight warns, in its `config` and `credentials` rows, when a
secret file is group- or world-readable; a WARN does not fail `--check`, so
apply the `chmod 600` it prints. A `root`-owned `0600` `harness.env` would be
unreadable to the service, which the `credentials` row reports as FAIL.
`server.env` sets `QWEN_MANAGED_AGENT_SERVICE_USER=qwen-managed-agent`, so both
rows check access as that account, including every directory on the file's
path and along any symbolic link's target, even when `--check` runs as root;
the `service-user` row shows the account and its groups. `systemd` reads
environment files as root, so `0640 root:qwen-managed-agent` is enough for
`server.env`.

The Harness token and capability digest live only in `harness.env`, together
with `QWEN_HOSTED_HARNESS_INSTANCE_ID` and `QWEN_MANAGED_HARNESS_WORK_URL` for
pull-only scheduling: `server.env` points
`QWEN_MANAGED_AGENT_HARNESS_CREDENTIALS_FILE` at it, sets
`QWEN_MANAGED_AGENT_SESSION_STORE_BINDING_KEY` for placement writer
credentials, and the control plane refuses to start when that file is set
together with `QWEN_MANAGED_AGENT_HARNESS_TOKEN` or
`QWEN_MANAGED_AGENT_CAPABILITY_DIGEST`, or when its Broker token is set
together with `QWEN_MANAGED_AGENT_RUNTIME_BROKER_TOKEN`.
Keep each credential, and the work and Broker URLs, in `harness.env` as
`KEY=value` on one line, with LF line endings, no whitespace around the `=`,
and only letters, digits and `._:/+=-` in the value (the work and Broker URLs
may also use `[` and `]` to bracket an IPv6 literal, as in
`http://[::1]:8080`), and start comments with `#`. The control plane refuses
anything else, such as a continuation, a `;` comment or text after a closing
quote, since systemd or a shell would read it differently.
For the tool path, uncomment `QWEN_MANAGED_RUNTIME_BROKER_URL` and
`QWEN_MANAGED_RUNTIME_BROKER_TOKEN` in `harness.env`. The control plane reads
the same token from it, so `server.env` carries no Broker token. On an upgraded
host, replace a `QWEN_HOSTED_HARNESS_BROKER_ARGS` line with these two: nothing
reads it any more. The Harness polls the control plane at
`QWEN_MANAGED_HARNESS_WORK_URL` and negotiates its feature contract on startup;
`journalctl -u qwen-hosted-harness` shows its startup and polling logs.
The Session Store and an enabled Runtime Broker share the control plane's
Spring listener. The generated Broker URL is `http://127.0.0.1:8080`, the same
origin the Session Store derives from that listener; there is no independent
Broker port. The Store's workspace ID derives from
`QWEN_MANAGED_AGENT_WORKSPACE_CWD`, the directory created above. When the
standalone main listener binds beyond loopback, enabling the Broker requires a
separate Managed Agent internal connector. Remote Harness calls use the
deployment's TLS-protected internal ingress.

Alternatively, generate all three files with these owners and modes, as root:

```bash
../bin/qwen-managed-agent-bootstrap --directory /etc/qwen-managed-agent \
  --service-user qwen-managed-agent
mysql -u root < /etc/qwen-managed-agent/mysql-setup.sql
rm /etc/qwen-managed-agent/mysql-setup.sql
```

The bootstrap also generates the database password into `server.env` and writes
`mysql-setup.sql`, readable by root only, which creates the database and its
account.

4. Install and start:

```bash
install -m 0644 qwen-hosted-harness.service \
  qwen-managed-agent-server.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now qwen-hosted-harness qwen-managed-agent-server
```

Adjust `ExecStart` in the Harness unit when `qwen` is installed outside
`/usr/local/bin`. Both units set `ProtectHome=true`, so the executable that
`qwen` resolves to must live outside `/home`, `/root` and `/run/user`; a
`/usr/local/bin/qwen` symlink into a home directory fails with `203/EXEC`.
Check with `readlink -f "$(command -v qwen)"`.

## Verify

Run the preflight while the service is stopped, the way the unit runs the
server: as its account, with its environment file, in its working directory
and inside its sandbox:

```bash
sudo systemd-run --wait --pipe --collect \
  --property=User=qwen-managed-agent \
  --property=Group=qwen-managed-agent \
  --property=EnvironmentFile=/etc/qwen-managed-agent/server.env \
  --working-directory=/opt/qwen-managed-agent \
  --property=StateDirectory=qwen-managed-agent \
  --property=StateDirectoryMode=0750 \
  --property="ReadWritePaths=/var/lib/qwen-managed-agent /srv/qwen-workspace" \
  --property=NoNewPrivileges=true \
  --property=PrivateTmp=true \
  --property=ProtectSystem=strict \
  --property=ProtectHome=true \
  /opt/qwen-managed-agent/bin/qwen-managed-agent-server --check
curl --fail http://127.0.0.1:8080/actuator/health
```

The preflight reads the configuration as the server does, and the server
also reads `application.yml` and `config/application.yml` in its working
directory beside the file `SPRING_CONFIG_ADDITIONAL_LOCATION` names, so
`--working-directory` must match the unit's `WorkingDirectory`. The sandbox
properties repeat the unit's, so the preflight sees the files the server sees:
the unit hides `/home`, `/root`, `/run/user`, and the host's `/tmp` and
`/var/tmp`, and writes only to its `ReadWritePaths`. Keep them in step when
you change the unit. The preflight prints a `config` row for each file it
read, and fails that row where the server would not start, or where this run
cannot check what it reads:

- a named file that does not exist;
- a file the service account cannot read;
- a file only the account running `--check` cannot read, or cannot reach past
  a directory on its path; the fix is then to run it as the service account;
- a YAML error, with its line, and with its file unless an import inside
  another file named it.

A file that holds a secret and that group or others can read gets a `WARN` row
with its `chmod 600`; a `WARN` does not fail the check.

`--check` binds the server's configured Spring port; the Broker has no
independent port. Its `workers` row warns about Runtime workers still running
from an earlier start, so run it while the service is stopped. While the
service runs, add `--online`: the `server-port` row then checks that listener,
and the `broker-url` row compares the Harness origin with the shared listener.
The `workers` row reports only workers a stopped server left behind, or is
skipped for a durable Broker, which adopts them.

## Why the kill modes differ

`KillMode=process` on the control plane leaves Runtime workers running when the
Broker restarts; the default `control-group` would terminate them with the
server. `KillMode=mixed` on the Harness terminates its tool processes with it.
Keep both settings unless an equivalent supervisor replaces them.

The same `KillMode=process` means `systemctl stop qwen-managed-agent-server`
signals only the main process: the unit reports inactive while Runtime workers
keep the state directory and Workspace, and a following start races them. Reap
them before restarting with
`systemctl kill --kill-whom=all -s TERM qwen-managed-agent-server`.

The JVM exits with status 143 after a clean shutdown on `SIGTERM`, so the unit
sets `SuccessExitStatus=143`; without it, every stop leaves the unit failed.

## Upgrade

Upgrade with the new distribution's `bin/qwen-managed-agent-upgrade`, as the
deployment guide's "Upgrade" section shows. It stops these units, reaps the
Runtime workers, backs up the database, Runtime state and configuration, and
starts the new release after its preflight passes. Its first `install` moves
`/opt/qwen-managed-agent` to `/opt/qwen-managed-agent-releases/<version>` and
puts a link in its place, so the units keep their paths. It never edits these
units: when its `check` reports a changed template, carry the change over and
run `systemctl daemon-reload` before `start`.

When upgrading from a release with a dedicated Broker listener, replace the old
`QWEN_MANAGED_RUNTIME_BROKER_URL` (default `http://127.0.0.1:4182`) with the
shared Managed Agent origin (the standalone default is
`http://127.0.0.1:8080`) and remove
`QWEN_MANAGED_AGENT_RUNTIME_BROKER_HOST`,
`QWEN_MANAGED_AGENT_RUNTIME_BROKER_PORT` and
`QWEN_MANAGED_AGENT_RUNTIME_BROKER_ALLOW_NON_LOOPBACK`, including their matching
YAML keys. Keep the Broker token unchanged. Rolling back to that older release
requires restoring its old URL and listener settings together from the
configuration backup; the deployment guide gives the matching configuration
pairs.

## Paths

- `/opt/qwen-managed-agent` — extracted distribution (read-only); after the
  first upgrade, a link to the installed release.
- `/opt/qwen-managed-agent-releases` — releases the upgrade installed, the
  previous one included.
- `/etc/qwen-managed-agent` — credentials and `application.yml`.
- `/var/lib/qwen-managed-agent` — Runtime state.
- `/srv/qwen-workspace` — Workspace; adjust `ReadWritePaths` when it moves.

## Extension execution

Execution is disabled by default. Enable package publishing separately, then set
`QWEN_MANAGED_AGENT_EXTENSION_EXECUTION_ENABLED=true`,
`QWEN_MANAGED_AGENT_EXTENSION_EXECUTION_MODE=linux-cgroup`, an absolute private
`QWEN_MANAGED_AGENT_EXTENSION_CACHE_DIRECTORY` outside Workspace storage, and
`QWEN_MANAGED_AGENT_EXTENSION_CGROUP_ROOT` to a writable delegated cgroup-v2
subtree on each LOCAL or SSH Runtime host. The service must receive delegation
from its administrator; a writable ordinary directory is insufficient. Missing
cgroup support fails activation; no process-group fallback is used.

Native macOS LOCAL requires explicit `developer-process-group` mode and an empty
cgroup root. Its receipt proves registered process groups only. It does not prove
that detached descendants were reclaimed and is not a production process-tree
profile. Recovery retains holds when the durable owner journal or stop proof is
missing or uncertain.

External Workspace preflight requires `developer-process-group` when managed
extension execution is enabled. It rejects other values, including `content-only`
(#17424). To manage packages on a files-only external Workspace, set
`QWEN_MANAGED_AGENT_EXTENSION_PACKAGES_ENABLED=true` and leave extension execution
disabled. Only extension execution requires the cache directory.
