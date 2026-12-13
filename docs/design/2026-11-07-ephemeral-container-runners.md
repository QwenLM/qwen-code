# Ephemeral container runners for external PRs

[English](2026-11-07-ephemeral-container-runners.md) | [简体中文](2026-11-07-ephemeral-container-runners.zh-CN.md)

Date: 2026-11-07. Status: runner lifecycle implemented. When this was written
hz4 deployed thirty fixed slots; as of 2026-11-15 hz4 and hz5 run twenty slots
each, see the capacity update below. Direct external-PR routing still needs
default-branch deployment and real CI acceptance.

Ten slots registering and running ten keyless test jobs of a private repository
at the same time on the Hangzhou shared test machine; containers, networks and
registrations were all reclaimed. A subsequent one-slot trial uses a real PAT
and two sequential GitHub Actions jobs to verify registration, container
replacement, workspace separation and absence of the PAT in jobs. A forced
manager exit verified systemd restart and cleanup before replacement. These
trials found and fixed compatibility with gh 2.46 pagination and Docker's quiet
mode overriding formatted slot output. Full PR CI and production isolation
remain unverified, so the shared host is still only a controlled trial host.

Follow-up model access is described in
[the runner and model-proxy combination](2026-11-07-ephemeral-runner-model-proxy.md);
that proposal is neither implemented nor enabled.

## Goals and boundaries

Put the whole GitHub Actions runner into a disposable Docker container. The
container runs one job and is then deleted; the next job gets a new container,
a new runner identity and a new working directory from the same clean image.
Users do not want to maintain a per-command permission allowlist for CI.

The disposable unit is a job, not a workflow, a step or a PR. Multiple jobs
exchange files through GitHub artifacts and never share a writable working
directory.

This design addresses run-environment residue and cross-task file and process
contamination. Plain Docker shares the host kernel and gives no virtual-machine
isolation from malicious code; any secret passed into a job can still be read
by that job. The first phase accepts only Linux CI work without long-lived
secrets: no model gateway is built here, and release, autofix, real-model E2E
and tasks that need a Docker daemon are not migrated.

## Architecture

```text
External-CI dedicated ECS
├── systemd-managed manager (long-running, trusted)
│   ├── requests JIT runner configuration with the host-only PAT
│   ├── starts, monitors and deletes containers and their isolated networks
│   └── keeps management state, exports logs, recovers interrupted tasks
├── slot 1: container A → one job → delete → container C
└── slot 2: container B → one job → delete → container D

Each container
├── one JIT runner that connects to GitHub on its own
├── Node.js 22, Git and the CI dependencies
└── its own HOME, working directory, temporary directory and npm cache
```

In `dockerHost` mode the manager, its `GH_TOKEN`, state directory and log
directory move to a separate trusted control machine; the execution host then
holds only the Docker daemon and the containers.

The manager keeps a configured number of slots, at most one container per slot.
The Hangzhou trial ran ten slots at once; the hz4 deployment maintained thirty slots when this was written, and the capacity update below supersedes that count. It takes no webhook, schedules no PR
itself, and introduces neither Kubernetes nor a database. GitHub assigns work by
runner label. The manager runs one per host against its local Docker socket —
or, when `dockerHost` is set, against a remote execution host's Docker daemon
over SSH from a separate trusted control machine — with a unique `poolId` and a
per-host `slots` count. Hosts share the scheduling
labels; no central manager is needed. Display names use
`ecs-qwen-<poolId>-<slot>-<suffix>` with two-digit slots and an
eight-hex-character suffix, for example `ecs-qwen-hz4-ephemeral-01-1a2b3c4d`.
Replenishment picks a fresh suffix for every registration, so a leftover
registration still owning an earlier name can never reject a replacement with
HTTP 422, while the GitHub runner ID, container and internal UUID are new for
each job. The UUID remains in state and diagnostic filenames. The `ecs-qwen-`
prefix preserves CI worker caps and timeouts; recovery still accepts the
suffixed form, earlier UUID-based runner names, and old `qwen-` identities.

systemd starts the manager at boot when enabled and restarts unexpected exits
after ten seconds (`Restart=always`). An explicit service stop remains stopped.
This supervises process exits; it does not detect a live but stuck manager.

Images are produced by a trusted build and pinned by digest. The manager and the
image may only be deployed from versions maintained under maintainer control,
never updated from a job checkout or from PR artifacts.

Authentication uses a dedicated PAT in the root-only systemd EnvironmentFile,
`/etc/qwen-ephemeral-runner/credentials.env`, as `GH_TOKEN`. A fine-grained token
should select only the target repository and Administration: write, the GitHub
API's required permission. It is not restricted to runner operations alone.
Fine-grained access can be unavailable for outside collaborators or under
organization policy; a broader classic token requires an explicit decision.
The PAT stays on the host, never in the config JSON or a job container. Host
root and Docker administrators remain trusted in same-host mode; in `dockerHost`
mode the manager, `GH_TOKEN`, state and logs live on the control machine, and
the execution host's root and Docker administrators are outside the trust
boundary. Rotate the credential file and restart the service before expiry; no
GitHub App or organization runner permission is needed for repository-scoped
runners.

## Ownership and lifecycle

| Object                                | Owner                   | Lifetime                                             |
| ------------------------------------- | ----------------------- | ---------------------------------------------------- |
| ECS, Docker daemon, manager           | Ops / maintainers       | Long term                                            |
| Host-only runner-management PAT       | Manager                 | Never enters a job container                         |
| Clean image                           | Trusted image build     | Versioned, not writable from a job                   |
| JIT configuration, runner identity    | One container instance  | Used for a single job                                |
| Container writable layer and job data | One container instance  | Deleted on destruction                               |
| Docker bridge network                 | One container instance  | Deleted on destruction                               |
| Diagnostic logs                       | Exported by the manager | Size and retention bounded, unreadable by later jobs |

Normal path: request JIT → create the isolated network and container → runner
comes online → run one job → runner exits → export logs → delete the container
and network → clean up the leftover registration → create the next one.

JIT provides single-job registration semantics under the normal protocol; the
host manager is responsible for actually destroying the container after it
exits. `ttlSeconds` marks the age at which health checks begin, not a hard
lifetime: healthy idle runners remain available and late-assigned jobs are not
interrupted by container age. Every five minutes after that threshold, the
manager checks the recorded GitHub runner ID, name and online status. Missing,
offline, invalid or unavailable registration information raises `WATCHDOG ALERT`
without destroying the container. GitHub workflow job timeouts bound normal execution with lane-specific
limits: Web-shell Visuals capture uses 120 minutes on self-hosted runners,
while Managed Host retains its separate 90-minute pool ceiling.

A `docker wait` transport error also does not prove that the container exited;
the manager checks Docker state and retries the observation. The wait client
has no age timeout and is cancelled when monitoring ends. A runner that is
actually hung and cannot honor cancellation requires operator inspection and
targeted recovery. This is an explicit availability tradeoff: container age or
an offline control-plane record cannot safely identify a finished job, and
malicious jobs are not guaranteed to exit cooperatively. Resource limits remain
in force. Manager restart recovery still reconciles old resources first.
A stop with a drain window configured is automatic: replenishment stops, and a
slot whose container has shown no job worker for two consecutive polls retires
its registration with a DELETE before the container is removed. The accepted
deletion is the point at which GitHub can no longer assign work to that runner,
which is what closes the gap between the last idle probe and `docker rm -f`. A
refused retirement — busy, rate limited, or otherwise unconfirmed — keeps the
container draining and restarts the idle window; only the drain deadline forces
the shutdown. Assigned jobs finish on their own; the deadline, not the idle
test, is what bounds a job that outlives the window. GitHub treats JIT
registration labels as read-only, so removing the scheduling label is not an
available drain mechanism; retiring the registration is.
Record the actual installed commit and manager checksum when deploying.

If deleting a container fails, that slot stops; if GitHub registration cleanup
fails, the failure is recorded and retried instead of endlessly requesting new
identities. Host failures cannot clean up immediately, so recovery must reclaim
before accepting new work.

Retrying is only safe when each attempt can still reach the resource it must
reclaim. Two self-perpetuating stalls were observed on hz4 on 2026-11-08 and are
now closed. First, killing the `docker create` client on its command timeout
does not stop the daemon, so a container could appear after cleanup had already
deleted the slot state; cleanup then refused to touch an unidentifiable
container, and the only code that could delete it sat behind that refusal. Such
resources are now identified by their `qwen.instance` label. A single
unambiguous identity for this pool and slot drives targeted cleanup. With no
slot state and disagreeing labels, every leftover is provably an orphan, so the
whole pile is swept without a GitHub identity and registrations are swept by
the slot's naming scheme — gated on every leftover carrying this slot's
identity prefix and on GitHub reporting each registration offline, which
relies on `poolId` being unique per host. A foreign or missing identity label
still blocks registration sweeping for manual reconciliation. The sweep
deletes registrations before removing the resources so a rejected deletion
stays reachable on the next cycle. Second, a rejected JIT request deleted the local slot state while a leftover
registration kept owning the display name, so every retry was rejected and the
record needed to delete that registration was gone. For a JIT refusal with
a parsed HTTP 403 or 429 response, the manager removes only the new slot
state. Earlier registrations have already been reconciled in the cycle, and
the new registration uses a fresh name. Other definitive client rejections
reconcile by name. A runner deletion GitHub rejects retains the state for the
next attempt.

Because these faults leave the process alive, systemd supervision cannot detect
them. A slot that repeats the same failure for `stallAlertSeconds` (default
1800, thirty minutes) logs a `STALL ALERT` naming the slot, the duration, the
count and the error; the clock resets on any successful cycle or changed error
and each stall episode alerts once. The threshold is wall-clock because failed cycles
retry with jittered exponential backoff (10 s to 60 s, or 30 s to 300 s when rate
limited without a usable deadline). For JIT registration, a quota reset applies
when GitHub reports zero remaining quota and the reset is within the next two
hours. The manager logs and ignores resets beyond that window. It honors the
later of the applicable reset and `Retry-After` and spreads retries after the
deadline. A 403 without rate-limit evidence uses ordinary backoff, and the
journal includes recognized GitHub permission diagnostics. The
manager checks for a stall after a failure and once per second while waiting for
a GitHub retry deadline. The alert identifies when the slot is waiting on GitHub.
The backoff sleep is sliced and ends early on shutdown. This is the operator signal for a
slot that is consuming no jobs; alert on it rather than on service state. The
earlier retry-count key `stallAlertRetries` is no longer read; a config that
still carries it falls back to the default.

## Minimal but necessary deployment boundary

- Use an ECS dedicated to external CI; do not share a host with existing runners
  that hold long-lived secrets.
- Mount no host home, workspace, management state, credential directory or
  Docker socket; use neither privileged mode, host PID nor host networking. No
  per-command allowlist is needed inside the container.
- Images declare no persistent VOLUME and the first phase creates no job volume;
  all job writes go to the container writable layer.
- Network policy outside the host and unmodifiable from the container blocks the
  management interface, sensitive intranets, instance credentials and metadata;
  configure only the GitHub, npm and image-service egress actually required.
- Access granted to the old trusted runners must be verified on the GitHub side.
  Neither labels nor PR-modifiable YAML are an authorization boundary; an
  external PR must not route back into a sensitive pool by editing runs-on.
- Do not open fork secrets because a self-hosted runner is enabled, and do not
  introduce a privileged pull_request_target flow that executes PR code.

## Initial routing decision

Keep the existing `ubuntu_runner` output and all of its former semantics.
For untrusted fork PRs, `pr_test_runner` directly selects
`["self-hosted", "ecs-qwen-ephemeral"]` for `test_build` and
`test`. `lint_runner` uses the same destination for `lint_and_static` and
`integration_no_ak`. Trusted and same-repository PR routes stay unchanged.

Real external PR run 42382582937, attempt 2, received empty repository variables
even though the repository settings were populated. Direct routing removes that
dependency. It requires no configuration relay or manual smoke workflow. The
thirty registered runners use the formal labels to validate actual CI. The
manager accepts up to 64 slots per host; keep capacity conservative until
success rate, duration and resource use are stable. Capacity changes are
manual configuration changes, not queue-driven scaling.

Existing global overrides still take precedence where their values are
available. Fork-triggered runs cannot rely on those variables for rollback.
Instead, change the fork selector to hosted, deploy the workflow change and
trigger fresh CI using that revision. Cancel already-selected work as needed;
rerunning a saved old workflow does not update its routing. No job migrates
automatically. Verify the empty-variable fork case, trusted and non-PR routes,
and available global overrides against the actual shell selector.

`classify_pr`, `web_shell_e2e_smoke`, `integration_cli` and the other workflows
keep their current routing. This avoids migrating browser system dependencies
that the new image has not verified, and leaves the routing image relationship
of the existing classifier job and the other workflows unchanged.

Update 2026-11-08: the credential-free Web-shell Visuals capture job
initially moved onto this pool **for untrusted fork PRs only**. At that stage,
same-repo PRs stayed on the hosted lane under the original rule above.
The main CI `Test (ubuntu-latest, Node 22.x)` aggregate gate was tried
here and moved back off (below).
The capture job matches the pool's security
model exactly (untrusted PR code, read-only token, only the event-scoped
`GITHUB_TOKEN`), which supersedes the browser-dependency exclusion above for
this one job: it reuses the image's Node behind the self-hosted preflight,
gates on a lane-calibrated disk floor (8 GiB free and less than 85% used —
the shared 2 GiB default passed a slot with 14.6 GB free on an 89%-used
filesystem and pnpm died on ENOSPC minutes later), renders with pinned
`--workers=2` (an unpinned run sizes Chromium from the host's cores inside
the 4-CPU container and starved the runner process itself), carries a
routed 90-minute pool ceiling against the hosted 45 (a head install
measured 22m18s plus a Chromium download past 36m48s), and installs the
DejaVu font baseline plus ffmpeg
best-effort at runtime — apt egress and the Debian archive stay hard
requirements because the earlier `playwright install --with-deps` step needs
the same archive; the best-effort step degrades only its own extra
font/ffmpeg install failure to fallback fonts and .webm-only recordings
instead of failing the preview, with bounded apt calls and a post-install
font check. The first complete pooled render still needs acceptance for
font metrics and end-to-end duration. At that stage, same-repo PRs never left
the hosted lane. Fork-triggered runs receive empty repository variables
(see the fork section above), so the kill-switch cannot reach them; the
real fork-path escape is changing the selector on `main`, not the switch.
The E2E OpenTUI leg deliberately stays hosted: it injects long-lived model
secrets, which this pool's boundary forbids until a separate trusted pool
exists.

Update 2026-11-09: the aggregate gate no longer rides this pool. It is a
required context on `pull_request`, `push` and `merge_group`, and pinning
it to the manually sized pool parked it in an empty-runner queue for 110
minutes (job 128729488158) while sibling jobs were served in ~3 —
`timeout-minutes` does not cover queue time, and the fleet-wide
kill-switch cannot reach fork runs. It now follows the classifier's
`ubuntu_runner` exactly like the sibling aggregates: persistent fleet for
trusted events, hosted for untrusted forks, kill-switch honored through
the classifier on every path.

Update 2026-11-11: GitHub-hosted concurrency became the bottleneck while the
disposable hz4/hz5 pool had available capacity. Web-shell Visuals capture now
uses `ecs-qwen-ephemeral` for every PR, and the credential-free Managed Host
Build uses it for PR events as well. Both jobs execute PR code with a read-only
token and no long-lived secrets. Managed Host push and manual runs remain
GitHub-hosted; the privileged Visuals publisher also remains GitHub-hosted
because it receives OSS credentials and `CI_BOT_PAT`. The Managed Host lane
reuses the image's Node, applies the same 8 GiB / 85% disk gate and gives pool
runs a 90-minute ceiling while retaining the hosted 20-minute ceiling. Where
repository variables are available, `MAINTAINER_ECS_RUNNER_DISABLED=true`
returns these PR jobs to GitHub-hosted runners. Fork runs still cannot observe
that variable, so their escape path remains a workflow selector change on
`main` followed by a fresh event.

Both lanes deliberately keep their pnpm store restore on the hosted arm only.
A pool slot is a fresh container with no store, so every pooled run pays a cold
install: the Managed Host lane measured 2m45s install plus 4m07s of builds
(6m52s total, job 130475867804), against the capture lane's 22m18s
head install. That is what the 90-minute ceilings buy, and it is accepted
here rather than optimized: restoring the GitHub Actions cache on this pool
means reaching the cache service through the slot's egress proxy, and saving
from a container that dies with its job is upload cost with no return. Pool
store caching is a separate decision, tracked with the capacity work in #16514.

A slot's egress is likewise a declared exposure, not a new gate. The first
pooled capture of this routing change failed in `Checkout PR head` on an hz5
slot that could not reach github.com (run 42998471929), while the Managed Host
job on hz4 checked out and built normally in the same run. Accepted for now,
with a re-run on demand: the capture publishes an optional preview and is not a
required check, so a broken slot costs that PR its images rather than its merge,
and GitHub Actions offers no job-level retry. Same-repo PRs can also take
`MAINTAINER_ECS_RUNNER_DISABLED=true`; a per-lane egress preflight belongs with
the pool's network work in #16514, not in this routing change.

Recording the timeout as an expression has a second, accepted cost: the
PR-stage budget gate counts a non-numeric `timeout-minutes` as "no fixed
timeout", so `.ci-budget` now carries `1 0 1` for the Managed Host lane and the
gate no longer bounds its hosted 20-minute ceiling. The capture lane already
paid this when its ceiling became an expression. Keeping the hosted bound
visible would need the gate to understand routed expressions, which is its own
change.

The first-stage acceptance item above ("the first complete pooled render still
needs acceptance") is now closed for duration on two complete runs, and still
open for font metrics. Two complete pooled captures finished under the
90-minute ceiling on the 2026-11-11 image: run 43005736229 in 74m44s and run
42987806994 in 84m13s, both with a successful after render, merge-base render
and composite. The margin is thin — 15m16s on the faster run, 5m47s on the
slower one — and most of it is downloads (Chromium 22m, plus that run's two
cold installs, 12m30s and 11m on the faster run and 14m33s and 13m51s on the
slower one). A slower archive or mirror can still exhaust the ceiling, and on
the merged head it did: run 43027483078 (job 130545811798,
`ecs-qwen-hz5-ephemeral-09`) spent 17m27s on installs and 60m49s downloading
Chromium, began its capture tests 83m31s into the job, and was cancelled at
90m21s with 76 of 104 captures done, so its merge-base render and composite
never ran. That is the same egress exposure recorded above, not a new one; the
disposition is to re-run the capture whenever a green same-repository run is
needed, which costs a slot, and the lane is not a required check. Font metrics remain unaccepted: no human has compared the pooled
screenshots against the hosted baseline, and the best-effort apt step can still
degrade to fallback fonts while the job stays green.

Capacity is asymmetric under saturation and this change widens it: the pool now
serves same-repository PRs alongside fork jobs that have no hosted fallback.
GitHub queues by arrival order without priority, so a burst of same-repo PRs can
delay a fork PR that cannot be routed anywhere else. Accepted for the current
fixed capacity, with two levers: `MAINTAINER_ECS_RUNNER_DISABLED=true` returns
the same-repo lanes to hosted and frees the pool for forks, and capacity is a
manual configuration change. Queue-depth observation and any priority scheme
stay with #16514.

Update 2026-11-15: the asymmetry recorded above is now addressed with capacity
routing rather than a priority scheme. Two lanes stop treating "is a PR" as
"belongs on the disposable pool": the Managed loop lane and the credential-free
Managed Host Build lane split PR events by the same trust rule the Linux CI
lanes already use. A PR whose head lives in this repository, or whose author
association is OWNER, MEMBER or COLLABORATOR, joins the persistent x64 fleet
that the rest of its CI already runs on. Every other PR keeps
`ecs-qwen-ephemeral`, which stays the only self-hosted home an untrusted fork
can reach. Push and manual runs are unchanged, and the repository kill switch
still returns every affected PR job to GitHub-hosted runners.

This is a capacity split, not a new trust boundary. Both arms were already
credential-free with a read-only token, so moving trusted PRs onto the
persistent fleet does not widen what PR code can reach, and it removes the
queueing that made a burst of maintainer PRs delay fork PRs with nowhere else
to go. The Managed Host ceiling follows the arm it now describes: 90 minutes
prices a cold container install and applies only to the disposable arm, while
the persistent fleet has a warm store and keeps the same 20-minute ceiling as
push and manual runs. That expression repeats the selector's own trust terms
verbatim, because the runner's own environment is not available when the
ceiling is evaluated; the routing tests model both expressions with one set of
substitutions so a drift between them fails a test rather than a job.

Joining the fleet also means inheriting its workspace reuse. The disposable
pool starts every job in a fresh container; a fleet runner's workspace survives
between jobs, and a previous lane can leave root-owned files that fail
`git clean`, or a sparse index that leaves the excluded paths off disk even
after checkout's `sparse-checkout disable` runs. Both rerouted lanes therefore
adopt the fleet's standard pre-checkout pair — restore workspace ownership,
then drop `.git` so checkout clones fresh — and join the checkout matrix pinned
by `scripts/tests/qwen-runner-checkout-workflow.test.js`. The first live run
proved the need: the loop's kernel leg died in checkout's recreate path on a
dirty fleet workspace, and the same day two pull requests lost their tui-parity
checkout to a leftover sparse index. That lane was already on the fleet and had
the ownership heal but not the metadata reset, so it gains the reset in the
same change.

Web-shell Visuals capture deliberately keeps the pool for every PR, including
same-repository ones. Its capture job is pinned that way by its own tests and
by the decision above, and it is the lane whose egress exposure is already
accepted, so it is left out of this change. (Superseded on 2026-11-29 — see the
update below.)

The pool's own capacity moved at the same time, as host configuration rather
than a workflow change: hz4 and hz5 each run twenty slots instead of fifteen.
Resizing costs a drain window, and the first attempt drained both hosts at once
and left the pool empty for roughly twenty-five minutes; the second host was
then drained on its own while the first stayed at full strength, which is the
procedure to keep. The host-load gate on the Linux unit-test lane was sampled
across the increase without a single breach, so the higher slot count did not
need to be walked back. A slot count is read once at manager start, so any
further resize still costs a drain window; a second manager instance on the
same host with its own pool identity and state directory is the zero-downtime
path, and remains unimplemented work under #16514.

The pool label is `ecs-qwen-ephemeral`; the initial deployment registered ten
ARM64 runners, and the 2026-11-08 live query showed 22 online slot
registrations on hz4.
Register only `self-hosted` and this dedicated label, omitting generic Linux and
ARM64 labels so existing broad ARM64 selectors cannot admit unrelated jobs.
Full PR CI on the new image still has to be verified. The recorded
host/network and runner-authorization limitations remain open; changing labels
does not resolve them.

Update 2026-11-29: the Visuals exclusion above is reversed — the capture takes
the same trusted-PR split as the managed lanes. The trigger is a dead pool, not
a new capacity preference. `MAINTAINER_ECS_RUNNER_DISABLED` was set to `false`
at 2026-11-24T07:26:20Z, and `ecs-qwen-ephemeral` now has zero registered
runners (a live query counted 196 online runners repo-wide, none carrying the
label). Every capture between that flip and this change queued forever: 354
runs, zero successes, 282 of them cancelled by the next push's
`cancel-in-progress`. The
last green capture (run 45346315830, created 07:13:23Z, thirteen minutes before
the flip) ran on `ubuntu-latest` — the lane had been living on the hosted
fallback, so turning the switch off moved it onto a label nothing advertises.

Trusted PRs — head in this repository, or authored by OWNER/MEMBER/COLLABORATOR
— now join the persistent `ecs-qwen` fleet; untrusted fork PRs keep
`ecs-qwen-ephemeral` unchanged. Both arms keep the same credential-free
boundary (`contents: read`, no secret beyond the event token), so this is a
capacity split, not a widened trust boundary. It does NOT repair the fork arm:
with the pool empty, fork captures still queue, as do the fork arms of
`ci.yml`'s `pr_test_runner`, managed-host and managed-loop. Restoring the pool
remains separate work under #16514. The fleet-wide kill-switch is not a usable
lever here either — it would move every other ECS lane to hosted as well.

Three things follow from joining the fleet:

- The ceiling does NOT split on trust, unlike managed-host's. Only the pool image
  bakes Chromium and sets `PLAYWRIGHT_BROWSERS_PATH`, so a fleet render can pay a
  browser download the pool skips on top of the same two render passes. Both
  self-hosted arms used 90 and hosted kept 45 at that fleet split. The later
  capture-budget change raised only the self-hosted arms to 120 and kept
  hosted at 45. The first fleet run's data below used the historical
  90-minute ceiling.
- The capture inherits the fleet's reused workspace, so it adopts the standard
  pre-checkout pair and joins the checkout matrix. Adding that row exposed a
  gap in the shared guard: it pinned the heal step's NAME but not its `if`, so a
  heal gated on `github-hosted` — never running on the fleet it exists for —
  kept every row green. The guard now pins the gate too, which covers the
  managed and tui-parity rows as well.
- `RUNNER_TEMP` outlives the job as well, and both render passes write to FIXED
  paths under it (`web-shell-visuals/`, `web-shell-before/`). Healing
  `$GITHUB_WORKSPACE` does not cover them. Without a clear, a capture landing on
  a runner an earlier capture used would diff this head against that run's
  baseline and upload its screenshots, GIFs and recordings as this PR's preview:
  the after pass is `continue-on-error`, the base pass is skipped whenever the
  merge-base lookup or the base checkout/install fails, and the compose step has
  no `if:`, so nothing downstream refuses an inherited set. The lane now clears
  both dirs unconditionally before either render — the shape `serve-ab.yml`
  already uses for the same reason. Neither arm this lane ran on before had that
  exposure (fresh container, fresh VM), which is why no clearing step existed.
  The routing suite derives the dir set from the captures' own
  `WEB_SHELL_VISUALS_OUTPUT_DIR` rather than a hardcoded pair, so a renamed or
  newly added output dir cannot escape the clear.

Font metrics stay unaccepted, exactly as before — this routing neither fixes nor
worsens that. The pool's own hosts were ARM64 too, so aarch64 rendering is not
new to this lane; the persistent fleet's runners likewise advertise both `X64`
and `ARM64` (the Hangzhou ecs.g8y hosts are aarch64), so an `x64`-labelled
selector lands on aarch64 there as well. The fleet is not font-less —
`install-qwen-font-baseline.sh` provisions DejaVu and ci.yml checks it at runtime
— but neither that nor the lane's best-effort apt step establishes pixel parity
with the hosted render, and the apt step can still degrade to fallback fonts
while the job stays green.

First fleet measurement — run 46266832914, job 141358577155 on
`ecs-qwen-hz9-17`, the run this change triggered on itself: 4 seconds from run
creation to a runner, against an unbounded queue on every run since 2026-11-24.
`Install Playwright Chromium` took 9s, because that runner's
`~/.cache/ms-playwright` was already warm: the fleet has no baked Chromium and
nothing in its provisioning sets `PLAYWRIGHT_BROWSERS_PATH`, so the step takes
its `else` branch and `playwright install --with-deps chromium` finds everything
present. The download is therefore paid only when the required revision is
absent — a runner that has never rendered, or any runner after a Playwright bump
— not by every fleet capture. Head install 17m34s, after render 13m34s,
base install 15m20s, base render 12m28s: the job finished `success` in 61m31s
(13:19:26Z–14:20:57Z), the lane's first complete capture since 2026-11-24. That
is well past the hosted 45-minute ceiling, so splitting the ceiling on trust
would have cancelled this very run. At that time, the original
90-minute ceiling left 28m29s of headroom on this measured shape. The later
budget update below does not change that historical measurement.

## Capture budget update (2026-12-01)

The capture-only self-hosted budget now rises from 90 to 120 minutes on both
arms. The upstream maintainer kill-switch fallback stays 45. Managed Host's
separate ceilings, runner selection, credentials and failure predicates are
unchanged. Earlier figures, including the original 90-minute policy and the
61m31s fleet run, are historical measurements, not rewritten current budgets.

Both attempts of [run 46587695887](https://github.com/QwenLM/qwen-code/actions/runs/46587695887)
for #18703 completed head capture and base installation, then were cancelled
during base capture at the old 90-minute ceiling. A bounded higher limit gives
the actual two-pass measurement room to finish instead of repeating that
cancellation; acceptance still includes comparison and publication, not hiding
a real capture failure. It cannot guarantee that every future workload will
fit 120 minutes. The CI-budget command counts an expression-valued deadline as
unbounded, so `PR-stage CI budget holds` does not verify this numeric ceiling;
the routing regression suite and the actual workflow run provide that evidence.

The 45-minute fallback above is specifically the upstream maintainer
kill-switch path, not a general hosted fallback for foreign copies. The capture
job is gated by `if: github.repository == 'QwenLM/qwen-code'`, so a copied
workflow running in another repository skips the job rather than selecting
`ubuntu-latest` with 120. The job-level repository guard, not a runtime
fork-variable asymmetry, is the compatibility boundary. The timeout expression
does not itself name the repository, so that guard is load-bearing and remains
unchanged. If a future change widens the capture job's repository admission,
the runner and timeout pairing must be reassessed rather than relying on the
old claim. For upstream, the self-hosted arms have 120, and the maintainer
kill-switch alone routes to hosted 45.

One existing session-list capture scenario also carries a stale historical contract:
its base already renders the current touch action sheet and non-inline Pin
layout, not the older inline/menu expectations. The staging step backports
that corrected fixture only when the base already has the matching layout
contract and the PR has no Web Shell production-source
delta outside this capture recipe, its meta-test and the accompanying
runner-design notes and README. Runtime aliases can cross package boundaries,
so every other repository input must match the installed base. Otherwise,
the original before-side fixture and its compatibility helpers stay untouched.
Coupled e2e inputs are checked before any injection. Apart from the targeted
mobile correction, alone or paired with a newly added exec scenario, every other
multi-file entry must be an addition of a supported scene/helper path. Modified or unknown dependencies never mix a head scenario with stale
base helpers, including when that scenario was previously missing. The backport correction itself remains limited to that one scenario; coupled
helper revisions stay out of the base. The upstream
`exec-tool-code-view.spec.ts` is injected only when it is missing from this
base, matching main's before-capture command. The compatible path accepts
that correction alone, or paired with this named new scenario—not other
coupled e2e changes. A deleted head scenario leaves the historical base fixture
intact. This is a narrow
compatibility backport verified with 80 Linux staging cases using independently
shallow-cloned bases, not a blanket overwrite of historical scenarios or
removal of layout and interaction assertions. Those cases also make every
capture-recipe exclusion load-bearing, independently exercise the inline-Pin
conjunct in a mixed-width fixture, and verify complete spec/helper injection
(including adding both `mobile-session-list.spec.ts` and `exec-tool-code-view.spec.ts` when `sessionListDensityFixture.ts` already exists)
and temporary-file cleanup. Additional cases exercise compact current-width syntax (including multiple rules in one compact coarse block and compact `}@media` transitions), historical `@media (hover: none) and (pointer: coarse)` transition baselines (in either feature order) alongside bare `@media (hover: none)` rejection, non-85% coarse overrides and later root overrides after coarse, grouped or multiline selectors targeting `.sidebar`, nested media inside a sidebar rule, strict inline-action array-literal and single-match checks, explicit unknown-layout skipping (both preserved and newly injected), dangling-symlink target rejection, compatible additions of known helper files, and both e2e and remaining-runtime comparison failures. An unsuitable scenario target (directory or dangling symlink) stops its group with one warning and does not
trigger a later backport.

The before arm separately receives the base's layout and touch-menu
signatures from staging. Width evidence is limited to direct `width` and
`min-width` declarations on recognized `.sidebar` or `.sidebar.mobileOpen`
rules evaluated in a single source-order pass (`!important` and logical
`inline-size`/`min-inline-size` overrides fail closed to `unknown`).
Conditional current width is accepted only from a root-level pure
`@media(pointer:coarse)` block or the historical root-level
`@media(hover:none)and(pointer:coarse)` (in either feature order), in single- or
multi-line form, with each rule evaluated independently even when multiple rules
share one line; bare `@media(hover:none)` remains unknown. A non-85% width
declared inside a recognized coarse block, or a root `.sidebar` width rule
appearing after a coarse 85% block, fails closed to `unknown`. A known 70% or
85% width on a root-level selector remains usable when unrelated media rules
appear elsewhere in the stylesheet, while mixed root 70% and 85% widths stay
`unknown`. Selector lists or other unsupported
selectors whose subject targets `.sidebar` (single- or multi-line), as well as
a target selector's width in an unrecognized nested context or a `@media` block
nested inside a sidebar rule, make the layout unknown; descendant rules
targeting child elements under `.sidebar` do not supply or falsify sidebar
width. Widths on unrelated
selectors or in unrelated properties do not supply layout evidence.
Additional viewport, media, support, container or layer constraints, nested
pointer queries, and unrecognized width or inline-action combinations (including
missing/duplicate `DEFAULT_INLINE_ACTION_ITEMS:` matches, missing `=`, or
non-literal initializers) also
remain unknown. A known current layout without inline Pin keeps its 85%
and action-sheet checks; a confirmed historical 70% layout with inline Pin keeps
its legacy width and inline-Pin checks. The desktop session-title width check
keeps its `>120` threshold on current and after layouts while applying an
explicit `>100` compatibility bound only on confirmed `LEGACY_BASE_LAYOUT`
captures (matching historical baseline `39f15664e3a`, whose real rendered
desktop title measured 108px with inline Pin). Comments and quoted strings are not
treated as declarations. A current width with ambiguous Pin state, or an
unrecognized layout, is reported as `unknown` instead of choosing legacy. A base
with a recognized current layout but without the action sheet retains its legacy
menu and current width.

The before command includes the mobile scenario only when
`baseIncludeSessionList=1`, which requires a recognized `0` or `1` layout and a
regular staged scenario file. For a current layout, the final staged fixture
must declare base-layout capabilities. Copy success alone is not compatibility:
a protocol-unaware replacement is still excluded. If degradation retains a protocol-unaware fixture, its
mobile before is skipped rather than running incompatible expectations. Unknown
or missing output excludes only this one before scene, including when base
already has the old spec; all other before
scenarios continue, as do all after captures. The selector is computed after
staging, so a compatible newly injected scenario can be selected, while a missing
or rolled-back one cannot. This preserves older base fixtures without requiring
the new spec's own skip guard to run first.

New scenarios/helpers are copied into sibling temporary files before any are
renamed. If a required copy or rename fails, or a target has an unsuitable shape,
the group removes every file it newly injected and clears its temporary files,
without deleting existing base files or directory contents. A later compatible
backport is not attempted after that failed group, preventing a second partial
assembly. A compatible single-scenario backport retains its independent atomic
sibling-copy replacement. A directory target yields one warning and no retry of
a known-bad replacement. Fetch, comparison and copy failures emit warnings, and
staging continues best-effort without discarding the available after-preview.

The staging helper executes from the head checkout rather than from the older
base checkout, so a historical base does not need to contain that helper.

The base is an independent shallow checkout rather than a linked worktree that
shares the head object store. Before the comparison, the staging step imports
the PR head object locally, so a missing object is not misread as no production
delta. Runtime compatibility is checked before injecting a mobile scenario:
a real production/runtime delta keeps a missing scenario missing instead of
injecting it and then selecting it. The regression fixture likewise uses a full head repository and a base
independently cloned from it at depth 1, rather than a linked worktree with
shared objects.

## References

- [GitHub ephemeral runner semantics and cleanup responsibility](https://docs.github.com/en/actions/reference/runners/self-hosted-runners#ephemeral-runners-for-autoscaling)
- [GitHub repository-level JIT API](https://docs.github.com/en/rest/actions/self-hosted-runners#create-configuration-for-a-just-in-time-runner-for-a-repository)
- [Docker daemon and kernel security boundary](https://docs.docker.com/engine/security/)

The facts this design relies on were checked against the official documentation
during this discussion; the actual runner version, GitHub account capabilities,
API permissions and ECS network configuration must be confirmed again at
deployment time.
