# `/verify-pr` MicroVM Golden Rootfs Profiles (`java`, `browser`, `full`) and Auto-Selection

[English](2026-11-29-verify-pr-vm-profiles.md) | [简体中文](2026-11-29-verify-pr-vm-profiles.zh-CN.md)

**Status: implemented and verified (Phase 4A on top of PR #18649). Date: 2026-11-29.**

## 1. Context and Goal

PR #18649 completed Phase 3A–3C with a `standard` Node 22 golden rootfs (`golden-node22.ext4`), guest `qwen` CLI workload, local `--execution microvm` orchestrator, and 4-port read-only dependency gateway (including `npm`, `npmmirror`, `maven`, and `browser` routes). However, PRs touching Java (`packages/managed-agent-server/`, `packages/sdk-java/`) or browser/Web-Shell suites (`packages/web-shell/`, `packages/browser-use/`) still cannot run their full test batteries inside a `standard` microVM because it carries neither JDK 21 + Maven 3.9.11 nor Chromium, and the guest workload did not yet materialize `$HOME/.m2/settings.xml` for the port-55 Maven mirror.

Phase 4A closes that gap without breaking the existing `standard` baseline:

1. **Multi-target golden rootfs Dockerfile (`scripts/verify-pr-vm-rootfs.Dockerfile`):** Adds `java` (Temurin JDK 21 + SHA-512-verified Apache Maven 3.9.11), `browser` (Debian Bookworm Chromium + fonts + optional Playwright browser cache), and `full` (`java` + `browser`) targets while keeping `standard` as the final default stage so unadorned `docker build` invocations remain 100% backward compatible.
2. **Profile-aware image builder and host discovery (`scripts/verify-pr-vm-image.mjs`, `scripts/verify-pr-vm-host.mjs`):** Validates required executables per profile (`java`/`javac`/`mvn` and `chromium|chromium-browser|google-chrome`), expands D8 sanitization to scrub `.m2`, `.java`, and Chromium config directories, sizes ext4 images appropriately per profile, discovers profile-specific golden ext4 images (`golden-java21.ext4`, `golden-browser.ext4`, `golden-full.ext4`), and checks manifest profile satisfaction fail-closed.
3. **Guest Maven/JDK/Playwright ergonomics (`scripts/verify-pr-vm-guest-workload.py`):** Exports `JAVA_HOME`, `MAVEN_HOME`, and `PLAYWRIGHT_BROWSERS_PATH` when present in the rootfs, and generates a clean `$HOME/.m2/settings.xml` (`<mirrorOf>*</mirrorOf>`) pointing at the loopback port-55 `maven` route when the dependency gateway enables `maven` (with all per-round tokens already redacted from collected logs and artifacts).
4. **Local orchestrator profile routing (`scripts/verify-pr-vm-local.mjs`, `.qwen/skills/verify-pr/SKILL.md`):** Adds `--profile auto|standard|java|browser|full`, `--dep-maven-mirror <url>`, deterministic PR merge-base diff path classification (`selectProfileForChangedFiles`), profile-appropriate default guest RAM (4096 MiB for `java`/`browser`/`full`, 2048 MiB for `standard`), host-side profile-scaled dependency gateway budgets, and fail-closed refusal when the required golden image or manifest is absent or mismatched.

## 2. Scope and Constraints

- **In scope (Phase 4A):**
  - Multi-stage targets (`base`, `java`, `browser`, `full`, default final stage `standard` under BuildKit) in `scripts/verify-pr-vm-rootfs.Dockerfile`.
  - `java`, `browser`, and `full` profiles + D8 `.m2`/`.java`/Chromium scrubbing + per-profile default ext4 sizes in `scripts/verify-pr-vm-image.mjs`.
  - Profile-aware asset discovery, `profileSatisfies()` check, and manifest profile parsing in `scripts/verify-pr-vm-host.mjs`.
  - Guest `$HOME/.m2/settings.xml` generation (when port-55 `maven` route is enabled) and `JAVA_HOME`/`MAVEN_HOME`/`PLAYWRIGHT_BROWSERS_PATH` detection in `scripts/verify-pr-vm-guest-workload.py`.
  - `--profile` (`auto|standard|java|browser|full`), `--dep-maven-mirror`, `selectProfileForChangedFiles()`, per-profile RAM defaults, and host-side per-profile dependency gateway budgets in `scripts/verify-pr-vm-local.mjs`.
  - Concise documentation update in `.qwen/skills/verify-pr/SKILL.md` and collocated unit tests across all modified scripts.
- **Out of scope (deferred to Phases 4B–5):**
  - Migrating `.github/workflows/qwen-triage.yml` CI `verify` job onto microVMs (Phase 4B).
  - Running MySQL/Hosted integration layers inside the microVM rootfs (remains CI-authoritative per `packages/managed-agent-server/AGENTS.md` and `2026-11-14-verify-pr-java-container-recipe.md`).
  - Switching default omitted `--execution` in `verify-pr-prepare.mjs` from `container` to `microvm` (Phase 5).
- **Backward compatibility:** Omitting `--target` in Docker builds still builds `standard` under BuildKit (`DOCKER_BUILDKIT=1`; pass `--target standard` explicitly on the classic Docker builder). Omitting `--profile` in `verify-pr-vm-image.mjs`, `discoverLocalVmDefaults()`, `preflightLocalMicrovm()`, and `runLocalMicrovmRound()` defaults to `standard` with identical filenames (`golden-node22.ext4`), image size (`3072` MiB), and guest RAM (`2048` MiB). `minimal` remains supported by `build-golden` and `verify-pr-vm-host.mjs` for custom non-`qwen` test images, while `verify-pr-vm-local.mjs` refuses `minimal` because standard `qwen` rounds require the `qwen` CLI.

## 3. Design Decisions

### 3.1 Multi-Target Dockerfile Keeping `standard` as Default Final Stage

- Placing `FROM base AS standard` as the last stage guarantees that existing `docker build -f scripts/verify-pr-vm-rootfs.Dockerfile` commands without `--target` build only `base -> standard` under BuildKit (`DOCKER_BUILDKIT=1`) without pulling Java or Chromium assets; on the classic builder, pass `--target standard`.
- **`java` target:** Installs a pinned Temurin JDK 21 GA release (`jdk-21.0.13.1+2`) into `/opt/java/openjdk` (mapping `amd64 -> x64` and `arm64 -> aarch64`) with mandatory per-architecture SHA-256 verification (`JDK_SHA256_X64` / `JDK_SHA256_AARCH64`, and requiring `JDK_SHA256` whenever `JDK_DOWNLOAD_URL` is overridden) and Apache Maven 3.9.11 into `/opt/maven` (matching `.github/workflows/sdk-java.yml` `MAVEN_VERSION` and mandatory pinned `MAVEN_SHA512`, overridable via `ARG MAVEN_DOWNLOAD_URL`), symlinks `java`, `javac`, `jar`, and `mvn` into `/usr/local/bin/`, and scrubs `/root/.m2`, `/home/node/.m2`, `/root/.java`, and `/home/node/.java`.
- **`browser` target:** Installs Debian Bookworm `chromium` plus core web fonts (`fonts-liberation`, `fonts-noto-color-emoji`, `fonts-dejavu-core`) via `--no-install-recommends`, scrubs `dbus`-generated `/etc/machine-id` and `/var/lib/dbus/machine-id`. Supports optional `ARG PLAYWRIGHT_VERSION` (empty by default) to pre-bake Playwright's exact Chromium revision into world-readable `/opt/ms-playwright`.
- **`full` target:** Builds `FROM java AS full` and layers the same Chromium + font packages so cross-stack PRs (e.g., Managed Agent Java + Web Shell UI) run inside one isolated microVM.

### 3.2 Profile Verification, Asset Discovery, and Fail-Closed Matching

- `verify-pr-vm-image.mjs` defines five profiles:
  - `standard` (default 3072 MiB): `node`, `git`, `python3`, `qwen`, `ip`, `poweroff|busybox`
  - `minimal` (default 3072 MiB, `build-golden` custom-workload profile): `python3`, `poweroff|busybox`
  - `java` (default 4096 MiB): `standard` + `java`, `javac`, `mvn`
  - `browser` (default 4096 MiB): `standard` + `chromium|chromium-browser|google-chrome`
  - `full` (default 5120 MiB): `java` + `chromium|chromium-browser|google-chrome`
- `verify-pr-vm-host.mjs` maps each profile to default golden image filenames (`standard -> golden-node22.ext4, golden-rootfs.ext4`; `java -> golden-java21.ext4, golden-java.ext4, golden-full.ext4`; `browser -> golden-browser.ext4, golden-chromium.ext4, golden-full.ext4`; `full -> golden-full.ext4`) and per-profile env overrides (`QWEN_VERIFY_VM_ROOTFS_<PROFILE>`, checked for every profile including `STANDARD`, with precedence `--rootfs` -> `QWEN_VERIFY_VM_ROOTFS_<PROFILE>` -> generic `QWEN_VERIFY_VM_ROOTFS` -> profile filename discovery). All profile lookups use `Object.hasOwn` so prototype property names (`toString`, `constructor`) cannot bypass guards.
- `profileSatisfies(actualProfile, requiredProfile)` encodes the strict superset relation (`full` satisfies `java`, `browser`, `standard`, `minimal`; `java` and `browser` satisfy `standard` and `minimal`). For `java`, `browser`, and `full`, `preflightLocalMicrovm()` requires a sibling golden manifest declaring a satisfying `profile` and fails closed (`ready: false`, emitting `manifest-required:<profile>`, `manifest-profile-missing:<profile>`, or `manifest-profile-mismatch:<actual>!=<required>`) instead of silently booting an under-equipped image.

### 3.3 Deterministic PR Diff Auto-Selection (`--profile auto`)

- `selectProfileForChangedFiles(paths)` ignores pure Markdown files (`*.md`) and classifies case-insensitively:
  - Java scope: `/^packages\/(managed-agent-server|sdk-java)\//i`
  - Browser scope: `/^packages\/(web-shell|browser-use)\//i`
- Matches both -> `full`; Java only -> `java`; Browser only -> `browser`; neither -> `standard`.
- With `--profile auto`, `runLocalMicrovmRound()` first checks profile-independent hardware backend readiness (`probeCapabilities` + `selectBackend`) so hosts without KVM/vfkit fail fast before creating run directories or calling `prepare`. It then runs host-only `prepare` (or validates `--context`, rejecting non-object/null/array snapshots and non-40-hex OIDs before any git call), enforces `promisorLazyFetchHardeningError(realClone)` on Git < 2.45 and refuses active `.git/info/grafts` / `GIT_GRAFT_FILE` records before object reads, computes the PR merge base locally via hardened `git -c core.pager=cat -c diff.relative=false ...GIT_HARDENING merge-base <baseRefOid> <headRefOid>` and inspects `git ... diff --no-ext-diff --no-textconv --ignore-submodules=none --name-only -z --no-renames <mergeBase> <headRefOid> --` with `GIT_SAFE_ENV_OVERRIDES` (`GIT_NO_LAZY_FETCH=1`, `GIT_NO_REPLACE_OBJECTS=1`) so post-fork commits on the base branch never skew profile selection, gitlink-only submodule edits are never hidden, and promisor lazy-fetch / `refs/replace/*` / grafts cannot fire or forge history on the host. Finally it runs `preflightLocalMicrovm({ profile: resolvedProfile })` + rootfs SHA-256 verification before launching any VM. Passing `--profile auto` with `--preflight` is refused because preflight has no PR diff.

### 3.4 Guest Maven Mirror, Provenance, & Toolchain Wiring

- In `scripts/verify-pr-vm-guest-workload.py`, `configure_runtime_toolchain_env()` detects `/opt/java/openjdk/bin/java` and `/opt/maven/bin/mvn`, exports `JAVA_HOME`/`MAVEN_HOME`, prepends both `bin` directories to `agent_env["PATH"]` (preserving existing `guest-init` entries so `/opt`-only layouts execute cleanly), and when `QWEN_VERIFY_DEP_GATEWAY_URL` is a loopback URL and `maven` is in `QWEN_VERIFY_DEP_GATEWAY_ROUTES`, writes `$agent_home/.m2/settings.xml` (before dropping ownership to `node:node`) with `<mirrorOf>*</mirrorOf>` pointing at `${base_dep}/maven` (XML-escaped). Because Linux JVMs resolve `user.home` from `/etc/passwd` (`/home/node`) rather than `$HOME`, the workload sets `MAVEN_OPTS=-Duser.home=<agent_home>` whenever `/opt/maven`, a system-PATH `mvn` (`shutil.which`), or the `maven` gateway route is present, so Maven loads `$agent_home/.m2/settings.xml` and writes to writable `$agent_home/.m2/repository` as non-root `node`. When `/opt/ms-playwright` is pre-baked, `prepare_playwright_cache()` creates a writable per-round `$agent_home/.cache/ms-playwright` directory symlinking each read-only pre-baked revision (skipping `__dirlock` and `.links` so the round cache owns fresh writable lock and package-link directories) and points `PLAYWRIGHT_BROWSERS_PATH` there so non-root Playwright can reuse pre-baked revisions and install additional revisions without `EACCES` on `/opt/ms-playwright`. Because D8 sanitization scrubs `/opt/maven/conf/settings.xml`, `/usr/share/maven/conf/settings.xml`, `.m2`, `.mavenrc`, `.java`, `.keystore`, `.pki/nssdb`, and Chromium/Chrome config & cache directories (failing closed if any D8 scrub path is obscured behind a symlinked ancestor directory, is itself a symlink, or carries a hardlink alias in either tar validation or post-extraction inspection), no stale credentials or `_remote.repositories` entries can survive into golden images. Maven 3.9's `external:http:*` blocker permits `127.0.0.1`, and the host port-55 gateway enforces HTTPS/443, public-IP DNS pinning, and allowlist rules (including `playwright.download.prss.microsoft.com` for Playwright 1.61.1 CDN redirects) outside the VM. All per-round tokens in Maven output remain covered by `redact_round_tokens()`.
- `verify-pr-vm-local.mjs` adds `--dep-maven-mirror <https-url>` (symmetric to `--dep-npm-mirror`, refusing non-HTTPS URLs and embedded credentials without echoing raw URLs in error messages) to override the Maven mirror (e.g., `https://maven.aliyun.com/repository/public`), scales host-side dependency gateway defaults for heavy profiles (`java`: 4000 requests / 1.5 GiB; `browser`: 1500 requests / 1 GiB / 256 MiB per-response cap; `full`: 4000 requests / 1.5 GiB / 256 MiB per-response cap; all overridable by `depGatewayOptions`), and surfaces `depGatewayBudgetExceeded` whenever `rejectedBudget > 0`.
- Default guest RAM scales to `4096` MiB for `java`/`browser`/`full` (while explicit `--mem-mib` always takes precedence and `standard` remains `2048` MiB).

## 4. Constraints and Risks

- **Image size & jailer `fsize`:** `java`, `browser`, and `full` ext4 images are 4–5 GiB; `runLocalMicrovmRound()` already computes `maxFsizeBytes = Math.max(4 GiB, rootfsBytes + 1 GiB)` so jailer `fsize` automatically accommodates larger profiles.
- **Playwright revision mismatch:** Debian's system `chromium` works out of the box for `packages/browser-use` fallback and headless smoke probes, whereas `@playwright/test` expects its pinned Chromium revision unless `PLAYWRIGHT_VERSION` is pre-baked at image build time or fetched via the port-55 `browser` route (`PLAYWRIGHT_DOWNLOAD_HOST`). Both paths are supported cleanly.
- **No MySQL inside microVM:** SQL/MySQL integration suites for `managed-agent-server` remain CI-authoritative and must be reported under _Not covered_ when not executed.

## 5. Acceptance Criteria

1. `scripts/verify-pr-vm-rootfs.Dockerfile` builds `standard` by default without `--target` under BuildKit, and supports `--target java`, `--target browser`, and `--target full` with pinned Temurin JDK 21 SHA-256, pinned Maven 3.9.11 SHA-512, and D8 scrubbing.
2. `verifyGoldenRootfsTools()` and `buildGoldenExt4Image()` support `java`, `browser`, and `full` profiles, fail closed when `java`/`javac`/`mvn` or `chromium` is absent, scrub `.m2`/`.java`/Chromium paths, and apply per-profile default ext4 sizes.
3. `discoverLocalVmDefaults()`, `profileSatisfies()`, and `preflightLocalMicrovm()` discover profile-specific golden images (`golden-java21.ext4`, `golden-browser.ext4`, `golden-full.ext4`) and fail closed on missing or mismatched manifests for `java`/`browser`/`full`.
4. `verify-pr-vm-guest-workload.py` exports `JAVA_HOME`/`MAVEN_HOME`/`PLAYWRIGHT_BROWSERS_PATH` when present and writes XML-safe `$HOME/.m2/settings.xml` routing Maven through port 55 with zero token leakage in collected artifacts.
5. `verify-pr-vm-local.mjs` supports `--profile auto|standard|java|browser|full`, `--dep-maven-mirror`, hardened merge-base `selectProfileForChangedFiles()`, per-profile RAM defaults, and profile-scaled host dependency gateway budgets, passing all unit tests, Prettier, ESLint, `py_compile`, and `SKILL.md` closed-grammar checks.
6. Live host verification on Linux `aarch64` KVM builds real `java` and `browser` golden ext4 images and runs real Firecracker + Jailer microVM rounds executing real JDK 21 + Maven 3.9.11 (through port-55 Maven mirror) and real headless Chromium inside NIC-less guests with `ok: true`, `checkExitCode: 0`, and zero leaked round tokens.

## 6. Verification Evidence

Verified on Linux `aarch64` KVM host (2026-11-29):

1. **Multi-target OCI builds + offline `build-golden` ext4 derivation:**
   - Default `docker build -f scripts/verify-pr-vm-rootfs.Dockerfile` (no `--target`) built `standard` only (`node v22.23.3`, `qwen 0.28.7`, neither `java` nor `chromium`) in 2.5s.
   - `--target java` built Temurin JDK 21 + SHA-512-verified Apache Maven 3.9.11 in 27.2s; `build-golden --profile java` validated all 36,388 tar entries + post-extraction tree audit, verified `java`/`javac`/`mvn`, and emitted a 4.0 GiB `golden-java21.ext4` + manifest.
   - `--target browser` built Debian Bookworm Chromium (`156.0.8078.114`) + fonts in 46.3s. Live `build-golden --profile browser` caught and fixed a real compatibility bug (`normalizeTarMemberPath` previously rejected Debian's legitimate systemd escaped filename `usr/lib/systemd/system/system-systemd\x2dcryptsetup.slice`; relaxed to allow non-traversal backslashes while still blocking `\0`/`\r`/`\n` and `..` across `/` or `\`). Re-run validated all 44,689 entries, D8-scrubbed `dbus`-created `/etc/machine-id` and `/var/lib/dbus/machine-id`, verified `/usr/bin/chromium`, and emitted 4.0 GiB `golden-browser.ext4`.
2. **Real Firecracker v1.18.0 + Jailer + `/dev/kvm` end-to-end rounds:**
   - **Round A (`--profile auto` -> `java` + 4-port Maven gateway, 35.9s):** Caught and fixed a real JVM-only bug (`System.getProperty("user.home")` reads `/etc/passwd` `/home/node` rather than `$HOME`, causing `mvn validate` to fail with `LocalRepositoryNotAccessibleException`); fixed via `MAVEN_OPTS=-Duser.home=<agent_home>`. Re-run succeeded end-to-end (`ok: true`, `verdict: "merge-ready"`, `checkExitCode: 0`, `teardownStatus: "destroyed"`): non-root `node` (UID 1000) compiled & ran Java 21 `record` (`JAVA21_OK:hello:ver=21`), real Apache Maven 3.9.11 natively read `<agent_home>/.m2/settings.xml`, resolved `com.example:tiny-parent:1.0.0` (`.pom` + `.pom.sha1`, `depAccepted: 2`) over virtio-vsock port 55, completed `BUILD SUCCESS`, and redacted the gateway URL token (`<redacted-round-token>`, `leakedTokens: []`).
   - **Round B (`--profile auto` -> `browser` + real headless Chromium, 31.5s):** Succeeded end-to-end (`ok: true`, `verdict: "merge-ready"`, `checkExitCode: 0`, `teardownStatus: "destroyed"`): non-root `node` (UID 1000) ran `Chromium 156.0.8078.114` headless against `/dev/shm` tmpfs inside the NIC-less guest, executed page JavaScript (`data-js="ran"`), captured a real 5,292-byte PNG screenshot (`evidence/01-chromium-shot.png`), and passed `sanitize_png_evidence` + port-52 collector + `verify-pr-check.mjs`.
3. **Static checks and unit tests:**
   - Prettier, ESLint, `python3 -m py_compile`, non-root (UID 1000, `--network none`) container 6-suite run, and full 18-suite script regression (including `SKILL.md` tree-sitter-bash audit) all passed.
