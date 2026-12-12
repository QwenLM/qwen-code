# Triage / Tmux / Verify Container `apt` Mirror & Retry Resilience

[English](2026-12-12-triage-container-apt-resilience.md) | [简体中文](2026-12-12-triage-container-apt-resilience.zh-CN.md)

Status: implemented. Scope: the three `node:22-bookworm` container jobs in
`.github/workflows/qwen-triage.yml` (`triage`, `tmux-testing`, and `verify`).

Each job bootstraps system tools from a bare `node:22-bookworm` image before
checkout. This document holds the rationale and verification criteria for the
container `apt` mirror probe, proxy bypass, retry helper, and fallback policy
so the workflow stays under the repository's 470,000-byte size gate.

## 1. Intranet Debian mirror probe and `DIRECT` proxy bypass

On the ECS runner fleet, container jobs inherit `HTTP_PROXY`/`http_proxy`
pointing at the host Docker egress bridge (`172.17.0.1:7890`), which routes
`deb.debian.org` (Fastly CDN) over the cross-border Hong Kong proxy. That path
takes ~9 s for `apt-get update` and is exposed to transient edge `502 Bad
Gateway` responses (observed on `verify` run `48911213830` / job
`150426877445`, where `bsdutils` from `bookworm-security` returned 502 with no
`Ign:` retry line while the other 11 packages from the same origin succeeded
160 ms later).

Before the first `apt-get` call in each container job:

- `/etc/apt/apt.conf.d/99-qwen-ci` sets `Acquire::http::Timeout "30";`,
  `Acquire::https::Timeout "30";`, `Acquire::Retries "3";`, and
  `Acquire::http::Pipeline-Depth "0";` (eliminating HTTP/1.1 pipelining issues
  through HTTP proxies, pinning the retry floor explicitly across image
  changes, and shrinking stalled-socket wait time from apt's 120 s default to
  30 s).
- The step probes `http://mirrors.cloud.aliyuncs.com` directly using
  `curl --noproxy '*' --connect-timeout 2 --max-time 4 --range 0-255` on
  **both** `debian/dists/bookworm/InRelease` and
  `debian-security/dists/bookworm-security/InRelease`, requiring both responses
  to contain `BEGIN PGP SIGNED MESSAGE` (rejecting captive portals or HTML 200
  error pages) and short-circuiting the second probe if the first fails so
  non-VPC runners (`ubuntu-latest` under the triage kill-switch, or external
  hosts) pay at most one probe, capped at 4 s (`--max-time 4`; typically a
  single 2 s connect timeout).
- When both probes succeed and `/etc/apt/sources.list.d/debian.sources` exists
  and uses `^URIs: http://deb.debian.org/`, the original file is backed up
  with `cp -pf` to `/etc/apt/debian.sources.orig` (outside `sources.list.d/`
  so `apt` emits no ignored-extension warning, and `-p` preserves `0644`
  readability for `_apt`), `URIs:` entries are rewritten from the backup into
  `debian.sources`, and
  `Acquire::http::Proxy::mirrors.cloud.aliyuncs.com "DIRECT";` is appended to
  `99-qwen-ci`.
- The explicit `DIRECT` rule is required: empirically verified on `hz16` with
  all proxy environment variables pointed at a dead `127.0.0.1:1`, `apt-get`
  still routes `mirrors.cloud.aliyuncs.com` through `http_proxy` without
  `DIRECT`, whereas with `DIRECT` it fetches `bookworm` + `bookworm-security`
  directly over the VPC intranet at ~9–10 MB/s (~1 s).
- Package integrity remains anchored in Debian's `Signed-By` GPG keyring
  (`debian-archive-keyring.gpg`), identical to Debian's built-in
  `http://deb.debian.org` sources.

## 2. Outer retries and mirror-gated fallback (`qwen-apt-retry`)

Debian `apt` 2.3.2+ (including bookworm's `apt 2.6.2`) already defaults
`Acquire::Retries` to `3`, so setting `Acquire::Retries "3"` in `99-qwen-ci`
is an explicit floor rather than a new capability on bookworm. Real `apt 2.6.2`
probes inside `node:22-bookworm` show that built-in retries alone do not cover
every 502 failure mode:

- With an HTTP/1.1 body (`Content-Length: 11`) 502, `apt 2.6.2` retries
  internally up to its `Acquire::Retries` budget and fails once a sustained
  streak exhausts those retries.
- With a bodyless (`Content-Length: 0`) 502, `apt 2.6.2`'s `http` worker emits
  `400 URI Failure` (`FailReason: HttpError502`) without `Transient-Failure:
true` and stops immediately without spending `Acquire::Retries` (1 request on
  a standalone `.deb` fetch, up to 2 when keep-alive reopens, regardless of
  `Acquire::Retries=3` or `5`; production job `150426877445` exited `100`
  immediately on `Err:1` with no `Ign:` line).
- Built-in retries also stay on the same repository URI and cannot switch away
  from a degraded mirror.

Each container job therefore installs `/usr/local/bin/qwen-apt-retry`
(root-owned `0755`, invoked explicitly at every `apt-get` call site rather
than shadowing `/usr/bin/apt-get`):

1. Validates `$1 == 'apt-get'`, parses leading `apt-get` options (including
   value-taking flags `-o`, `-c`, `-t`, `--option`, `--config-file`,
   `--target-release`) to detect whether the subcommand is `update`.
2. Runs up to 3 outer attempts, streaming combined output via
   `apt-get "$@" 2>&1 | tee "$err_log"` (`err_log="$(mktemp)"` cleaned by an
   `EXIT` trap), capturing the real exit code (`rc=0; ... || rc=$?`), and
   propagating `$rc` on exhaustion (failing closed).
3. Attempt 2 retries after a 2 s delay without abandoning the fast VPC mirror;
   `apt` reuses already-downloaded archives in `/var/cache/apt/archives/`, so
   transient failures recover quickly on a fresh process/connection.
4. Before attempt 3 (only after two consecutive failures):
   - Only when `/etc/apt/debian.sources.orig` and `debian.sources` exist,
     `debian.sources` currently points to `mirrors.cloud.aliyuncs.com`, **and**
     the failing attempt's output contains a mirror error/warning line
     (`^(Err:|E:|W:).*mirrors\.cloud\.aliyuncs\.com`), the helper emits a
     `::warning::` naming `mirrors.cloud.aliyuncs.com` and restores default
     sources via `cp -pf` (preserving `/etc/apt/debian.sources.orig` at mode
     `0644` rather than consuming it). A foreign repository failure (such as
     `https://cli.github.com/packages` returning 404/unsigned while
     `mirrors.cloud.aliyuncs.com` prints `Hit:`) therefore leaves the healthy
     VPC mirror intact and emits no false mirror warning.
   - For non-`update` invocations (`install`) after restoring default sources,
     the helper refreshes package lists with
     `apt-get update || { sleep "$delay"; apt-get update || true; }` (since
     `/var/lib/apt/lists/` files are keyed by repository hostname). The
     trailing `|| true` ensures a partial refresh error on an unrelated repo
     does not abort `set -e` before attempt 3 runs; if lists are genuinely
     unusable, attempt 3 `install` fails and propagates its real exit code.
   - If already on default `deb.debian.org` (or if a foreign repo failed while
     the mirror stayed healthy) and running a non-`update` command, the helper
     runs `apt-get update || true` before attempt 3 to heal stale-index 404s.

The `githubcli-archive-keyring.gpg` `curl` download in all three jobs also
adds `--retry 3 --retry-delay 2 --max-time 30`.

## 3. Pre-checkout placement, security, and timeout budget

- **Pre-checkout inline bootstrap:** Tool installation runs before repository
  checkout (and before `git` is installed), while the persistent runner
  workspace still holds the previous run's untrusted tree. It therefore lives
  inline in the workflow rather than sourcing a checked-out `.github/scripts/`
  file, writes only to container-local root-owned `/etc/apt/` and
  `/usr/local/bin/`, and never reads from `$GITHUB_WORKSPACE`.
- **Triage agent denylist alignment:** Because `/usr/local/bin/qwen-apt-retry`
  remains in the container when the `triage` agent runs, `triage`'s
  `permissions.deny` array explicitly blocks both
  `run_shell_command(qwen-apt-retry)` and
  `run_shell_command(/usr/local/bin/qwen-apt-retry)` alongside `apt` and
  `apt-get`.
- **Separate from `Configure lowercase proxy aliases`:** The proxy-alias
  bootstrap is executed directly by unit tests on non-root developer hosts, so
  root-only `/etc/apt/` and `/usr/local/bin/` writes stay inside
  `Install triage tools` / `Install PR resolver tools` (which in `verify` is
  already bounded by `timeout-minutes: 10`).
- **Verify budget preserved:** `Install verify runner tools` keeps
  `timeout -k 30 300` **outside** `qwen-apt-retry`, so the worst-case duration
  of the `util-linux zip` install stays capped at the documented 330 s.
  Playwright's `install-deps` calls below it inherit both the VPC mirror and
  `/etc/apt/apt.conf.d/99-qwen-ci`.
- **Size-gate headroom:** To keep `.github/workflows/qwen-triage.yml` under
  the 470,000-byte gate (it stood at 469,691 bytes before this change), long
  and duplicated inline prose blocks were replaced by one-line pointers to
  their canonical design docs (`2026-11-06-triage-ecs-token-isolation.md`
  section D, `2026-11-29-verify-pr-on-push.md` `Supersede policy` / `Runner
routing` / `Report noise` / POST-adoption rationale, and
  `2026-11-30-verify-publish-report-recovery.md` §7 for `::stop-commands::`),
  and `.github/workflows/.size-baseline` was updated to the measured post-edit
  size (468,717 bytes, 974 bytes smaller than `main`).

## 4. Verification

### Automated suite

`scripts/tests/qwen-triage-workflow.apt-resilience.test.js` pins the contract
by parsing `.github/workflows/qwen-triage.yml` and executing the extracted
production bootstrap and `qwen-apt-retry` scripts under GitHub Actions' exact
shell flags (`bash --noprofile --norc -e -o pipefail`):

- **Wiring, ordering, denylist, and full-job bare-`apt-get` scan:** asserts
  byte-identical bootstrap + helper blocks across `triage`, `tmux-testing`,
  and `verify`; `curl --retry 3 --retry-delay 2 --max-time 30` on all three
  keyring fetches; `Install PR resolver tools` strictly before
  `Install tmux runner tools` / `Install verify runner tools`; `timeout -k 30
300` wrapping `qwen-apt-retry` in `verify`; `qwen-apt-retry` and
  `/usr/local/bin/qwen-apt-retry` present in `triage`'s `permissions.deny`;
  and zero unwrapped `apt-get` invocations across every `run:` step of all
  three container jobs.
- **Mirror probe matrix:** executes the real bootstrap against a recording
  `curl` stub across seven arms — both PGP headers valid (rewrites both
  `URIs:`, preserves `# snapshot` comment and mode `0644`, appends `DIRECT`),
  probe 1 fails (short-circuits at 1 call), probe 1 returns HTML 200
  (short-circuits at 1 call), probe 2 fails, probe 2 returns HTML 200,
  `debian.sources` missing (0 calls), and `https://deb.debian.org/` sources
  (0 calls) — while asserting `--noproxy *`, `--connect-timeout 2`,
  `--max-time 4`, and `--range 0-255` on every probe invocation.
- **Retry and fallback matrix:** executes the real `qwen-apt-retry` script
  against a stateful `apt-get` stub across transient attempt-2 recovery,
  mirror-origin failure fallback on `install` and `-o … -qq update` (with
  `cp -pf` keeping `.orig` reusable at `0644`), foreign-repo (`cli.github.com`)
  failure leaving a healthy mirror and `.orig` untouched with no mirror
  warning, post-fallback stability without duplicate warnings, partial refresh
  failure during fallback still running attempt 3 (`exit 0`), total refresh +
  install failure failing closed (`exit 100`), default-sources attempt-3
  refresh, exhaustion propagating exact `rc=100`, and non-`apt-get` rejection
  (`exit 2`).
- **Bilingual design-doc pointers:** resolves every pointer introduced or
  updated in `qwen-triage.yml` in both English and `.zh-CN.md` twins,
  including verifying `2026-11-30-verify-publish-report-recovery` §7 mentions
  `::stop-commands::` and `stop_token`.

Run locally:

```bash
npx vitest run --config ./scripts/tests/vitest.config.ts \
  scripts/tests/qwen-triage-workflow.apt-resilience.test.js \
  scripts/tests/qwen-triage-workflow.test.js \
  scripts/tests/workflow-size.test.js \
  scripts/tests/qwen-runner-checkout-workflow.test.js
node --test .github/scripts/ci/classify-profile.test.mjs
bash .github/scripts/check-workflow-size.sh
node .github/scripts/check-ci-budget.mjs
# Local equivalent of the CI-only test-file-size ratchet
# (check-test-file-size.mjs requires BASE_SHA, HEAD_SHA, GITHUB_REPOSITORY, and
# GITHUB_TOKEN in CI):
git diff --numstat "$(git merge-base origin/main HEAD)" -- scripts/tests/
```

### Live container verification and acceptance criteria

Verified inside fresh `node:22-bookworm` (`apt 2.6.2`) containers on `hz16`:

1. Dead-proxy (`127.0.0.1:1`) A/B control: without `DIRECT`, `apt-get update`
   fails on all three suites; with `DIRECT`, it fetches 9.3 MB in ~1 s
   (~9–10 MB/s).
2. Exact extracted `Install PR resolver tools` + `timeout -k 30 300
qwen-apt-retry apt-get install -y --no-install-recommends util-linux zip`
   succeeds end-to-end with production proxy env (`jq`, `gh`, `util-linux`,
   `zip`).
3. Real `apt 2.6.2` fault-injection arms: bodyless `502` and sustained 502
   bursts recover through `qwen-apt-retry`; mirror-origin failure restores
   `deb.debian.org` and succeeds while foreign-repo (`cli.github.com`) failure
   leaves the VPC mirror intact.

Acceptance criteria:

- All automated suites, `check-workflow-size.sh` (`<= 470,000` bytes),
  `check-test-file-size.mjs`, `check-ci-budget.mjs`, `classify-profile.test.mjs`,
  `actionlint`, `shellcheck`, `prettier`, and `eslint` pass.
- Every mutation targeting an advertised guard (`DIRECT`, `rc=$?`, mirror
  error gate, `cp -pf` restore, `|| true` partial refresh, `grep` source gate,
  probe timeout flags, step ordering, denylist entry, doc pointers) turns the
  dedicated suite red.
