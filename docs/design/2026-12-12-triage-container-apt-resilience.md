# Triage / Tmux / Verify Container `apt` Mirror & Retry Resilience

[English](2026-12-12-triage-container-apt-resilience.md) | [简体中文](2026-12-12-triage-container-apt-resilience.zh-CN.md)

Status: implemented. Scope: the three `node:22-bookworm` container jobs in
`.github/workflows/qwen-triage.yml` (`triage`, `tmux-testing`, and `verify`).

Each job bootstraps system tools from a bare `node:22-bookworm` image before
checkout. This document holds the rationale for the container `apt` mirror
probe, proxy bypass, retry helper, and fallback policy so the workflow stays
well under the repository's 470,000-byte size gate.

## 1. Intranet Debian mirror probe and `DIRECT` proxy bypass

On the ECS runner fleet, container jobs inherit `HTTP_PROXY`/`http_proxy`
pointing at the host Docker egress bridge (`172.17.0.1:7890`), which routes
`deb.debian.org` (Fastly CDN) over the cross-border Hong Kong proxy. That path
takes ~9 s for `apt-get update` and is exposed to transient edge `502 Bad
Gateway` responses (observed on `verify` run `48911213830` / job
`150426877445`, where `bsdutils` from `bookworm-security` returned 502 while
the other 11 packages from the same origin succeeded 160 ms later).

Before the first `apt-get` call in each container job:

- `/etc/apt/apt.conf.d/99-qwen-ci` sets `Acquire::http::Timeout "30";`,
  `Acquire::https::Timeout "30";`, `Acquire::Retries "3";`, and
  `Acquire::http::Pipeline-Depth "0";` (eliminating HTTP/1.1 pipelining bugs
  through HTTP proxies and shrinking stalled-socket wait time from apt's
  120 s default to 30 s).
- The step probes `http://mirrors.cloud.aliyuncs.com` directly using
  `curl --noproxy '*' --connect-timeout 2 --max-time 4 --range 0-255` on
  **both** `debian/dists/bookworm/InRelease` and
  `debian-security/dists/bookworm-security/InRelease`, requiring both responses
  to contain `BEGIN PGP SIGNED MESSAGE` (rejecting captive portals or HTML 200
  error pages) and short-circuiting the second probe if the first fails so
  non-VPC runners (`ubuntu-latest` under the triage kill-switch, or external
  hosts) pay at most one 2 s connect timeout.
- When both probes succeed and `/etc/apt/sources.list.d/debian.sources` uses
  `^URIs: http://deb.debian.org/`, the original file is backed up with
  `cp -pf` to `/etc/apt/debian.sources.orig` (outside `sources.list.d/` so
  `apt` emits no ignored-extension warning, and `-p` preserves `0644`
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

## 2. Why `Acquire::Retries` is not enough, and how `qwen-apt-retry` falls back

Empirically verified inside `node:22-bookworm` against a local HTTP server
returning `502 Bad Gateway` for a `.deb` package: Debian bookworm's `apt`
treats HTTP 502 as non-transient and exits `100` after a **single** request
even with `Acquire::Retries "3"` configured. Setting `Acquire::Retries` alone
does not protect against the 502 class that failed job `150426877445`.

Each container job therefore installs `/usr/local/bin/qwen-apt-retry`
(root-owned `0755`, invoked explicitly at every `apt-get` call site rather
than shadowing `/usr/bin/apt-get`):

1. Validates `$1 == 'apt-get'`, parses leading `apt-get` options (including
   value-taking flags `-o`, `-c`, `-t`, `--option`, `--config-file`,
   `--target-release`) to detect whether the subcommand is `update`.
2. Runs up to 3 attempts, capturing the real exit code (`rc=0; apt-get "$@" ||
rc=$?`) and propagating `$rc` on exhaustion (failing closed).
3. Attempt 2 retries directly after a 2 s delay without abandoning the fast
   VPC mirror; `apt` reuses already-downloaded archives in
   `/var/cache/apt/archives/`, so a single-package 502 recovers in under a
   second.
4. Before attempt 3 (only after two consecutive failures):
   - If `/etc/apt/debian.sources.orig` exists, the helper emits a `::warning::`
     and restores `deb.debian.org` via `mv -f`. For non-`update` invocations
     (`install`), it first refreshes package lists (`apt-get update || { sleep
"$delay"; apt-get update; }`), because `/var/lib/apt/lists/` entries are
     keyed by repository hostname and `deb.debian.org` lists do not exist yet.
   - If already on default `deb.debian.org` (no `.orig`) and running a
     non-`update` command, it runs `apt-get update || true` before the final
     attempt to heal stale-index 404s.

The `githubcli-archive-keyring.gpg` `curl` download in all three jobs also
adds `--retry 3 --retry-delay 2 --max-time 30`.

## 3. Pre-checkout placement, security, and timeout budget

- **Pre-checkout inline bootstrap:** Tool installation runs before repository
  checkout (and before `git` is installed), while the persistent runner
  workspace still holds the previous run's untrusted tree. It therefore lives
  inline in the workflow rather than sourcing a checked-out `.github/scripts/`
  file, writes only to container-local root-owned `/etc/apt/` and
  `/usr/local/bin/`, and never reads from `$GITHUB_WORKSPACE`.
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
  `2026-11-30-verify-publish-report-recovery.md` §1 for `::stop-commands::`),
  and `.github/workflows/.size-baseline` was lowered to the measured post-edit
  size (467,857 bytes).
