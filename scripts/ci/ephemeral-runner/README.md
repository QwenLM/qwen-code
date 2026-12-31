# Ephemeral GitHub Actions runners

Each slot registers one just-in-time runner and runs it in a new container.
After at most one job, the manager removes the container and runner registration
before creating the next one. While the manager waits on a container it also
enforces a per-slot deadline and removes a container whose runner does not exit;
a manager crash is covered by reconciling leftover resources on the next start.

Each job has a separate Docker bridge with inter-container communication
disabled. Deleting the network is part of cleanup and a failure blocks slot
replacement. This does not itself prevent access to the host or private
networks: configure and verify the host's external egress controls separately.

Use a dedicated host for untrusted pull requests. Docker shares the host kernel;
jobs must not receive the host Docker socket, host directories, cloud instance
credentials, internal network access, or long-lived secrets. A runner label is a
scheduling selector, not an access-control boundary. Before enabling external
pull requests, verify they cannot select other sensitive runner pools.

## Build the image

The image supports Linux x64 and ARM64. Its Node base is pinned to an OCI index
digest and the runner downloads are checked against pinned SHA-256 digests.
Use BuildKit to select both the base image and runner architecture:

```sh
docker buildx build --platform linux/arm64 --load -t qwen-ephemeral-runner:trial scripts/ci/ephemeral-runner
```

BuildKit supplies `TARGETARCH`. With Docker's legacy builder, build on the target
architecture and pass its matching `TARGETARCH` explicitly (`amd64` or `arm64`).
That argument selects only the runner archive; it does not change the base image
architecture.

The runner image supports ARM64, but full PR CI on this image has not yet been
verified. The repository also selects ARM64 linters; verify the complete CI
toolchain before routing production work to either architecture.

Hosts with restricted upstream connectivity can set `DEBIAN_MIRROR`,
`PIP_INDEX_URL` or `RUNNER_RELEASE_URL` at build time. The runner archive is
still verified against its pinned digest when served from a mirror.

## Browsers in the image

The image bakes Chromium, its system libraries and ffmpeg. The lanes that
install browsers (`ci.yml`, `e2e.yml`, `web-shell-visuals.yml`) skip their own
install when `PLAYWRIGHT_BROWSERS_PATH` is set, and only this image sets it for
them, so a job on it needs no browser egress and no apt round trip for the
libraries. That holds for Chromium only: the image does not bake WebKit, and the
lanes that install `chromium webkit` (hosted `ubuntu-latest` and the persistent
ARM64 machines) still download both. A disposable container has no cache to
reuse: without this, every visuals job paid a fresh download, and on 2026-11-11
the upstream CDN served the browser at about 61 KB/s from the hz4/hz5 hosts — a
110 MB headless shell was still at 70% after six minutes when two jobs were
cancelled. The same object came from `cdn.npmmirror.com` at 8.9 MB/s on the same
host, which is why `PLAYWRIGHT_DOWNLOAD_HOST` defaults there. Set it to the
upstream CDN, or to an internal mirror, on a host that reaches one faster.

The mirror is incomplete: its `builds/cft/` starts at 148.0.7778.96, so it
carries 1.61.1's and 1.62.1's Chromium but not 1.58.2's 145.0.7632.6 (nor
1.58.2's non-CFT `builds/chromium/1208/`). The install loop therefore falls back
per version to Playwright's own CDN list, and logs which version it retried, so
the default host cannot fail the build on a version it does not mirror.

Size is the price. From the archives' Content-Length, the three versions are
about 0.92 GB of downloads, roughly 2.0-2.3 GB extracted, plus 2.2-2.5 GB for
the apt packages (Chromium's system libraries and ffmpeg) — estimates, not a
measured image delta; weigh them against the host's disk floor.

Every playwright the repository resolves picks its own browser revision, and the
tree currently carries three: 1.61.1 at the root and in Web Shell, 1.62.1 under
Browser Use, and 1.58.2 pulled in transitively. All three are baked, because the
integration lane installs browsers for Browser Use as well and would otherwise
download at job time. `PLAYWRIGHT_VERSIONS` overrides the list.

The list lives in the Dockerfile because this image's build context is its own
directory, so the lockfile is not available to it; the revisions are read from
each version's own `browsers.json` during the build, never written down.
`scripts/tests/verify-capture.test.js` compares the list against `pnpm-lock.yaml`,
so a dependency bump fails that test rather than silently leaving a revision to
be downloaded inside a job. The final layer asserts the font baseline, ffmpeg and
a launchable Chromium, and fails the build if any of them is missing.

## Interpreter archives in the image

The image also carries the two archives the standalone runtime regression runs
under: the pinned Node tarball and the pinned Bun tarball. This is the same
empty-cache problem as the browsers, but its failure mode is worse than a slow
job.

`Configure persistent standalone runtime cache (self-hosted)` in `ci.yml` points
`QWEN_STANDALONE_RUNTIME_CACHE` at `${HOME}/.cache/qwen-code/standalone-runtimes`.
On a persistent runner that is a host-wide directory, so each archive is
downloaded once per host. Inside a disposable container the same path is in the
container's own filesystem: on hz4 both archives sit under the runner user's home
on the host while the container's directory does not exist at all. Nothing is
ever reused, so every job downloads both.

When that download fails, no test fails. Each archive gets three attempts at
300 s each and then rethrows, the standalone step exits 1, and that becomes the
side lane's verdict — after every workspace suite and the whole scripts suite
have already passed. Job
[131062149608](https://github.com/QwenLM/qwen-code/actions/runs/43168498988/job/131062149608)
reads exactly that: both archives were downloaded — `runtime archive cached:` is
logged after the fetch writes the file back, not on a hit (a hit logs
`runtime archive reused from cache:`) — and then Bun timed out three times against
`registry.npmjs.org`, so the lane reported `Side lane exited with 1` under 2786
passing script tests. That is roughly 110 MB of downloads per job with nothing
reused. The unit lane's RPC retry cannot help, because the failure is not inside a
suite.

The archives are verified during the build against the published digests the
script already checks: Node's `SHASUMS256.txt` entry and Bun's npm
`dist.integrity`, per architecture. A mirror serving different bytes fails the
build rather than a job. `NODE_RUNTIME_MIRROR` and `BUN_RUNTIME_MIRROR` override
the two sources for a host that reaches an internal mirror faster;
`NODE_RUNTIME_VERSION` and `BUN_RUNTIME_VERSION` must stay equal to the pins in
`scripts/lib/standalone-runtime-pins.js`, which
`scripts/tests/runtime-archive-cache.test.js` enforces along with the digests.

The seed is not the cache. `QWEN_CI_BAKED_RUNTIME_CACHE` names a root-owned,
world-readable directory, while the cache has to be writable: reusing an archive
refreshes its mtime and a weekly sweep removes what no run has used for a week,
and both are wrapped in a catch, so pointing the cache at a read-only directory
would disable them silently. The entrypoint therefore copies the archives into
the job's own cache directory before the runner starts, skipping any name already
present. A copy that fails only logs: the fetch falls back to downloading exactly
as before.

About 110 MB of archives for the two interpreters on one architecture — measured
from the cached files on hz4 (57 MB Node, 53 MB Bun), against the 2 GB the
browsers already cost.

The two archives do not share a suffix: Node's is `.tar.gz` and Bun's is `.tgz`.
Anything that selects them — the build's count, the entrypoint's copy loop — has
to name both, because `*.tgz` matches only Bun. The suite therefore extracts
those selectors and runs them against the real filenames instead of asserting
that a pattern appears in the file: a loop that visits one archive exits 0
exactly like one that visits two, so reading the text cannot tell them apart.

For a real deployment, publish the image to a registry and configure its
immutable `repository@sha256:...` digest. A local `sha256:...` image ID may be
used for a trial. Runner and base versions need routine security updates.

## Configure the manager

Run one manager per execution host, using its local Docker socket or SSH from a
separate control machine. Give each host a unique `poolId`; matching runner
labels let GitHub share work without a central scheduler. `slots` is a per-host
limit, not a fleet total.
Runner display names use `ecs-qwen-<poolId>-<slot>-<suffix>`, with two-digit
slots and an eight-hex-character suffix, for example
`ecs-qwen-hz4-ephemeral-01-1a2b3c4d`. The suffix is fresh for every
registration, so a leftover registration that still owns an earlier name can
never reject a replacement with HTTP 422; each job also gets a fresh GitHub
runner ID, container and internal UUID for state and diagnostics. The
`ecs-qwen-` prefix preserves existing CI worker caps and timeouts. Restart
recovery accepts the suffixed form, earlier UUID-based runner names, and the
old `qwen-` prefix.

Install Docker, Node 22, `gh`, and `flock` on the host. The manager uses a
dedicated PAT supplied as `GH_TOKEN`. The account must administer the target
repository. Prefer a fine-grained PAT restricted to that repository with
Administration: write and a short expiry. GitHub currently requires this broader
permission for runner registration; it is not a runner-only credential. Some
organization or outside-collaborator policies prevent fine-grained access. Do
not silently replace it with a classic `repo` token, which can cover other
repositories the account can access.

Store `GH_TOKEN=<PAT>` in `/etc/qwen-ephemeral-runner/credentials.env`, owned by
root with mode `600`, inside the root-only configuration directory. The supplied
systemd unit loads this file; do not put it in shell history, config JSON, job
environments or the repository. Replace it and restart the service to rotate or
renew the token. The service fails startup if `GH_TOKEN` is missing. Docker child
environments are allowlisted; the manager passes one-time JIT configuration,
not its PAT, to the runner container. In same-host mode, host root and Docker
administrators can access the manager PAT; ordinary container isolation does
not protect it.

Copy `config.example.json` to `/etc/qwen-ephemeral-runner/config.json` and
replace the placeholders: repository, actual runner group ID, unique host/pool
ID, immutable image reference, and matching architecture and labels. Use a
label set matching the actual CI route. The current ARM64 pool registers only
`self-hosted` and `ecs-qwen-ephemeral`. Omitting generic Linux/ARM64 labels keeps
unrelated ARM64 jobs out of this pool. Validate the existing
CI jobs with these formal labels rather than a separate smoke workflow. The
example runs one slot; the manager accepts up to 64 slots per host, and the
pools on hz4 and hz5 run twenty slots each as of 2026-11-15 (hz4 maintained
thirty when this was written). Keep capacity conservative until real CI execution and resource use are stable. Restrict configuration and
credential directories to the manager account.

### Remote control over SSH (control plane / execution host separation)

To keep `GH_TOKEN`, state files, and logs off the untrusted execution host, run
`manager.mjs` on a separate trusted control machine (Linux or macOS) and set
`dockerHost` instead of `dockerSocket`:

```json
{
  "dockerHost": "ssh://runner-ctl@hz15"
}
```

`dockerHost` accepts `ssh://[user@]host[:port]` only (mutually exclusive with
`dockerSocket`, no embedded password). In remote mode the manager:

- passes `DOCKER_HOST` and `SSH_AUTH_SOCK` to `docker` while still stripping
  `GH_TOKEN` / `GITHUB_TOKEN` from both `docker` and `ssh` child environments;
- checks the remote Docker root disk over `ssh` (`df -Pk`) instead of reading
  the local filesystem;
- polls `docker inspect` every 5 seconds instead of holding one long-lived
  `docker wait` SSH session per slot;
- falls back to a PID lockfile when `flock` is unavailable (such as on macOS).

A control machine drives Docker entirely over SSH and therefore needs no Docker
daemon: install Node 22, `gh`, the Docker CLI (client only), and an OpenSSH
client. The shipped `qwen-ephemeral-runner.service` unit carries
`Requires=docker.service` and `After=docker.service` for the same-host
deployment. On a dedicated control machine without Docker, do not use that
unit as-is. For a foreground smoke check, source the credentials file first:

```sh
set -a; . /etc/qwen-ephemeral-runner/credentials.env; set +a
node scripts/ci/ephemeral-runner/manager.mjs /etc/qwen-ephemeral-runner/config.json
```

macOS ships no `flock`, so the manager uses the PID-lockfile fallback there.
For a persistent pool, use a host-local supervisor rather than an interactive
SSH session. On Linux, adapt the shipped unit by removing its Docker service
dependencies; keep its credentials, restart and drain settings. On macOS,
configure launchd to start and restart the manager and allow a SIGTERM drain.

Configure SSH connection multiplexing in the control machine's `~/.ssh/config`
for the execution host with a `ControlPath` (`ControlMaster auto`,
`ControlPath ~/.ssh/cm-%C`, `ControlPersist 60s`): without a `ControlPath`
OpenSSH opens a fresh connection per `docker` call rather than reusing a master
socket. Multiplexing and the manager's hardcoded `-o BatchMode=yes` both need a
passphrase-free key or a reachable local agent. On the execution-host alias,
set `ForwardAgent no` and `StrictHostKeyChecking yes`. Verify the host key
through a trusted provisioning channel before adding it to the control
machine's `known_hosts`. Restrict network rules so the execution host cannot
initiate connections back to the control machine.

The lock protects only one local state directory, not the remote pool across
machines. On cutover or rollback, disable automatic restarts and boot startup
on the old controller, then stop it with a drain and reconcile its slot state,
containers, and runner registrations before starting the replacement. After a
shared-host cutover, revoke the PAT formerly stored on the ECS host, remove its
credential files and copies, and use a fresh credential on the controller.

If the host requires an HTTP proxy for external access (GitHub, npm, etc.),
optionally add a `proxy` object to the config:

```json
"proxy": {
  "http": "http://proxy.example:7890",
  "https": "http://proxy.example:7890",
  "noProxy": "localhost,127.0.0.1,100.100.100.200"
}
```

Use the host's reachable address (not `127.0.0.1`) so containers can reach it.
The proxy URLs must not embed credentials (`user:pass@`): the values are
injected into every runner container, including containers that execute
untrusted fork PR jobs, so embedded credentials would be exposed. The
manager rejects such URLs at startup.
`noProxy` should include the cloud metadata endpoint (`100.100.100.200`)
to avoid leaking instance credentials through the proxy.

`ttlSeconds` now sets the age at which health checks begin; it is not a hard
container lifetime. Healthy idle runners stay available, and an assigned job
can finish even if the container was already near that age. After this age the
manager checks the recorded GitHub runner ID/name and online status every five
minutes. An unavailable, offline or mismatched registration logs `WATCHDOG ALERT`
and keeps the container. Job runtime limits belong to the workflow's
`timeout-minutes`, with lane-specific limits: visual capture currently allows
120 minutes on its self-hosted arms, while Managed Host retains its separate
90-minute pool ceiling.

Only a confirmed container exit triggers normal replacement. A failed
`docker wait` client is checked against Docker state and retried rather than
being treated as a job exit. The wait client has no age timeout and is cancelled
when monitoring ends. A stuck runner that cannot honor a GitHub cancellation
requires operator inspection and targeted recovery; an offline registration is
not proof that killing its container is safe. This deliberately trades automatic
age-based reclamation for avoiding interruption of live jobs.

A nonzero or unknown container exit status delays replenishment by 60 seconds;
a successful short job is replenished immediately. GitHub remains authoritative
for job success. Diagnostic export is best effort: stderr is not archived, and
output exceeding the capture limits is discarded.
`minDiskBytes` applies to the Docker data filesystem. Configure and verify
disk quotas or a dedicated data volume as appropriate for the host.

Failed cycles retry with jittered exponential backoff: 10 s doubling to a
60 s cap for ordinary failures (including permission-only 403). For 429 or
confirmed rate limiting (including secondary-rate-limit or abuse-detection
markers on any status) the pool honors positive numeric or future HTTP-date
Retry-After on non-2xx responses (2xx, zero and already-past values are
ignored) and exhausted Core reset times even beyond 300 s up to a two-hour
sanity bound,
falling back to 30 s doubling to a 300 s cap with jitter. A synthetic fallback
window may be shortened by a shorter Retry-After or an authoritative reset;
explicit longer retry deadlines are never shortened. Responses to requests
sent before a window expired do not alter the new window's supply or cooldown;
fresh non-2xx responses still honor Retry-After even when their reset header is stale.
A response whose reset header is older than the known window keeps the new
window's remaining supply and honors its Retry-After; without Retry-After the
exhausted response holds the known reset.
Confirmed rate-limit signals on a JIT failure whose status could still have
created a registration (3xx/408/5xx) retain a rejected cleanup anchor instead
of falling into the uncertain/lost-JIT fail-closed path. Shared retry deadlines
add up to 5 s of bounded post-reset wake jitter. Shutdown interrupts the wait.
The pool reserves two requests per slot
for reconciliation before requesting JIT or checking health. This estimate
cannot account for other clients or guarantee enough pages for cleanup.
At exhaustion keep the state directory intact: reconciliation retries after
reset, including when Fleet remains draining. No extra quota probes are sent.

`stallAlertSeconds` (default 1800, thirty minutes) sets how long a slot may
repeat the same failure before the manager logs `STALL ALERT` instead of the
ordinary retry line. The threshold is wall-clock, so it holds under any retry
cadence. The clock resets whenever a cycle succeeds, the failure changes, or
the slot waits out a future rate-limit retry time: a quota reset cooldown is
expected, so neither the cooldown nor the quota failure after it counts as a
stall. Sustained rate-limit failures therefore keep logging ordinary retry
lines rather than stall alerts; watch the budget diagnostics for prolonged
quota starvation. Each stall episode alerts once. Because the check happens
when a failure is observed, the alert lands on the first failure at or after
the threshold, so the reported duration is the threshold rounded up to the
current cadence. A stall alert means the slot is serving no jobs and needs
reconciliation; the manager keeps retrying and never exits on its own, so
systemd does not restart it. Alert on that journal marker rather than on
service state.

`drainTimeoutSeconds` (default 0, disabled; the example config sets 1800)
turns SIGTERM into a drain instead of a fixed grace deadline. Replenishment
stops immediately, and a slot holding an assigned job keeps serving until that
job's ephemeral runner exits on its own. A slot whose container shows no
`Runner.Worker` process for two consecutive five-second polls is retired before
its container stops: the manager deletes the runner's GitHub registration and
treats an accepted DELETE as the point at which the runner can no longer be
assigned work. That gate is what covers the gap between the last idle probe and
`docker rm -f` — a job assigned there would otherwise be killed by the removal.
A refused retirement keeps the container draining and restarts the idle window:
422 (GitHub still reports the runner busy) means a job may have just been
assigned, 403/404/429 is an unknown answer subject to the same pool budget,
and any other failure fails closed.
The drain window is added to `shutdownGraceSeconds`, which remains the final
forced-cleanup bound. The combined window cannot exceed 2,147,153 seconds.
This leaves 300 seconds for systemd cleanup and 30 seconds for the stop command
within the CLI timer limit. Keep the sum below the unit's `TimeoutStopSec` (the
supplied unit allows 55 minutes). A job that outlives the window is stopped and
the slot logs `drain window elapsed`, so size the window against the longest
routed job. JIT labels are read-only, so removing the scheduling label is not an
available drain mechanism: the registration DELETE is the stop signal, and the
worker poll is what keeps that attempt from firing while a job is running.
Record the deployed commit and manager checksum together; update them only
after installing that exact source.

Upgrading: `stallAlertRetries`, the earlier retry-count threshold, is no longer
read. A config that still carries it has no effect and falls back to the
1800 s default, so set `stallAlertSeconds` explicitly if you had tuned it.
The flock target moved from `manager.lock` to `manager.lock.flock`. The two
versions do not exclude each other. On both upgrade and rollback, stop the
running manager and let its drain finish before starting the replacement.

If startup reports that `manager.lock.reclaim` already exists, another
manager is reclaiming a stale lock or was interrupted while doing so. Stop
all managers using that state directory before removing the empty
`manager.lock.reclaim` directory, then start one manager.
If startup instead refuses a live PID in `manager.lock`, check that the PID
belongs to the manager for this state directory. If it was reused by an
unrelated process, stop all managers using the directory and disable their
automatic restarts before removing the stale `manager.lock` file.

## Optional managed fleet (local execution host)

Use `fleet.mjs` **instead of** the standalone `manager.mjs` command/service.
If the standalone unit is installed, run
`sudo systemctl disable --now qwen-ephemeral-runner.service` and wait for
drain to finish. Skip the standalone service instructions below. Otherwise
the service can restart on boot and compete with fleet for the pool lock.
Use one paired node and one unique pool ID
per dedicated host. Give each pool its own persistent, host-local `stateDir`;
never share or copy it between nodes. Use local Docker (`dockerHost` is
rejected). Keep both scripts together. The repository, restricted
runner group, labels, image and slot limit come only from the local manager
configuration. Obtain operator approval before allowing real registration.

Optional: set `"observeJobs": true` in the local manager JSON only if the existing GitHub.com authorization already permits **Actions: read** on the configured repository and the paired owner may see job names, PRs and branches. Default off. Busy slots share a scan per manager (at most six GETs every 30 seconds). Missing permission, insufficient budget, incomplete lists or ambiguous matches leave details unknown. The views link to GitHub; the manager never fetches job logs.

For **Runner Fleet Smoke**, use an approved isolated repository and a runner
group restricted to that workflow. Confirm the restriction with the operator
before registering. Replace the example labels with
`["self-hosted", "Linux", "qwen-managed"]` and use the approved group ID.
The manual job checks Linux and Node.js 22 or newer.

For a new host, have the control host operator issue a one-time enrollment
token for the intended owner. Use **Pair device → Enrollment token** in
the full remote compute nodes card, or send an authenticated
`POST /v1/personal-workers/enrollment-tokens` with body `{}` to the local
Serve management endpoint using the primary credential. Transfer only the
returned `enrollmentToken` to the manager account over a private channel.
In Bash on the runner host, enter it at the prompt (skip if already paired).

```bash
mkdir -m 700 "$HOME/runner-empty-root"
read -rs -p 'Enrollment token: ' enrollment_token
printf '%s' "$enrollment_token" | qwen worker connect --server https://gateway.example.org --no-shell --root "$HOME/runner-empty-root" --token-stdin
unset enrollment_token
```

No `qwen worker start` or worker service is needed. Keep the paired JSON and
GitHub credentials readable only by the manager account, outside workspace
roots and container mounts. Supply the actual config path if pairing used
`--config`. Fleet requires HTTPS or loopback HTTP and refuses redirects.
Use this foreground command for a supervised trial only.

```sh
set -a; . /etc/qwen-ephemeral-runner/credentials.env; set +a
node scripts/ci/ephemeral-runner/fleet.mjs /etc/qwen-ephemeral-runner/config.json "$HOME/.qwen/personal-worker.json"
```

This foreground command does not survive a logout or reboot. For continuous
operation, copy the supplied unit to `qwen-runner-fleet.service`, install
both scripts in its working directory and replace its `ExecStart` with
`/usr/bin/env node /opt/qwen-ephemeral-runner/fleet.mjs /etc/qwen-ephemeral-runner/config.json /absolute/path/to/personal-worker.json`.
Use the paired account and its actual paths. Start after Docker and network
readiness. Keep the credentials file, restart policy and `KillMode=mixed`. Set
`TimeoutStopSec` above `drainTimeoutSeconds + shutdownGraceSeconds` with
time for final cleanup. Run `systemctl daemon-reload` and enable only the
fleet unit with `systemctl enable --now qwen-runner-fleet.service`.

At startup and after shutdown of a manager, fleet takes the manager lock
and reconciles slots with local state files, identity markers, containers
or networks.
This runs even when disabled, without provisioning runners. Failed cleanup
keeps the node draining and retries before accepting grants. A clean host
reports stopped. Stopped hosts normally report every 10 seconds. Running hosts
schedule the next check within 6.5 seconds of a grant. The 15-second lease is
re-armed after the host storage check and allows 8 seconds for the local probe,
5 seconds for the report and scheduling slack. Busy hosts may
report sooner to refresh runner identities, start a due job scan or
publish a new match. The 30-second scan limit still applies. Check the node's
persisted enablement before starting: a previous grant may still be enabled.
Only an affirmative report response starts or renews the manager. Capacity
is advisory: CPU, memory and free space on the local `stateDir` filesystem,
not remote Docker capacity. Docker root free bytes and free inodes are separate.
Fleet checks `minDiskBytes` and optional positive `minFreeInodes` there before
provisioning and on reports. Missing required readings or insufficient space
block starts and drain the pool until recovery. Cleanup continues while blocked.

Optional local policy example: `"storage": {"mode":"soft","bytes":32212254720,"inodes":500000}`.
Omit `storage` for observation only. Limits are positive integers per writable
layer. `soft` is sampled, not isolation. `hard` requires overlay2/XFS and passes
`--storage-opt size=<bytes>` at create, checking Docker's recorded value before
start. Capability probe failures reject new starts and replenishment without draining
already-running quota-verified slots or latching quota. A storage option
refusal or a successful readback with a missing or mismatched size latches
quota and stops the pool. Other create or inspect errors prevent that slot
from starting and follow its normal retry policy. Once Docker root is
readable, a low or missing host reserve still drains when the capability probe
is unavailable.
Configuration readback is not a write-to-exhaustion test. Inodes are always a
soft budget. Neither policy covers logs or volumes.
Both new options require `fleet.mjs`; standalone and SSH managers reject them.

Layer peaks are maxima across live runners, not host totals. SizeRw and GNU
`du --inodes` on UpperDir are sampled about every 10 seconds by a per-slot timer
with a one-second scheduler, independent of monitoring-loop network stalls. Missing GraphDriver
reads null without discarding SizeRw; only an inode budget requires UpperDir.
Inaccessible layers or slow scans can leave optional measurements unknown. With
an inode budget, a failed scan retries after 250 ms. If GNU `du` then reports
a vanished child under UpperDir, the final retry follows after 500 ms. Failed
scans never contribute partial counts. Only one layer scan runs per slot
at a time, so a hung scan cannot be renewed by later ticks. A replacement scan
started while the prior sample is still valid extends that sample once through
the scan. Required measurements (soft bytes or configured inodes) that are
missing or expire after the latest scan start stop replenishment and drain, just
like reaching a budget.
Advisory metrics alone never trip this latch. Runtime single-slot cleanup failures retain their state
and retry on that slot; startup and post-shutdown cleanup failures still keep
the pool draining until clean. After a sampling, budget or hard quota
trip, inspect the host and cleanup alerts before restarting
fleet to clear the latch. A saved grant alone cannot clear it.

Disable the node to drain. Local resource probes have a separate 8-second bound;
the 15-second lease is re-armed when each report attempt begins, the 5-second
report timeout starts after probes complete, and a probe timeout reports its own
reason. A rejected, invalid or
timed-out report also stops replenishment. In-flight jobs get the existing `drainTimeoutSeconds`
plus `shutdownGraceSeconds` window, followed by cleanup. Reports continue
while draining; re-enabling requires a current grant revision and the manager
starts only after cleanup completes. An expired report needs a fresh grant.
SIGTERM or SIGINT drains running slots and also stops an in-progress
cleanup-only reconciliation while draining at its next cleanup step, exiting
without changing the saved enablement. If a runner settlement is still pending
during shutdown, fleet logs that cleanup is deferred, retains the slot record,
sends one bounded final `draining` report with the pending cleanup count, and
exits zero; non-deferred cleanup failures are retried once and exit nonzero if
resources still cannot be verified clean. Restart after changing either
configuration or rotating the device token. After changing the label set or
slot count or rotating the token, refresh **Local service status** and enable
the host again. Label order and repository or pool ID casing do not affect approval.
Recovery also cleans up slots above a reduced limit before starting new ones.
To switch pools or replace a node, first disable the original node and wait
for it to report `stopped` after cleanup with its original repository and pool
ID. If you already changed the configuration, restore it for this step. Draining,
report expiry and revocation alone keep the binding. If the node can no longer
confirm cleanup, pair a new node with a new pool ID.

Different tenants can use the same repository and pool ID. The dashboard
shows the configured ID. In fleet mode the manager uses a stable
`fleet-<32 hex digits>` pool name derived from the paired node ID, repository
and pool ID for GitHub registrations, Docker labels and logs. This keeps
orphan cleanup scoped to the pairing. Stop the old manager before re-pairing.
Fleet records the repository and derived name in `stateDir/fleet-pool.json`.
It keeps retired pool IDs there while their diagnostics remain in `logDir`.
Current and retired pools from that state directory share the seven-day,
100 MiB retention limit. Other pools sharing `logDir` are excluded.
On the same host, keep that directory, Docker daemon and access to the old
repository so a replacement can retire crash leftovers before taking over.
If upgrading from a version without this file, finish cleanup under the old
pairing first. Also finish standalone cleanup before switching to fleet.

To switch back to standalone mode, drain the fleet and stop its service first.
Keep the same local Docker daemon, state directory and repository access.
The standalone manager retires resources recorded in `fleet-pool.json`
before removing that marker. A failed cleanup leaves the marker for retry.
While retired diagnostics remain, the standalone manager tracks their pool
IDs in `stateDir/retired-fleet-pools.json`. It resumes pruning on restart
and transfers those IDs back to the fleet marker when fleet mode resumes.
Finish this step locally before switching to remote Docker.

If cleanup reports an invalid `slot-N.json`, the manager stays in drain.
Stop it and compare that slot's Docker containers, networks and GitHub runner
registration with the recorded pool. Reconcile the resources and move the
invalid file aside only after confirming no job or registration remains.

## Install and operate

Install `manager.mjs` in `/opt/qwen-ephemeral-runner/`, install the supplied
unit in `/etc/systemd/system/`, and create the configured state/log directories
with permissions restricted to the manager account. From the trusted checkout:

```sh
sudo install -d /opt/qwen-ephemeral-runner
sudo install -d -m 700 /etc/qwen-ephemeral-runner /var/lib/qwen-ephemeral-runner /var/log/qwen-ephemeral-runner
sudo install -m 644 scripts/ci/ephemeral-runner/manager.mjs /opt/qwen-ephemeral-runner/manager.mjs
sudo install -m 644 scripts/ci/ephemeral-runner/qwen-ephemeral-runner.service /etc/systemd/system/qwen-ephemeral-runner.service
```

Finish the configuration and PAT setup above before starting. A Docker-authorized user
has host-level power; the unit is intended for a trusted dedicated host.

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now qwen-ephemeral-runner.service
sudo systemctl status qwen-ephemeral-runner.service
sudo journalctl -u qwen-ephemeral-runner.service -f
```

The supplied same-host systemd unit restarts an unexpectedly exited manager
after ten seconds, including a clean exit. An explicit `systemctl stop`
leaves it stopped. This is process
supervision, not hang detection; inspect the journal and runner availability if
slots are not replenishing.

Stopping the service stops replenishment, waits up to the configured grace
period, and cleans up its containers. The next start reconciles abandoned
resources first. A cleanup or ambiguous registration error blocks that slot;
inspect its state and GitHub runner list before manual reconciliation. Never
remove unrelated runners or run a global Docker prune.

A container or network whose slot state was lost is reconciled from its
`qwen.instance` label, so an interrupted `docker create` no longer wedges the
slot permanently. If a Docker inspection fails, the manager retries before
removing any orphan containers or networks. A single surviving network
may carry only one of several identities needed to finish cleanup.
With no slot state, every leftover in the slot's namespace
is an orphan. Registrations are swept by the slot's naming scheme only when
every leftover `qwen.instance` label is this slot's full 36-character UUID
identity and GitHub reports each match offline; this relies on each host
having a unique `poolId`, so the prefix cannot name another host's runners.
When labels disagree but are all identifiable, the whole pile is removed;
online or unknown-status matches keep one labelled network anchor per
identity until the registrations settle offline, without deleting them early.
A foreign, missing, or legacy eight-character identity label is not accepted
for identity-less sweeping. The manager skips registration cleanup, reports
that manual reconciliation is required, removes the orphan containers and
keeps any existing networks. The label carries the instance name, not
the registration's display name, so
recovery matches registrations under both the bare display name written by
older versions and the current suffixed one; an ambiguous match still blocks
the slot rather than deleting anything. A label-recovered match (no recorded
registration name or id) is only deleted when GitHub explicitly reports it
offline; an online, status-less or unknown-status match blocks the slot
instead, because it may belong to a live runner outside this host's view. That
refusal never keeps the container: a retained container would keep its own
runner heartbeating, so an online match backed by this slot's leftover runner
could never reach offline and the refusal would sustain itself. The containers
are removed and a labelled network is kept (or created first, when the pile
had none) as the retry anchor — nothing about a label-recovered identity is
written to a state file, so that network is what brings the slot back into
cleanup on the next cycle. A permanent identity refusal (an ambiguous or
mismatched identity) reclaims the containers the same way and keeps reporting
the same error from the network anchor until a human reconciles; it never
deletes a registration. Because the containers are gone by the time anyone
investigates a wedged slot, the diagnostics to inspect are the `.log` and
`.tar` exports written to the log directory before the refusal, not a live
container. A runner deletion GitHub rejects (for example while it
still reports the runner busy) keeps either the slot state or, for a
label-recovered identity, the network anchor, and is retried, instead of
dropping the only record that can remove the registration. The identity-less
sweep deletes registrations before removing the resources for the same
reason: a rejected deletion is still retried on the next cycle while the pile
remains. A manager that has already lost the pool lock records the rejection
in a separate identity-scoped marker instead of rewriting shared slot state,
so a successor's record cannot be overwritten. A slot record replaced without
lock loss is handled the same way: provisioning and cleanup preserve successor
resources and roll back only this manager's own runner, container and network;
rejected or ambiguous JIT failures persist an identity-scoped marker for later
reconciliation, and the manager stops instead of adopting the successor on the
next cycle. Cleanup checks the marker against its filename, pool and slot.
It keeps invalid records for manual reconciliation and processes markers
that arrive during a deletion in a new pass. A definitive JIT rejection
never authorizes deleting a matching registration, even at zero quota.
If filesystem failures prevent
persisting the rejected marker, or a reconciled registration is deleted but
the slot record cannot be removed, the manager (shared across fleet manager
replacements) remembers that identity for its retries; after a restart the
unmarked preflight fails closed for manual reconciliation.

```sh
sudo systemctl stop qwen-ephemeral-runner.service
```

The existing CI routes untrusted fork PR build, Linux unit tests, lint and no-AK
integration jobs directly to the formal ARM64 disposable label set. No
repository-variable switch, configuration relay or manual smoke workflow is
needed. Under that first stage, trusted and same-repository PRs retained their
existing routes. GitHub queues excess jobs; the manager replaces completed
runners within ten fixed slots, without demand-based autoscaling.

Update 2026-11-11: two more pool consumers, both credential-free PR jobs that
run PR code with a read-only token. Web-shell Visuals capture uses this pool for
every PR, and the Managed Host bundle build uses it on `pull_request` events
only — its post-merge push and manual runs, and the credential-bearing Visuals
publisher, stay GitHub-hosted. Size the pool for these lanes as well: they now
arrive on same-repository PRs, not only untrusted forks.

Update 2026-11-15: the Managed loop lane and the Managed Host bundle build no
longer send same-repository or OWNER/MEMBER/COLLABORATOR pull requests here —
those run on the persistent x64 fleet, and only untrusted fork pull requests
keep this pool. Web-shell Visuals capture still uses it for every PR
(superseded on 2026-11-29, below). Size the
pool for untrusted fork traffic, not for a same-repository share. Their rollback lever is
`MAINTAINER_ECS_RUNNER_DISABLED=true`, which the `ci.yml` `pr_test_runner`
selector below does not control. Details:
[disposable container runners design](../../../docs/design/2026-11-07-ephemeral-container-runners.md).

Update 2026-11-29: Web-shell Visuals capture joins the same split, so this pool
now serves untrusted fork pull requests only — no lane sends a trusted or
same-repository PR here any more. The trigger was an empty pool: the label had
zero registered runners while `MAINTAINER_ECS_RUNNER_DISABLED` was `false`, so
every capture queued forever (354 runs between 2026-11-24 and the rerouting,
zero successes). The
capture's trusted arm now takes the persistent `ecs-qwen` fleet. Sizing this
pool is therefore a fork-traffic question alone — but note that the fork arms
of this pool's consumers, `ci.yml`'s `pr_test_runner` included, still queue
until the pool is restored (#16514). Details, the unsplit 90-minute ceiling (the
fleet has no baked Chromium) and the `RUNNER_TEMP` clearing the fleet's
job-surviving temp dir requires: [disposable container runners design](../../../docs/design/2026-11-07-ephemeral-container-runners.md).

Update 2026-12-01: the visual capture budget rises from 90 to 120 minutes on
both self-hosted arms. The upstream maintainer kill-switch hosted fallback
stays 45, and Managed Host keeps its separate ceilings. A copied workflow
running in a foreign repository is skipped by the capture job's job-level
`github.repository == 'QwenLM/qwen-code'` guard; it does not actually select
`ubuntu-latest` with 120. The timeout expression has no repository term, so
that job guard is load-bearing and unchanged. No new fork trust or ownership
rule is introduced. See the
[budget update](../../../docs/design/2026-11-07-ephemeral-container-runners.md#capture-budget-update-2026-12-01)
for the repeated 90-minute cancellations and the job-level guard rationale.

The base is independently shallow-cloned, so its staging step imports the PR
head object locally before comparing the production tree; a missing head object
is not mistaken for a production no-delta. Its staging helper executes from the
head checkout, not from the older base checkout. Except for the capture recipe, its
meta-test and accompanying docs, every other repository input must match the
base, including aliased runtime dependencies in other packages. A compatible
backport updates only the corrected spec. The new upstream
exec-tool-code-view.spec.ts is injected only when missing, and is the one
additional scenario accepted alongside that correction; any other coupled
helper changes preserve the base files. A head deletion still preserves the
historical fixture.

The staging step publishes layout and touch-menu signatures separately. It
recognizes the current 85% layout without inline Pin and the historical 70%
layout with inline Pin. Comments and quoted strings are not treated as layout
signatures; mixed-width or unrecognized layouts produce `unknown`, never a
forced legacy decision. Only an explicitly identified historical layout keeps
legacy width and inline-Pin expectations. Current, touch-integrated layouts
retain the current 85% and action-sheet assertions.

`baseIncludeSessionList` is computed after staging. Coarse-pointer width rules
are considered separately from fine-only conditions, and unrecognized inline-action forms do not prove that inline Pin is absent. Before capture includes the
mobile scene only when the layout is recognized, that scene exists as a
regular file, and—for a current layout—the final fixture declares base-layout
capabilities; copy success alone does not make an incompatible spec eligible. Additional unsupported media/support constraints keep layout unknown, and a production/runtime delta keeps a missing mobile scenario out of the base. Degradation
that retains a protocol-unaware current-layout fixture skips only its
incompatible before scene. Unknown or missing output makes the selector exclude
only that scene, including when base already carries the old spec, while other before
scenarios and all after captures continue. A compatible newly injected scene is
included; a missing or rolled-back scene is not.

New scenarios/helpers are staged into sibling temporary files before any are
moved. If any required copy or rename fails, files newly injected by that group
are rolled back and their temporary files are removed without deleting existing
base files, and the subsequent compatible backport is not attempted. A directory
or other unsuitable scenario target stops that group with one warning rather
than retrying a failed replacement. A compatible single-scenario backport keeps
its own atomic sibling-copy replacement.

Layout recognition evaluates direct width/min-width declarations on the
recognized sidebar selectors in a single source-order pass (`!important` and
`inline-size`/`min-inline-size` fail closed to `unknown`). Conditional current
widths come from a root-level pure `@media(pointer:coarse)` query or the
historical root-level `@media(hover:none)and(pointer:coarse)` (in either
feature order, including equivalent single-line blocks with one or more rules
or compact `}@media`), while bare `@media(hover:none)` stays `unknown`. A
non-85% coarse override, a root sidebar width after a coarse 85% block, or
mixed root 70% and 85% widths fail closed to `unknown`, while unrelated media
cannot hide a known root-level 70% or 85% width. Selector
lists or other unsupported selectors whose subject targets `.sidebar`
(single- or multi-line), unrecognized nested contexts, `@media` blocks nested
inside a sidebar rule, unrelated selectors or properties, and ambiguous
inline-action declarations (missing/duplicate matches, missing `=`, or
non-literal initializers) cannot establish
compatibility independently; descendant rules targeting child elements under
`.sidebar` do not falsify sidebar width. The desktop session-title assertion
keeps `>120` on current/after layouts and applies an explicit `>100`
compatibility bound only on confirmed `LEGACY_BASE_LAYOUT` captures (historical
baseline `39f15664e3a` rendered 108px with inline Pin). Every missing-scenario
injection now depends on the same exclusion-aware runtime comparison, wholly
new subsets of supported scenarios/helpers (including adding both mobile and
exec specs when the density helper already exists) are allowed together, and a
modified or deleted exec scenario retains coupled base inputs.

The real Git regressions now cover 80 staging invocations, including these
failure paths, historical `hover: none` + `pointer: coarse` transition layouts,
non-85% coarse and post-coarse root overrides, compact `}@media`, strict
inline-action literal checks, simultaneous mobile+exec additions,
grouped/multiline selectors, compact multi-rule blocks, nested
media inside sidebar rules, dangling-symlink target rejection, unknown-layout
injection skipping, mixed-width and comment-only layouts, the historical 0.7
spelling, supported/unknown helper changes, and the base-before selection with a
missing output. They verify exact injected scenario/helper contents, the full
routing/profile matrix, and cleanup and rollback without mixed base fixtures.
Fetch, comparison and copy failures emit warnings, and staging continues
best-effort rather than discarding the available after-preview.

Repository variables are unavailable in fork-triggered CI. Existing global
overrides still work in contexts where their values are available, but cannot
be relied on to roll back these fork jobs. To roll back, change the fork branch
of the CI selector to `pr_test_runner='["ubuntu-latest"]'` while retaining
`lint_runner="${pr_test_runner}"`, and deploy that workflow change. Cancel
already-selected work and trigger fresh CI using the updated workflow; reruns
of saved older workflows retain their old routing. Jobs do not migrate
automatically. Dedicated-host/network and runner-access-policy limitations
remain tracked in #16514.

The same fork limit applies to the two web-shell lanes: a fork run cannot read
`MAINTAINER_ECS_RUNNER_DISABLED`, so its escape is editing that lane's `runs-on`
selector on `main` and triggering a fresh event. The switch does reach their
same-repository runs.

## Host-side zero-key OpenAI pool proxy

External fork PR reviews run automatically on untrusted pull requests. To give
those runs multi-upstream pool routing and shared 429 failover without placing
real upstream model API keys inside untrusted containers, run
`.github/scripts/ci/review-openai-proxy.cjs` as a hardened host-side systemd
service listening only on the Docker bridge IP (`172.17.0.1:17892`):

- **Zero real upstream keys in containers**: when the repository sets both the
  `HZ15_OPENAI_PROXY_TOKEN` secret and the `QWEN_FORK_OPENAI_PROXY_URL`
  variable (for example `http://172.17.0.1:17892`), `qwen-code-pr-review.yml`
  withholds `REVIEW_OPENAI_API_KEY`, `REVIEW_OPENAI_API_KEY_CANARY`, and
  `QWEN_OPENAI_POOL_JSON` from untrusted fork jobs. The container's root-owned
  loopback proxy authenticates to the host-side proxy with the bridge-scoped
  token and forwards `x-qwen-pool-seed: <PR_NUMBER>`.
- **Isolation boundaries**: the host-side proxy runs under `DynamicUser=true`
  with `LoadCredential=` reading root-only `0600` credential files, accepts
  connections only from `br+` bridges (all non-`br+` traffic is rejected by
  `iptables`), caps per-container concurrent connections at 32 (`xt_connlimit`),
  enforces a `10s` header timeout (with a `5s` sweep interval, closing stalled
  partial-header connections within ~`15s`) and a `5s` keep-alive timeout
  against Slowloris stalls, rejects unauthenticated requests (including
  non-review fork jobs on the same host) with `401` before reading the request
  body, and allows only `/chat/completions` and `/responses` (`403` otherwise).

### Install the host-side pool service

On the execution host (requires Node.js `>=22` and `systemd >=250`):

```sh
sudo install -d -m 0755 /usr/local/lib/qwen-hz15-openai-pool
sudo install -d -m 0700 /etc/qwen-hz15-openai-pool
sudo install -m 0755 .github/scripts/ci/review-openai-proxy.cjs \
  /usr/local/lib/qwen-hz15-openai-pool/review-openai-proxy.cjs

# Place the upstream pool JSON array (same schema as QWEN_OPENAI_POOL_JSON)
# at /etc/qwen-hz15-openai-pool/pool.json with mode 0600, and generate a
# bridge-only bearer token:
sudo sh -c 'umask 077 && openssl rand -hex 32 > /etc/qwen-hz15-openai-pool/token'
```

Write `/etc/qwen-hz15-openai-pool/env` (`0644`):

```ini
OPENAI_PROXY_BIND_HOST=172.17.0.1
OPENAI_PROXY_PORT=17892
UPSTREAM_POOL_RUNNER_ENV=self-hosted
UPSTREAM_POOL_WEIGHTS=pai-eas-1=35,pai-eas-2=35,bailian-1=15,bailian-2=15
OPENAI_PROXY_PER_REQUEST_SEED=1
OPENAI_PROXY_TIMEOUT_MS=240000
OPENAI_PROXY_COOLDOWN_MS=60000
```

Install `/etc/systemd/system/qwen-hz15-openai-pool.service` (`0644`). If the
host runs an optional persistent network-isolation unit (such as a local
`qwen-ephemeral-network-guard.service` that inserts the catch-all
`INPUT -i br+ -j REJECT` rule), keep `Wants=`/`After=` ordered after it so the
bridge `ACCEPT` rule stays above the catch-all `REJECT`; on a fresh host without
that unit, the unit below starts cleanly with only `docker.service`:

```ini
[Unit]
Description=Zero-key multi-upstream OpenAI pool proxy for Qwen ephemeral runners
Requires=docker.service
Wants=qwen-ephemeral-network-guard.service
After=docker.service qwen-ephemeral-network-guard.service
PartOf=docker.service

[Service]
Type=simple
EnvironmentFile=/etc/qwen-hz15-openai-pool/env
LoadCredential=pool:/etc/qwen-hz15-openai-pool/pool.json
LoadCredential=token:/etc/qwen-hz15-openai-pool/token
Environment=UPSTREAM_POOL_FILE=%d/pool
Environment=PROXY_TOKEN_FILE=%d/token
ExecStartPre=/usr/local/bin/node --check /usr/local/lib/qwen-hz15-openai-pool/review-openai-proxy.cjs
ExecStartPre=+/bin/sh -ec 'iptables -w -C INPUT ! -i br+ -d 172.17.0.1/32 -p tcp --dport 17892 -m comment --comment qwen-hz15-openai-pool -j REJECT || iptables -w -I INPUT 1 ! -i br+ -d 172.17.0.1/32 -p tcp --dport 17892 -m comment --comment qwen-hz15-openai-pool -j REJECT'
ExecStartPre=+/bin/sh -ec 'iptables -w -C INPUT -i br+ -d 172.17.0.1/32 -p tcp --dport 17892 -m comment --comment qwen-hz15-openai-pool -j ACCEPT || iptables -w -I INPUT 1 -i br+ -d 172.17.0.1/32 -p tcp --dport 17892 -m comment --comment qwen-hz15-openai-pool -j ACCEPT'
ExecStartPre=+/bin/sh -ec 'iptables -w -C INPUT -i br+ -d 172.17.0.1/32 -p tcp --dport 17892 -m connlimit --connlimit-above 32 --connlimit-mask 32 -m comment --comment qwen-hz15-openai-pool -j REJECT --reject-with tcp-reset || iptables -w -I INPUT 1 -i br+ -d 172.17.0.1/32 -p tcp --dport 17892 -m connlimit --connlimit-above 32 --connlimit-mask 32 -m comment --comment qwen-hz15-openai-pool -j REJECT --reject-with tcp-reset'
ExecStart=/usr/local/bin/node /usr/local/lib/qwen-hz15-openai-pool/review-openai-proxy.cjs
ExecStopPost=-+/usr/sbin/iptables -w -D INPUT -i br+ -d 172.17.0.1/32 -p tcp --dport 17892 -m connlimit --connlimit-above 32 --connlimit-mask 32 -m comment --comment qwen-hz15-openai-pool -j REJECT --reject-with tcp-reset
ExecStopPost=-+/usr/sbin/iptables -w -D INPUT -i br+ -d 172.17.0.1/32 -p tcp --dport 17892 -m comment --comment qwen-hz15-openai-pool -j ACCEPT
ExecStopPost=-+/usr/sbin/iptables -w -D INPUT ! -i br+ -d 172.17.0.1/32 -p tcp --dport 17892 -m comment --comment qwen-hz15-openai-pool -j REJECT
DynamicUser=true
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
MemoryMax=2G
CPUQuota=200%
TasksMax=256
LimitNOFILE=4096
Restart=on-failure
RestartSec=3s

[Install]
WantedBy=multi-user.target
```

Enable and verify:

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now qwen-hz15-openai-pool.service
sudo journalctl -u qwen-hz15-openai-pool.service -n 20 --no-pager
```

### Wire GitHub settings, rotate keys, and roll back

1. **Sync the bridge token** (never echo the token to terminal logs) and set the
   repository variable:
   ```sh
   ssh root@<exec-host> 'tr -d "\r\n" < /etc/qwen-hz15-openai-pool/token' \
     | gh secret set HZ15_OPENAI_PROXY_TOKEN --repo QwenLM/qwen-code
   gh variable set QWEN_FORK_OPENAI_PROXY_URL --repo QwenLM/qwen-code \
     --body 'http://172.17.0.1:17892'
   ```
2. **Verify from a disposable `br+` container** before routing traffic: confirm
   non-`br+` access to `172.17.0.1:17892` is rejected, unauthenticated requests
   return `401`, `/v1/models` returns `403`, and an authenticated
   `/v1/chat/completions` probe returns `200`.
3. **Rotate upstream pool keys**: update `/etc/qwen-hz15-openai-pool/pool.json`
   (`0600`) and run `sudo systemctl restart qwen-hz15-openai-pool.service`
   (update `QWEN_OPENAI_POOL_JSON` separately if trusted lanes share the same
   pool).
4. **Rotate the bridge token**: overwrite `/etc/qwen-hz15-openai-pool/token`,
   re-run the `gh secret set HZ15_OPENAI_PROXY_TOKEN` pipe above, and restart
   `qwen-hz15-openai-pool.service`.
5. **Emergency rollback**: clear or delete `QWEN_FORK_OPENAI_PROXY_URL` to
   immediately fall back to the single-endpoint fork proxy without editing
   workflows.
