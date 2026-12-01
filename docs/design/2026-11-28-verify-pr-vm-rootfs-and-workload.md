# Production Golden Rootfs and `qwen` CLI Guest Workload for `/verify-pr` MicroVMs

[English](2026-11-28-verify-pr-vm-rootfs-and-workload.md) | [简体中文](2026-11-28-verify-pr-vm-rootfs-and-workload.zh-CN.md)

**Status: implemented and verified (Phase 3A on top of PR #18581). Date: 2026-11-28.**

## 1. Context and Goal

With PR #18552 and PR #18581 completing Phase 2, the repository contains the full local microVM execution substrate (`verify-pr-vm-{host,channel,collector,lifecycle,runner,image}.mjs`, `verify-pr-vm-guest-{init.sh,vsock.py,runner.py}`). However, running a real `/verify-pr` round inside a microVM still lacks two production pieces:

1. **A reproducible production golden rootfs build** carrying Node 22, Git, Python 3, `iproute2`, `jq`, `zip`/`unzip`, clean PID-1 poweroff support (`busybox-static`), and the released `@qwen-code/qwen-code` CLI — sanitized per D8 (no `machine-id`, SSH host keys, saved random seeds, container markers, or credential residue) and packed offline into a read-only ext4 image with a verifiable SHA-256 manifest.
2. **A standard guest `qwen` CLI workload (`scripts/verify-pr-vm-guest-workload.py`)** that receives whitelisted PR metadata and model coordinates from the host input manifest, pins `.qwen/` to `baseRefOid`, runs the released `qwen` CLI against the loopback `model-bridge` in a credential-stripped non-root guest environment, filters and sanitizes produced artifacts against the bounded collector contract, and falls back fail-closed to a `verify-pr-check`-compliant `inconclusive` report on agent failure.

## 2. Scope and Constraints

- **In scope (Phase 3A):**
  - Backward-compatible optional `modelProxy.model` and whitelisted `prContext` fields on the `verify-pr-input-v1` manifest (`scripts/verify-pr-vm-channel.mjs`, `scripts/verify-pr-vm-guest-vsock.py`, `scripts/verify-pr-vm-runner.mjs`).
  - Minor compatibility hooks in `scripts/verify-pr-vm-guest-init.sh` (BusyBox `poweroff`/`ip` fallback on Debian rootfs) and `scripts/verify-pr-vm-guest-runner.py` (auto-discovery of `/opt/qwen/guest-workload.py` below `/opt/qwen/workload.sh`, Python execution via `sys.executable`, and forwarding `QWEN_VERIFY_PR_NUMBER` / `OPENAI_MODEL`).
  - Standard guest workload `scripts/verify-pr-vm-guest-workload.py` with collocated unit tests `scripts/tests/verify-pr-vm-guest-workload.test.js`.
  - Audited rootfs recipe `scripts/verify-pr-vm-rootfs.Dockerfile` and offline `buildGoldenExt4Image` / `build-golden` CLI in `scripts/verify-pr-vm-image.mjs` (reusing existing `approvedRoots`, `vaultDir`, single-link, symlink-escape, and atomic promotion guards).
  - This bilingual design document (`docs/design/2026-11-28-verify-pr-vm-rootfs-and-workload.{md,zh-CN.md}`).
- **Out of scope (deferred to Phases 3B–5):**
  - Changing default `--execution` routing in `scripts/verify-pr-prepare.mjs` or `.qwen/skills/verify-pr/SKILL.md` (Phase 3B).
  - Host dependency gateway on a fourth vsock port for live npm/Maven/browser downloads (Phase 3C).
  - Java/Maven or Chromium rootfs profiles, `.github/workflows/qwen-triage.yml` CI migration, and default cutover (Phases 4–5).
  - Changes under `packages/` or `/review`.
- **Backward compatibility:** Omitting `modelProxy.model` and `prContext` emits byte-identical `verify-pr-input-v1` manifests and `trustedInputDigest` values. Existing `/opt/qwen/workload.sh` overrides and `derive` CLI invocations keep identical behavior.

## 3. Design Decisions

### 3.1 Backward-Compatible PR Context and Model Coordinates (`verify-pr-input-v1`)

- `buildInputManifest()` and both validators (Node `verify-pr-vm-channel.mjs` and Python `verify-pr-vm-guest-vsock.py`) accept two optional additions while preserving `schemaVersion: "verify-pr-input-v1"`:
  - `modelProxy.model`: optional single-line model identifier matching `/^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,199}$/` (rejects whitespace, newlines, control chars).
  - `prContext`: optional whitelisted object carrying only `{ number, title, body, author, commits, previousReport }`. Unknown keys and forbidden secret keys are rejected fail-closed.
- `sanitizePrContextForGuest(contextSnapshot, options)` extracts only those whitelisted fields from a host context snapshot — never forwarding `trustClassification`, `executionApproval`, or host paths — and truncates oversized `body` / `previousReport` fields explicitly so manifests remain within `DEFAULT_MAX_MANIFEST_BYTES` (256 KiB).
- `runHardwareRound()` forwards `modelProxy.model` when configured and attaches `prContext` only when opted in (`roundInput.includePrContext === true` or explicit `roundInput.prContext`), preserving every existing test and digest.

### 3.2 Production Golden Rootfs Recipe and Offline `build-golden` CLI

- `scripts/verify-pr-vm-rootfs.Dockerfile` builds on `node:22-bookworm` (`ARG BASE_IMAGE`), supports optional `ARG APT_MIRROR` and `ARG NPM_REGISTRY` overrides (defaulting to upstream), installs minimal runtime utilities (`iproute2`, `busybox-static`, `jq`, `zip`, `unzip`, `ca-certificates`), installs the released `@qwen-code/qwen-code` CLI (`ARG QWEN_CLI_SPEC`), clears package caches, and embeds zero credentials.
- `scripts/verify-pr-vm-image.mjs` adds `sanitizeGoldenRootfsTree()`, `verifyGoldenRootfsTools()`, `buildGoldenExt4Image()`, and the `build-golden` subcommand:
  - Accepts either `--from-tar <rootfs.tar>` (fully offline, zero Docker dependency) or `--from-docker-image <ref>` (non-executing `docker create` + `docker export` + `docker rm -f`, recording image digest).
  - Validates tar archives fail-closed before extraction (verifying 512-byte header checksums, strict typeflag allowlist, matching GNU tar's zero-payload stride on directory/hardlink/symlink entries, rejecting `..` traversal, out-of-tree links, device nodes, trailing-slash regular entries with non-zero size, PAX global `path`/`linkpath`/`size` stride overrides, PAX `GNU.sparse.*` / `GNU.dumpdir` / `*.xattr.*` / `*.acl.*` / `hdrcharset` / malformed framing, and stacked unconsumed metadata headers), unpacks into a private `0700` temp tree with `--no-same-owner`, and re-audits the extracted tree (`assertCleanExtractedRootfsTree`) to reject any device node, FIFO, or socket before `mkfs.ext4`.
  - Runs **D8 sanitization** via `ensureSafeExtractPath` (never following image symlinks outside the extract tree): removes `/etc/machine-id`, `/var/lib/dbus/machine-id`, `/etc/ssh/ssh_host_*`, `/var/lib/systemd/random-seed`, `/var/lib/urandom/random-seed`, `/.dockerenv`, `/run/.containerenv`, credential/config directories under `/root` and `/home/node` (`.qwen`, `.ssh`, `.npmrc`, `.gitconfig`), empties `/tmp` and `/var/tmp`, ensures `/proc`, `/sys`, `/dev`, `/run`, `/work` (`0700`) exist, and links `/sbin/poweroff` and `/sbin/reboot` to `/bin/busybox` when missing.
  - Verifies required guest tools fail-closed (`standard` profile: `node`, `git`, `python3`, `qwen`, `ip`, plus `poweroff` or `busybox`; `minimal` profile: `python3`, plus `poweroff` or `busybox`) without following symlinks outside the extract tree.
  - Injects audited repository scripts (`/opt/qwen/guest-vsock.py`, `/opt/qwen/guest-runner.py`, `/opt/qwen/guest-workload.py`, `/opt/poc/init`), re-verifying every copied file's SHA-256, builds the independent ext4 image via `mkfs.ext4 -F -b 4096 -U random -d <tree>` (default 3072 MiB), and publishes atomically via `linkSync` + `unlinkSync`.
  - Optionally emits a `verify-pr-golden-image-v1` manifest JSON (`--manifest-out`) under the same `approvedRoots` / `vaultDir` / no-overwrite guards.

### 3.3 Standard `qwen` CLI Guest Workload (`scripts/verify-pr-vm-guest-workload.py`)

- Pure Python 3 standard library; discovered by `verify-pr-vm-guest-runner.py` as `/opt/qwen/guest-workload.py` (when `/opt/qwen/workload.sh` is absent) and executed via `sys.executable`.
- Executes six fail-closed stages inside the guest:
  1. **Validate inputs & render read-only context:** reads `$QWEN_VERIFY_INPUTS_DIR/manifest.json`, validates `OPENAI_BASE_URL`, `OPENAI_API_KEY`, model ID, and `qwen` CLI executable; writes `$WORK_ROOT/verify-context/pr.json` (and `previous-report.md` if present) mode `0444`.
  2. **Base-pin `.qwen/`:** strips any PR-branch `.qwen` (without following symlinks) and extracts `baseRefOid:.qwen` via hardened `git archive` with safe tar validation, recording the SHA-256 prefix of `.qwen/skills/verify-pr/SKILL.md`. If `baseRefOid` has no `.qwen`, PR-introduced `.qwen` remains absent.
  3. **Prepare isolated agent home & drop guest root:** creates fresh `agent-home/.qwen/settings.json` pointing at `OPENAI_BASE_URL` via `envKey: "OPENAI_API_KEY"` and a dedicated `scratch/` (`TMPDIR`). When running as guest UID 0 (unless `QWEN_VERIFY_KEEP_ROOT=1`), resolves a non-root user fail-closed: an explicit `QWEN_VERIFY_AGENT_USER` is authoritative and fails closed if empty, missing, or UID 0; when unset, prefers `node`, falls back to `nobody`, and fails closed if neither non-root account exists (so PR code never silently runs as guest UID 0). Keeps `inputs/` and `artifacts/` at `0700 root:root` and `verify-context/` + `repo/.qwen/` read-only `root:root`, chowns `repo` (excluding `.qwen`), `agent-home`, and `scratch` to that non-root user, and spawns `qwen` as that user. This prevents PR code from modifying base-pinned skills/context or planting files in `artifacts/`, while preserving non-root semantics for `chmod` tests.
  4. **Run released `qwen` CLI:** launches `qwen --auth-type openai --approval-mode yolo --model <model> --prompt <prompt> --append-system-prompt <guidance> --output-format stream-json` in a stripped environment with empty `GH_TOKEN`/`GITHUB_TOKEN` and `NO_PROXY=127.0.0.1,localhost`, inside its own process group (`start_new_session=True`) under a bounded timeout (`SIGKILL` to the full process group on expiry).
  5. **Filter, sanitize, redact, and bound artifacts:** locates the latest non-symlink `repo/tmp/*-verify-*` round directory (or `scratch/round-output`), probes the 5 contracted top-level files directly by exact name first (immune to spam-file `scandir` truncation), copies only regular (`O_NOFOLLOW` + `O_NONBLOCK` + `S_ISREG`) files matching the collector allowlist (`report.md`, `verdict.txt`, `assertions.json`, `mutations.json`, `comment.md`, valid PNG `evidence/<NN>-<kebab>.png`, `logs/<flat>.{log,txt,json}`), validates PNG chunk framing/CRC32 and strips all ancillary metadata chunks (`tEXt`/`zTXt`/`iTXt`/`iCCP`/private chunks) plus post-`IEND` trailing bytes (refusing any PNG still containing a round token), drops authority files (`boundary.json`, `boundary-gate.json`, `execution-record.json`) and unknown files, strips ANSI escape sequences and collector-disallowed control bytes (including `0x7f` DEL), redacts all per-round model/dependency tokens (including URL-encoded and truncation-boundary occurrences) across every text artifact, summary, and agent log, and enforces collector file-count/size budgets with tail truncation on `logs/agent-stdout.log` / `logs/agent-stderr.log`.
  6. **Validate & fail-closed fallback:** verifies the collected triad against `verify-pr-check.mjs` structural rules (`verdict.txt` enum, non-empty `report.md`, valid `assertions.json` counts and attribution). If the agent crashed, timed out, or produced an invalid/incomplete triad, writes a `verify-pr-check`-compliant `inconclusive` fallback report (`attribution: "harness"`) while preserving diagnostics in `logs/workload-summary.json` and `logs/agent-std{out,err}.log`. Valid agent reports are preserved intact (never overriding the agent's verdict).

## 4. Constraints and Risks

- **Offline package installs:** Without Phase 3C's dependency gateway, PRs requiring fresh uncached network downloads inside the guest cannot fetch external packages; the rootfs carries Node 22, Git, Python 3, `jq`, `zip`/`unzip`, and the released `qwen` CLI, and PRs requiring external registries remain under `Not covered` until Phase 3C lands.
- **Image size vs. jailer `fsize`:** Production Node 22 + `qwen` CLI ext4 images are ~2–3 GiB; callers must configure Firecracker `maxFsizeBytes >= imageBytes` (enforced fail-closed by `stageLocalVmRound` from PR #18581).
- **Non-Linux hosts:** `build-golden` requires `mkfs.ext4` (`e2fsprogs`) and `tar`, failing closed with a clear error when unavailable (such as stock macOS).

## 5. Acceptance Criteria

1. `buildInputManifest()`, `fetchRoundInputFromSocket()`, `verify-pr-vm-guest-vsock.py`, and `runHardwareRound()` accept optional `modelProxy.model` and whitelisted `prContext` while keeping omitted-field manifests byte-identical and rejecting unknown/secret fields.
2. `sanitizeGoldenRootfsTree()`, `verifyGoldenRootfsTools()`, and `buildGoldenExt4Image()` remove all D8 persistent-identity and credential files, reject tar traversal/escape and missing required tools fail-closed, inject all four audited guest scripts with SHA-256 verification, and emit a valid `verify-pr-golden-image-v1` manifest.
3. `verify-pr-vm-guest-workload.py` completes full end-to-end rounds through `runHardwareRound` + `verify-pr-vm-guest-runner.py` + `verify-pr-check.mjs`: pinning `.qwen/` to `baseRefOid`, writing read-only `pr.json` + `previous-report.md` + `settings.json`, stripping ANSI/control bytes, dropping `boundary.json`/symlinks/unknown files, preserving valid agent verdicts, and emitting `verify-pr-check`-passing `inconclusive` fallbacks on agent crash, timeout, or malformed output.
4. `verify-pr-vm-guest-init.sh` passes `sh -n` and `shellcheck -s sh` (0 warnings); all Python scripts pass `python3 -m py_compile`; all `/verify-pr` script unit suites plus Prettier and ESLint pass.
5. On a Linux aarch64 KVM host, a production Node 22 + Git + Python 3 + `qwen` CLI golden ext4 image built via `verify-pr-vm-image.mjs build-golden` boots under real Firecracker + jailer + `runHardwareRound({ stageAssets: true, runChecker: true })`, materializes a real two-OID Git bundle, invokes the real `qwen` CLI over loopback `model-bridge` against a local mock OpenAI upstream, uploads collector-validated artifacts, and finishes with `ok: true`, `checkExitCode: 0`, `boundary.json (mode: "microvm")`, `teardownStatus: "destroyed"`, and unchanged golden kernel/rootfs SHA-256 digests.

## 6. Verification Evidence

Verified on Linux `aarch64` KVM host (2026-11-28):

1. **Production OCI build + offline golden ext4 image derivation:**
   - Built `scripts/verify-pr-vm-rootfs.Dockerfile` on `node:22-bookworm` with released `@qwen-code/qwen-code` (`v0.28.7`) in 23.2s.
   - Ran `node scripts/verify-pr-vm-image.mjs build-golden --from-docker-image ... --size-mib 2560`: validated all 35,726 tar entries without loop mounting, scrubbed `/.dockerenv` (D8), verified all required `standard` tools (`node`, `git`, `python3`, `qwen`, `ip`, `poweroff`, `busybox`), injected all 4 audited guest scripts with SHA-256 checks, and emitted a 2,684,354,560-byte ext4 image + `verify-pr-golden-image-v1` manifest.
2. **Real Firecracker v1.18.0 + Jailer + `/dev/kvm` end-to-end round with released `qwen` CLI:**
   - Ran `runHardwareRound({ stageAssets: true, applyChown: true, runChecker: true, verifyLivePid: true })` on the built 2.5 GiB golden ext4 image with `vmmUid=65534, vmmGid=104 (kvm)`, 2 vCPUs, 2048 MiB RAM, and a local mock OpenAI SSE upstream (no internet, no real API key).
   - Caught and fixed a real microVM-only bug (`0700 /work` prevented the dropped-root `node` UID 1000 agent from traversing to `agent-home/.qwen/settings.json`, causing exit code 52); fixed via execute-only `o+x` ancestor traversal (`ensure_traverse_ancestors`) while keeping `inputs/` and `artifacts/` at `0700 root:root`.
   - Re-run completed in **16.8s** total (real `qwen` CLI `v0.28.7` completed 3 SSE chat/tool turns in **4.3s**):
     - Guest isolation verified: `interfaces: ["lo"]`, `noNic: true`, `hasDirectoryShare: false`, `entropy.written: true` (32 bytes).
     - Base-pinned `.qwen` verified (`skillSha256: bd7c94ab8c77` matched trusted base skill, defeating PR head tamper) and agent ran as non-root `node` (`uid=1000`, `math.mjs` verified `ADD_OK`).
     - Real virtio-vsock ports 53 (input: 1 manifest + 1 bundle), 54 (model proxy: 3 accepted requests, 0 unauthorized/revoked/budget rejections), and 52 (collector: `outputStatus: "complete"`).
     - Checker passed (`checkExitCode: 0`, `verdict=merge-ready (2 passed · 0 failed · 2 total)`), host wrote `boundary.json` (`mode: "microvm"`, `writtenAfterTeardown: true`), `teardownStatus: "destroyed"`, and golden kernel/rootfs SHA-256 digests remained unchanged.
3. **Real macOS Apple Silicon `vfkit` 0.6.4 + strict Seatbelt 4-port live round (2026-11-29):**
   - Verified with Linux 6.12 arm64 VZ kernel, default Homebrew Cellar `vfkit` auto-discovery, and 4 virtio-vsock ports (52/53/54/55): guest isolation observed `interfaces: ["lo", "sit0"]`, `ignoredInactiveKernelTunnels: ["sit0"]`, `nonLoopbackInterfaces: []`, `noNic: true`; workload dropped privileges to `nobody` (`uid=65534`); model-proxy and production HTTPS read-only `dep-gateway` requests succeeded while `POST` returned HTTP 405; checker passed (`checkExitCode: 0`, `verdict=merge-ready`, `boundary.json mode="microvm"`).
4. **Static checks and unit test suites:**
   - `sh -n` and `shellcheck -s sh scripts/verify-pr-vm-guest-init.sh` (0 warnings).
   - `python3 -m py_compile` clean across all 3 guest Python scripts.
   - All `scripts/tests/verify-pr*.test.js` unit suites, Prettier, and ESLint pass.
