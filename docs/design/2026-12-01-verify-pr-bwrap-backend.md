# Bubblewrap (`bwrap`) Lightweight Backend for `/verify-pr`

[English](2026-12-01-verify-pr-bwrap-backend.md) | [简体中文](2026-12-01-verify-pr-bwrap-backend.zh-CN.md)

**Status:** Implemented (2026-12-01)
**Date:** 2026-12-01
**Related:** [Tiered MicroVM Isolation for `/verify-pr`](2026-11-23-verify-pr-tiered-microvm.md), [Local MicroVM Orchestration for `/verify-pr`](2026-11-28-verify-pr-vm-local-orchestration.md)

## 1. Problem Statement

[Tiered MicroVM Isolation for `/verify-pr`](2026-11-23-verify-pr-tiered-microvm.md) divides PR verification into two execution classes:

- `hardware-isolated` for forks, external or unknown authors, sponsored runs, and mandatory high-risk escalations (`firecracker`, `vfkit`, or `provider-vm`).
- `trusted-shared-kernel` for verified `local-owner` and `collaborator` PRs with zero mandatory escalations.

In v1, `LIGHTWEIGHT_BACKENDS` only contained `['container']` (Docker/OCI containers). On Linux developer hosts or ECS instances where Docker is unavailable, restricted, or adds ~288 ms per invocation cold-start overhead, maintainers lacked a native credential-free lightweight sandbox for trusted PRs without dropping to an explicit `--execution host` waiver.

At the same time, [Tiered MicroVM Isolation for `/verify-pr`](2026-11-23-verify-pr-tiered-microvm.md) §2.2 explicitly warned against fabricating `/.dockerenv` or `/run/.containerenv` from unprivileged `bwrap` (a bare-host `bwrap` process mounting `/home` and binding `/dev/null` onto `/.dockerenv` with `HOME=/tmp/empty-home` would pass `--require-isolation` while still reading `$HOST_HOME/.npmrc`), and naive read-only root binds (`--ro-bind / /`) likewise leave host `$HOME` and host credentials readable inside the sandbox.

## 2. Goals and Non-Goals

### Goals

- Add `bwrap` as a second opt-in backend in `LIGHTWEIGHT_BACKENDS = ['container', 'bwrap']` strictly scoped to `executionClass === 'trusted-shared-kernel'`.
- Preserve 100% backward compatibility: omitting `--execution` or `preferredBackend` still selects `container`.
- Enforce **minimal tmpfs root** credential isolation (`--tmpfs /` with explicit read-only binds for `/usr`, `/etc/ld.so.cache`, selected toolchains under `/opt/*`, and `/trusted-scripts`; never mounting `/` or host `$HOME`).
- Replace guest self-certification (`boundary-gate.json` / `/.dockerenv`) with **D9 host-owned `execution-record.json`** and post-teardown host-written `boundary.json` (`mode: "bwrap"`).
- Enforce fail-closed namespace isolation (`--unshare-all`, `--hostname verify-bwrap`, `--die-with-parent`, `--new-session`), direct `spawn(..., { env })` environment replacement (compatible with `bwrap 0.4.0` lacking `--clearenv`), minimal synthesized `/etc/{passwd,group,hosts,nsswitch.conf}` via `--ro-bind-data`, mandatory seccomp blocking of nested user namespaces (`CLONE_NEWUSER`, plus `x32` syscall rejection on `x64`), and optional UDS model proxy bridging over `verify-pr-model-proxy.mjs --socket`.
- Honestly disclose resource-budget enforcement (`resourceBudgetMode: "prlimit-only"` in v1, never claiming `"cgroup-v2"` without actually creating a cgroup scope; `--preflight` reports `hostCgroupV2Delegated` separately as host telemetry).

### Non-Goals

- Never permits `bwrap` for `hardware-isolated` PRs (`external`, `unknown`, forks, sponsored runs, `QWEN_VERIFY_FORCE_HARDWARE=1`, or any mandatory escalation hit).
- Does not replace Docker for rounds needing OCI image isolation, Python 3.11+ on EL8 hosts (where `/usr/bin/python3` is 3.6.8), Playwright WebKit system libraries, MySQL service containers, or multi-UID `chown`.
- Does not weaken or modify `hardware-isolated` backend selection or CI workflows.

## 3. Architecture and Design Decisions

### D1: Dedicated `mode: "bwrap"` with Host-Owned `execution-record.json` (No Fake Container Markers)

`BOUNDARY_MODES` is extended to `['container', 'bwrap', 'microvm', 'vm', 'waived']` and `LIGHTWEIGHT_BACKENDS` to `['container', 'bwrap']`.

- `verify-pr-check.mjs` refuses `boundary.json (mode: "bwrap")` unless backed by a host-held `--execution-record` whose `backend === "bwrap"`, `executionClass === "trusted-shared-kernel"`, `teardownStatus === "destroyed"`, `diskDestroyed === true`, `tokenRevoked === true`, `outputStatus === "complete"`, `workerPid > 1`, non-empty `workerExe`, `workerExitEvidence === "absent"`, and valid `bwrapIsolation` metadata (including `minimalRoot === true`, `credentialFreeEnv === true`, and `seccompNestedUsernsBlocked === true`) all verify.
- `mode: "bwrap"` never uses `boundary-gate.json`, `/.dockerenv`, or `/run/.containerenv`. Guest-planted `boundary.json` files cannot self-certify.
- If the host `--context` requires `executionClass === "hardware-isolated"` (or carries a host/VM `executionApproval`), `verify-pr-check.mjs` refuses `mode: "bwrap"` fail-closed.
- `boundaryLineWarnings()` flags reports whose `**Boundary.**` disclosure contradicts `mode: "bwrap"` by claiming a VM, microVM, waiver, or Docker image (`node:<n>` / `--network none`).

### D2: Minimal `tmpfs` Root and Synthesized `/etc` Files (Compatible with `bwrap 0.4.0`)

`scripts/verify-pr-bwrap-host.mjs` constructs the sandbox root from `--tmpfs /` rather than `--ro-bind / /`:

- Read-only system mounts: `/usr` plus usr-merge symlinks or read-only directory binds matching the host layout for `/bin`, `/sbin`, `/lib`, `/lib64`, `/etc/ld.so.cache`, optional `/etc/alternatives`, and individual public CA bundle/config files only (`/etc/ssl/certs/ca-certificates.crt`, `/etc/ssl/certs/ca-bundle.crt`, `/etc/ssl/cert.pem`, `/etc/ssl/openssl.cnf`, `/etc/pki/tls/certs/ca-bundle.crt`, `/etc/pki/tls/certs/ca-bundle.trust.crt`, `/etc/pki/tls/cert.pem`, `/etc/pki/tls/openssl.cnf`, `/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem`, `/etc/pki/ca-trust/extracted/openssl/ca-bundle.trust.crt` — never mounting `/etc/ssl`, `/etc/pki`, `/etc/ssl/certs`, or `/etc/pki/tls/certs` directories so private TLS keys stay excluded).
- Synthesized minimal `/etc` files injected via `--ro-bind-data <fd>` (zero exposure of host `/etc`):
  - `/etc/passwd` and `/etc/group` (single `verify` entry for the current UID/GID so `os.userInfo()` succeeds without reading host `/etc/passwd`).
  - `/etc/hosts` (`127.0.0.1 localhost`, `::1 localhost`) and `/etc/nsswitch.conf` (`hosts: files`) so Vite/Vitest and local loopback servers resolve `localhost` under `--unshare-net`.
- Ephemeral `--tmpfs /tmp` and `--tmpfs /home/verify` (`HOME=/home/verify`); host `$HOME` is never mounted, and an unresolvable host `$HOME` (or caller-supplied `hostHome`) fails closed rather than silently disabling the credential-path guard.
- Explicit `--toolchain <host-dir>:<name>` bindings mount only approved toolchain directories read-only at `/opt/<name>` (adding `/opt/<name>/bin` to `PATH`, whose base entries are `/usr/bin:/bin`, when `<host-dir>/bin` exists). Binding `/`, `/home`, `$HOME`, system roots (`/etc`, `/run`, `/var/run`, `/proc`, `/sys`, `/dev`), any credential directory (`.ssh`, `.aws`, `.azure`, `.config/gh`, `.config/gcloud`, `.kube`, `.docker`, `.qwen`, `.npmrc`, `.git-credentials`, `.netrc`), or any path overlapping writable `prCloneDir` / `artifactDir` (for `trustedScriptsDir`, `toolchainBinds`, or `proxySocketDir`) is refused fail-closed, as is any `artifactDir` equal to or containing `prCloneDir`.
- Environment clearing runs via direct `spawn(..., { env })` rather than `bwrap --clearenv` so EL8/Alibaba Cloud Linux 3 hosts shipping `bwrap 0.4.0` work out of the box. Shared `CREDENTIAL_ENV` (used by the existing container gate) is left unchanged so existing container workflows see zero behavioral tightening; bwrap enforces its own superset (`BWRAP_EXTRA_CREDENTIAL_ENV` + `HOME`/`QWEN_HOME` overrides + `SECRET_ENV_NAME_RE` covering tokens, secrets, private keys, JWTs, `*_AUTH`/`*_KEY`, datastore `*_URL`/`*_URI`, `PGPASSWORD`, `MYSQL_PWD`, while allowing only the revocable per-round `QWEN_VERIFY_PROXY_TOKEN`).
- Sandbox UTS isolation sets `--hostname verify-bwrap` so hostnames are not fingerprinted from inside the sandbox. Every non-test script file (`.js`/`.cjs`/`.mjs`/`.ts`/`.cts`/`.mts`/`.jsx`/`.tsx`/`.py`, excluding `/src/`, `__tests__`/`test`/`tests`/`fixtures`, and `*.test.*`/`*.spec.*`) under `scripts/`, `packages/**/scripts/`, or `integrations/**/scripts/`, workspace-root lifecycle/build hooks (`build`/`install`/`postinstall`/`preinstall`/`prepare` in `.js`/`.cjs`/`.mjs`/`.ts`/`.cts`/`.mts`/`.py` at 1–2 levels under `packages/` or `integrations/`, excluding `/src/`), and `esbuild*` / `build.mjs` build entry points trigger mandatory `build-or-install-script` escalation to `hardware-isolated` fail-closed without maintaining a fragile basename allowlist.

### D3: Seccomp Blocking of Nested User Namespaces

Because `bwrap` runs inside an unprivileged user namespace, a process inside the sandbox can otherwise call `unshare(CLONE_NEWUSER)` / nested `bwrap`. `buildNestedUsernsSeccompBpf()` generates a zero-dependency classic BPF filter (`struct sock_filter[]`) for `x64` (`AUDIT_ARCH_X86_64`) and `arm64` (`AUDIT_ARCH_AARCH64`) loaded via `bwrap --seccomp <fd>`:

- Verifies `seccomp_data.arch` (returns `EPERM` on mismatch to block compat-ABI syscall confusion), and on `x64` rejects any `nr` carrying `__X32_SYSCALL_BIT` (`0x40000000`) with `EPERM`.
- Denies `SYS_unshare` and `SYS_clone` when `CLONE_NEWUSER` (`0x10000000`) is set in `args[0]` (`SECCOMP_RET_ERRNO | EPERM`).
- Returns `ENOSYS` for `SYS_clone3` (standard container runtime pattern so glibc `pthread_create` and Node `worker_threads` fall back cleanly to `clone`, which is filtered for `CLONE_NEWUSER`).
- Allows all other syscalls (`SECCOMP_RET_ALLOW`).

`probeBwrapCapabilities()` verifies both positive and negative enforcement live on the host by bind-mounting the exact probed `bwrap` binary to `/opt/probe-bwrap` and checking both `Seccomp: 2` and a real kernel permission refusal (not exit `126`/`127`) from `/opt/probe-bwrap --unshare-user`. `--no-seccomp` is accepted only on `--preflight` for A/B liveness diagnostics; `run` and `verify-pr-check.mjs` both require `seccompNestedUsernsBlocked === true`.

### D4: Network Isolation and Optional UDS Model Proxy

- Default execution uses `--unshare-all` (including `--unshare-net`), leaving only a private sandbox `lo` interface: host loopback TCP and external TCP fail (`ECONNREFUSED` / `ENETUNREACH`), host abstract Unix sockets are unreachable, while sandbox-internal `127.0.0.1` servers (Vitest, test rigs) work normally.
- When `--model-upstream <base-url>` and `--model-key-file <host-path>` (or programmatic `proxyOptions`) are provided, `runBwrapRound()` reads the API key strictly host-side, starts `createModelProxy()` on a private host Unix domain socket (`socketDir/model.sock`) with a per-round token file, read-only binds `socketDir` to `/proxy`, and exposes `QWEN_VERIFY_PROXY_SOCKET=/proxy/model.sock` and `QWEN_VERIFY_PROXY_TOKEN` inside the sandbox. Teardown closes the server, revokes the token file via `reapOwnership()`, and deletes `socketDir`.

### D5: Honest Resource-Budget Disclosure and Lifecycle Teardown

- Because v1 of the `bwrap` host launcher does not create a cgroup scope, `--preflight` (`probeBwrapCapabilities()`) validates that `prlimit` is a real non-group/world-writable executable (failing closed when missing), `buildBwrapLaunchPlan()` refuses resource caps without an absolute `prlimitPath`, and records report `resourceBudgetMode: "prlimit-only"` (never claiming `"cgroup-v2"` without actually enforcing memory/PID cgroup limits; `--preflight` exposes `hostCgroupV2Delegated` separately as host telemetry). Per-process `prlimit --fsize` is applied by default while `--nproc` remains opt-in (`--max-nproc <n>`) because Linux accounts `RLIMIT_NPROC` per real host UID across all sessions even inside a user namespace.
- `runBwrapRound()` verifies before launch that `prCloneDir` is a git checkout root whose `HEAD` matches `contextSnapshot.headRefOid`, spawns `bwrap` in a dedicated process group (`detached: true`), persists `ownership.json` via `writeOwnershipRecord()` (killing and cleaning up if ownership persistence fails), enforces `timeoutSec`, runs `reapOwnership()` to guarantee worker absence, scratch cleanup, and token revocation, re-validates `artifactDir` after worker exit (refusing any post-round symlink replacement or realpath drift), records `commandExitCode` in `execution-record.json` (and `exitCode` in the launcher JSON) separately from `outputStatus` (so rounds whose tests exit non-zero still certify `outputStatus: "complete"` while timeouts/truncation/spawn failures fail closed), and finalizes `execution-record.json` and `boundary.json (mode: "bwrap")` via `writeExecutionRecordAndBoundary({ verifyLivePid: true })`.
- `verify-pr-prepare.mjs --execution bwrap --context-out <path>` refuses any PR that classifies as `hardware-isolated` before writing snapshots or calling review-state APIs.

### D6: Launch Integrity — Certify Only a Workload That Actually Ran

A `bwrap` exit code cannot distinguish "the sandbox never started the command" from "the command ran and returned non-zero", so the launcher proves the former separately and refuses to certify it.

- **Round-start marker.** The launch plan wraps the command so that `<artifactGuestPath>/.verify-round-started` is written only once the program is known to be executable, then `exec`s it. The host clears any stale marker before launch (a PR could commit one), reads it after teardown, and removes it so it never becomes an artifact. Without it, `outputStatus` is `"failed"` and no `boundary.json` is written.
- **Executability, not just resolvability, at every level.** `command -v` accepts a script whose shebang interpreter is absent, and on some shells a directory; the same gap recurs one level down for the interpreter itself and for an `env` shebang's target. The wrapper therefore walks the whole chain rather than patching one level: each resolved program must be an executable regular file, and `env`'s target is resolved after `-S` / `--split-string`. Every position needs an external file, the command after `--` included: a slashless name is looked up through PATH the way `execvp` does, because running a builtin through `exec` is not portable — measured, dash refuses cd/eval/umask/command and bash refuses eval, while a name with an external counterpart such as true or echo still resolves and runs. Without `-S` the kernel passes the whole shebang tail as a single argument, so the target is that entire string rather than its first word. A shebang may carry at most one argument word: the kernel passes the tail as a single argument, and whether several options inside it are accepted is interpreter-specific — measured, `sh -e -x`, `sh | cat` and `python3 -u -B` fail while `perl -w -T` runs, so the walker takes the conservative side and `perl -w -T` is a disclosed over-refusal with the one-word workaround `perl -wT`. The two chain mechanisms are bounded differently: a direct `#!<script>` recurses inside one execve and the kernel refuses the sixth indirection, so the walker refuses it too; each `env -S` hop is a fresh process whose counter resets, so a twelve-hop env chain really runs and is certified. The 32-hop total bound terminates a cycle, and because env chains are not kernel-bounded it also refuses a legitimate chain longer than that — a deliberate limit, not a claim about the kernel. Exit codes 126/127 are deliberately **not** treated as evidence of a failed exec: a workload that legitimately exits with those codes is still certified.
- **Five shapes are refused rather than guessed at.** Four need another program's own option grammar: an `env` option other than `-S` / `--split-string` before the target; an option between `-S` and the program, such as `-u NAME`; an `env -S` string whose quotes span words; and two option words after a non-env interpreter. The fifth is a builtin with no external counterpart, such as `umask`, which bash's `exec` can run but dash's cannot. All five would run somewhere, so these are deliberate over-refusals in exchange for never certifying a round that did not start — scanning past an unresolvable word after `-S` instead certified `-S <absent> sh`, which the kernel refuses, and skipping an assignment without `-S` certified `env FOO=1 sh`, which re-execs the script until the round times out.
- **Workspace credential scan.** The container recipe scans for gitignored credential files before running PR commands; `bwrap` mounts the same checkout read-write at `/work`, so `runBwrapRound()` runs `scanIgnoredCredentials()` from the trusted host copy against the actual checkout and refuses on a hit or a scan failure.
- **Clean tree at launch, not only at prepare.** `prepare` and `run` are separate invocations, so a tracked-file edit between them keeps `HEAD` unchanged while changing the code that runs. The launcher re-runs the working-tree consistency check with `prepare`'s hardened `gitStatusArgs`, excluding only this round's own artifact directory, and after the shape/seccomp gates so their more specific refusals are not masked. `git status` trusts the index, so an `assume-unchanged` or `skip-worktree` bit set in that window hides the edit; the launcher applies `prepare`'s rule and refuses any entry that is not a plain cached `H`.
- **Key confinement against the final mount set.** The model key is checked against every source the finished plan binds, not only the caller-supplied mounts: a key under a default read-only system bind would still be readable inside the sandbox, where per-round proxy token revocation cannot reach it.
- **Context injection.** The validated context file is bind-mounted read-only at `/verify-context.json` and published as `QWEN_VERIFY_CONTEXT`, so the sandboxed command reads the bytes the host verified rather than a writable copy under `/work`.
- **A client path for the proxy.** The shipped provider speaks HTTP to a `baseURL` and does not read `QWEN_VERIFY_PROXY_SOCKET`. Because sandbox `lo` is already up, a host-authored loopback-only TCP-to-UDS bridge (`scripts/verify-pr-proxy-bridge.mjs`) is delivered as read-only `--ro-bind-data`, started before the workload, and `OPENAI_BASE_URL` points at it. The bridge signals readiness inside the sandbox `tmpfs`; if readiness never arrives the workload is not started, so a broken bridge fails the round closed. It is deliberately not written into `socketDir`, which the reaper removes with a non-recursive `rmdir` on purpose.
- **The client path must be usable, not merely present.** The proxy relays exactly one path, derived from the upstream URL, so `OPENAI_BASE_URL` carries that same base path rather than a hardcoded `/v1`; a prefixed upstream such as `/compatible-mode/v1` would otherwise be refused with 403 before reaching the model. The provider also refuses to start without an API key, so the launch plan sets `OPENAI_API_KEY` to this round's proxy token. That value is generated by the host and injected after the caller-env credential filter, so a caller still cannot supply `OPENAI_API_KEY`; the real upstream key is substituted host-side and never enters the sandbox.
- **The boundary disclosure names the backend.** Detecting a foreign-boundary claim from prose needs an open verb and preposition inventory plus negation scope over it, and both directions were measured to miss shapes. The contradiction detector is kept as an advisory signal, and a positive requirement is added: on a `bwrap` round the `**Boundary.**` line must name `bwrap` or `bubblewrap`. A disclosure that only says what the round did not use is flagged without guessing at intent.

## 4. Constraints and Residual Risks

- **Shared host kernel:** `bwrap` shares the host Linux kernel; it provides credential, filesystem, PID, IPC, UTS, and network confinement for trusted PRs, not hardware virtualization.
- **Shared host userland:** tools come from host `/usr` and mounted `/opt/*` directories rather than a pinned OCI image. Host Python 3.6.8 on EL8 cannot run Python 3.7+ suites, and single-UID userns mappings (`<uid> 0 1`) cause `chown` to fail with `EINVAL`.
- **No `tmpfs --size` on `bwrap 0.4.0`:** older `bwrap` builds do not support `--size` for `--tmpfs`, and cgroup v1 hosts lack unprivileged memory/PIDs cgroup quotas (`resourceBudgetMode: "prlimit-only"`).

## 5. Validation Plan and Acceptance Criteria

- `scripts/tests/verify-pr-bwrap-host.test.js` passes unit tests for BPF generation, launch-plan rejection of unsafe binds/env vars, and live Linux integration tests (which self-skip on hosts without `bwrap` or unprivileged user namespaces) covering `--preflight`, 6-namespace unsharing, live seccomp blocking of nested `unshare --user` / `bwrap` while Node `worker_threads` succeed, credential/symlink hiding, `--unshare-net` + UDS model proxy round-trip with token revocation, full `runBwrapRound` -> `verify-pr-check.mjs` pass, and fail-closed refusals (escalated/external PR, wrong-HEAD clone, tampered digest, timeout reaping, forged `boundary.json`).
- Updated suites `verify-pr-check.test.js`, `verify-pr-prepare.test.js`, `verify-pr-vm-lifecycle.test.js`, and `verify-pr-vm-runner.test.js` — plus regression suites `verify-pr-model-proxy.test.js` and `qwen-triage-workflow.test.js` — all pass without regression.
- `npm run lint` and `npm run format` checks pass cleanly on all modified and new files.
