# Local `--execution microvm` Orchestration and Default Host Discovery for `/verify-pr`

[English](2026-11-28-verify-pr-vm-local-orchestration.md) | [简体中文](2026-11-28-verify-pr-vm-local-orchestration.zh-CN.md)

**Status: implemented and verified (Phase 3B on top of Phase 3A). Date: 2026-11-28.**

## 1. Context and Goal

Phase 2 and Phase 3A completed the microVM host substrate, guest PID-1 init/runner, standard `qwen` CLI guest workload, and offline golden ext4 rootfs builder. However, running a local `/verify-pr` round inside a microVM still requires manually stitching together `verify-pr-prepare.mjs`, `verify-pr-guard.mjs`, `verify-pr-vm-host.mjs`, `verify-pr-vm-runner.mjs`, and `verify-pr-check.mjs`, and `verify-pr-prepare.mjs` does not yet distinguish hardware-isolated `--execution microvm` from operator-attested `--execution vm`.

Phase 3B wires these existing host components into a single fail-closed local workflow:

1. Add `--execution microvm` to `scripts/verify-pr-prepare.mjs` (requiring `--context-out`, refusing waiver/approval options, omitting `executionApproval`, and clearing any stale `boundary.json`), while keeping the omitted `--execution` default on `container` until Stage 5 cutover.
2. Add default binary, VMM UID/GID, and golden asset discovery (`discoverLocalVmDefaults`) to `scripts/verify-pr-vm-host.mjs` without changing `probeHostCapabilities` or relaxing its non-symlink executable/asset policy.
3. Add the one-command local orchestrator `scripts/verify-pr-vm-local.mjs` (plus `--preflight` readiness check) chaining host capability probing, `prepare --execution microvm`, `guard --snapshot` (start), `selectBackend`, `runHardwareRound({ stageAssets: true, runChecker: true, verifyLivePid: true })`, and `guard --compare`.
4. Document the local microVM recipe in `.qwen/skills/verify-pr/SKILL.md` without altering existing pinned container or attested-VM instructions.

## 2. Scope and Constraints

- **In scope (Phase 3B):**
  - `scripts/verify-pr-prepare.mjs` (`--execution microvm`) and unit tests in `scripts/tests/verify-pr-prepare.test.js`.
  - `scripts/verify-pr-vm-host.mjs` (`discoverLocalVmDefaults`) and unit tests in `scripts/tests/verify-pr-vm-host.test.js`.
  - `scripts/verify-pr-vm-local.mjs` and unit tests in `scripts/tests/verify-pr-vm-local.test.js`.
  - Local microVM recipe addition in `.qwen/skills/verify-pr/SKILL.md`.
  - This bilingual design document (`docs/design/2026-11-28-verify-pr-vm-local-orchestration.{md,zh-CN.md}`).
- **Out of scope (deferred to Phases 3C–5):**
  - Flipping the default omitted `--execution` from `container` to `microvm` (Stage 5).
  - Host dependency gateway on vsock port 55 (Phase 3C).
  - CI workflow `.github/workflows/qwen-triage.yml` migration and Java/Chromium profiles (Phase 4).
- **Invariants:**
  - Never silently downgrade `hardware-isolated` to `container` or bare `host` when KVM/vfkit or golden assets are unavailable.
  - Never accept model API keys on CLI argv (`--api-key` is intentionally absent); read only from `REVIEW_OPENAI_API_KEY` or a mode-600 key file (`--api-key-file` / `REVIEW_OPENAI_KEY_FILE`, default `~/.config/qwen-verify/review-openai-key`).
  - Keep `firecracker`, `jailer`, `vfkit`, kernel, and rootfs non-symlink regular files as enforced by `verify-pr-vm-host.mjs`.

## 3. Design Decisions

### 3.1 `verify-pr-prepare.mjs --execution microvm`

- `EXECUTION_MODES` expands to `['container', 'bwrap', 'microvm', 'vm', 'host']`; omitted `--execution` stays `'container'`.
- `--execution microvm` rejects all waiver/approval flags (`--trust-pr-head`, `--approval`, `--state-root`, `--round`, `--reason`, `--attestation`) because `verify-pr-check.mjs` enforces that `mode: "microvm"` is certified by a host-held `execution-record.json` and contradicts a host `executionApproval` waiver.
- `--execution microvm` requires `--context-out <host-snapshot-path>` outside the PR clone, writes `trustClassification` into the host snapshot without `executionApproval`, removes any stale `boundary.json`, and prints the follow-up `verify-pr-vm-local.mjs --skip-prepare --context ... --context-sha256 ...` command.

### 3.2 `discoverLocalVmDefaults()` in `scripts/verify-pr-vm-host.mjs`

- Discovers local VM binaries in strict precedence order:
  - Explicit env override (`QWEN_VERIFY_FIRECRACKER_BIN`, `QWEN_VERIFY_JAILER_BIN`, `QWEN_VERIFY_VFKIT_BIN`) → `PATH` → standard regular-file install dirs (Linux: `/usr/local/bin`, `/opt/qwen-verify/bin`; macOS: `/opt/homebrew/bin`, `/usr/local/bin`). On macOS, both `discoverLocalVmDefaults()` and `probeHostCapabilities()` resolve auto-discovered standard Homebrew wrapper symlinks (`/opt/homebrew/bin/vfkit` or `/usr/local/bin/vfkit`) to their regular executable inside the matching `Cellar/vfkit/` directory with identical basename, while keeping explicit symlink overrides and all other symlinks refused fail-closed.
- Derives Linux non-root VMM UID/GID:
  - Explicit env `QWEN_VERIFY_VMM_UID` / `QWEN_VERIFY_VMM_GID` take precedence (positive integers).
  - Defaults `vmmUid = 65534`; for `vmmGid`, inspects `/dev/kvm` via `lstatSync` and uses its non-zero group ID when group read/write (`0o060`) is set (e.g. Debian/Ubuntu `kvm` group `104`), otherwise `65534`.
- Discovers golden assets across `QWEN_VERIFY_VM_ASSETS_DIR`, `~/.local/share/qwen-verify/vm`, and `/var/lib/qwen-verify/vm` (overridable via `QWEN_VERIFY_VM_KERNEL`, `QWEN_VERIFY_VM_ROOTFS`, `QWEN_VERIFY_VM_INITRAMFS`, `QWEN_VERIFY_VM_MANIFEST`):
  - Kernel names: `golden-vmlinuz`, `golden-vmlinuz-virt`, `golden-Image`.
  - Rootfs names: `golden-node22.ext4`, `golden-rootfs.ext4`.
  - Optional manifest JSON (`<rootfs-stem>.manifest.json` or `golden-manifest.json`): if readable and valid JSON with a 64-hex `imageSha256`, supplies `expectedRootfsSha256` automatically.

### 3.3 One-Command Local Orchestrator (`scripts/verify-pr-vm-local.mjs`)

- Supports two modes:
  - `--preflight`: runs `discoverLocalVmDefaults`, `probeHostCapabilities`, single-link regular-file checks on discovered golden assets, and `selectBackend({ executionClass: 'hardware-isolated', ... })`, printing structured readiness JSON and exiting `0` when ready or `1` when prerequisites are missing.
  - Round execution (`<pr> --repo <owner>/<repo> --pr-clone <dir> --model <id> --upstream-url <url>`):
    1. Resolves model credentials from env or key file (never CLI argv).
    2. Runs `preflightLocalMicrovm` and fails closed before touching PR code if no hardware backend or golden assets are ready.
    3. Runs `verify-pr-prepare.mjs <pr> --repo <slug> --execution microvm --context-out <runRoot>/context/pr.json` in `prClone` (or validates `--skip-prepare --context <path> --context-sha256 <hex>`), then validates `selectBackend` against `trustClassification.executionClass`.
    4. Takes the start `verify-pr-guard.mjs --snapshot` (unless `--skip-guard`), failing closed on fetch failure before starting the VM.
    5. Builds the Firecracker (Linux) or Seatbelt-confined `vfkit` (macOS arm64) launch plan using a short jail/socket directory (respecting `sun_path` bounds) and `maxFsizeBytes = Math.max(4 GiB, rootfsBytes + 1 GiB)`, then runs `runHardwareRound({ stageAssets: true, runChecker: true, verifyLivePid: true, roundInput: { includePrContext: true, previousReport } })`.
    6. Takes the end `verify-pr-guard.mjs --snapshot` and runs `--compare` (unless `--skip-guard`). If the PR moved or gained/edited comments (`guardStatus === 'dirty'`), returns `ok: false` so stale results are never published.

### 3.4 `.qwen/skills/verify-pr/SKILL.md`

- Appends a self-contained local microVM recipe subsection after the container recipe, leaving every existing pinned container and attested-VM instruction unchanged.

## 4. Constraints and Risks

- Local hosts require real regular-file (non-symlink) `firecracker` and `jailer` binaries on Linux (or entitled `vfkit` + enforcing Seatbelt on Apple Silicon) plus a single-link golden kernel and golden ext4 rootfs built from `verify-pr-vm-rootfs.Dockerfile` + `verify-pr-vm-image.mjs build-golden`.
- Firecracker jailer `chown` staging requires running the host launcher with permission to `chown` to `vmmUid:vmmGid` (e.g. root or CAP_CHOWN on dedicated Linux verify hosts).
- Without Phase 3C's dependency gateway, guest rounds remain offline and cannot download uncached npm/Maven dependencies.

## 5. Acceptance Criteria

1. `verify-pr-prepare.mjs --execution microvm` enforces `--context-out`, rejects waiver/approval flags, omits `executionApproval`, clears stale `boundary.json`, preserves `container` as default, and passes all `verify-pr-prepare.test.js` cases.
2. `discoverLocalVmDefaults()` resolves env overrides, `PATH`, standard binary dirs, `/dev/kvm` non-zero `kvm` GID, and golden kernel/rootfs/manifest assets while respecting the non-symlink policy.
3. `verify-pr-vm-local.mjs` passes `--preflight` and end-to-end orchestration tests covering `prepare` → `guard start` → `runHardwareRound` → `verify-pr-check` → `guard compare`, fail-closed refusal when hardware/assets are unavailable (never downgrading), `guard dirty` publish block, and `--skip-prepare` reuse.
4. `.qwen/skills/verify-pr/SKILL.md` documents the local microVM recipe while keeping all `verify-pr-model-proxy.test.js` and `qwen-triage-workflow.test.js` assertions green.
5. Full `scripts/tests/verify-pr*.test.js`, `qwen-triage-workflow.test.js`, Prettier, and ESLint pass.

## 6. Verification Evidence

Verified on Linux `aarch64` host (2026-11-28):

1. `scripts/tests/verify-pr-vm-local.test.js`: covers CLI flag validation (refusing `--api-key` on argv), mode-600 key-file enforcement, `--preflight` fail-closed readiness JSON and exit codes, full `prepare --execution microvm` → `guard start` → `runHardwareRound` (with real `guest-runner.py` + `guest-workload.py` + `verify-pr-check.mjs`) → `guard compare` orchestration, `guard dirty` publish blocking, `--skip-prepare` SHA-256 and `executionApproval` checks, pre-creation rejection of in-clone `--out-dir` / `--jail-base-dir`, model-key stripping from `prepare`/`guard` child envs, and manifest `imageSha256` tamper rejection.
2. `scripts/tests/verify-pr-vm-host.test.js`: covers `discoverLocalVmDefaults()` precedence, non-symlink fallback from `PATH` to standard dirs, golden asset + manifest `imageSha256` loading, bad manifest fail-closed errors, and VMM UID/GID validation.
3. `scripts/tests/verify-pr-prepare.test.js`: covers `--execution microvm` CLI validation and host snapshot generation (carrying `trustClassification`, omitting `executionApproval` and `boundary.json`, printing `verify-pr-vm-local.mjs --skip-prepare` guidance).
4. `scripts/tests/verify-pr-model-proxy.test.js` (all 51 tests including the full tree-sitter-bash `SKILL.md` closed-grammar audit) and `scripts/tests/qwen-triage-workflow.test.js` remain green alongside all `scripts/tests/verify-pr*.test.js` suites, Prettier, and ESLint.
