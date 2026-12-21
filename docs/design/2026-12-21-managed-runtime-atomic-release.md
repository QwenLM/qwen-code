# Atomic Release of Managed Server Runtime (`release.yml` P1)

> 中文版本：[2026-12-21-managed-runtime-atomic-release.zh-CN.md](./2026-12-21-managed-runtime-atomic-release.zh-CN.md)

Status: Implemented (P1), 2026-12-21.

## Background and Problem

Previously, `release.yml` published `@qwen-code/qwen-code` to npm and created the public GitHub Release `v<ver>` without building or attaching the Managed Server Runtime JAR (`qwen-managed-agent-server-<ver>.jar` and `.sha256`). Instead, `.github/workflows/release-managed-runtime.yml` ran asynchronously on `on: release: types: [published]`:

1. **Availability gap on every release**: Because `release-managed-runtime.yml` started only after the CLI was already public, users installing a new release encountered at least a ~1.5-hour window where `qwen serve --managed` received HTTP 403/404 from both Aliyun OSS and GitHub Releases.
2. **Repeated release-time runtime loss**: `release-managed-runtime.yml` re-executed the entire `verification` module (~8,370 tests) serially with `-DforkCount=1 -DreuseForks=false` inside the packaging job, taking 87–90+ minutes. Consecutive releases (`v0.30.5`, `v0.30.6`, `v0.30.8`, `v0.30.9`, `v0.30.9-nightly`) hit timeouts or test/snapshot failures, leaving `v0.30.8` and `v0.30.9` with no published Managed runtime artifacts at all.
3. **Cutting releases from a red `main`**: Nothing in `release.yml`'s `prepare` job checked whether `Managed Agent gate` (`.github/workflows/managed-agent-gate.yml`) had passed on `main` before cutting a release (e.g., `v0.30.8` was cut minutes after a broken surface snapshot merged).

Empirical local measurement (JDK 21.0.11, Maven 3.9.11) shows that building `packages/sdk-java/qwencode`, compiling and packaging all 14 production modules of `packages/managed-agent-server` with `-Pcentral-release` (Checkstyle, Javadoc doclint, sources, SpotBugs, `server` cloud exec JAR, `server-local` slim exec JAR), and running the fast packaging/surface gates (`ManagedSurfaceCaptureTest` + `ManagedAgentPackagingIT` + `JarLauncher` manifest check) completes in **~5.6 minutes (339s)** — a ~16x speedup that fits cleanly off the critical path of `release.yml`.

## Goals and Non-Goals

**Goals**

1. **Atomic availability**: Never publish `@qwen-code/qwen-code` to npm or expose a public GitHub Release `v<ver>` unless `qwen-managed-agent-server-<ver>.jar` and `.sha256` have been built, verified, uploaded to Aliyun OSS (`releases/qwen-code/v<ver>/`) with public HTTPS verification, and staged into the Draft GitHub Release with byte-for-byte integrity verification.
2. **Pre-cut `Managed Agent gate` guard**: Block non-dry-run official releases cut from a failing, in-progress, or missing `main` `Managed Agent gate` run, without deadlocking dry-runs, forks, non-`main` hotfix refs, `[skip ci]` commits on `main`, or emergency `force_skip_tests=true` overrides.
3. **Fast/slow verification separation**: Keep release-time Managed runtime verification fast (~6 minutes, parallel with CLI quality/integration jobs) while preserving full regression coverage on PR/main/daily `sdk-java.yml` runs and emergency manual backfills.
4. **Strict credential & trust-boundary preservation**: Keep untrusted Maven build execution completely isolated from OIDC tokens, `CI_BOT_PAT`, npm trusted publishing, and Aliyun STS credentials, and execute all release helper logic strictly from the workflow-pinned `.release-workflow` checkout (`github.workflow_sha`).
5. **Preserve emergency backfill path**: Leave `.github/workflows/release-managed-runtime.yml` intact as the emergency backfill / manual verification workflow (owned by P0 during parallel rollout).

**Non-Goals**

- Modifying `.github/workflows/release-managed-runtime.yml`, `.github/workflows/ci.yml`, `ManagedAgentAcpIntegrationTest.java`, or CLI runtime download code (`packages/cli/src/serve/managed-local-*.ts`) in this change — those are owned by sibling P0/P2 tracks.
- Moving the 87-minute serial `verification` regression suite into `release.yml`.
- Publishing Maven Central artifacts from `release.yml`.

## Architecture

### 1. Pipeline Topology

```text
prepare (checks Managed Agent gate on main for official non-dry-run releases)
  ├── quality_* -> quality
  ├── integration_none / integration_docker
  ├── audio_capture_prebuilds / macos_native_helpers
  ├── build_release (ECS, optional) ──► publish_renderer (ECS, optional)
  └── build_managed_runtime (ubuntu-latest, contents: read, timeout 45m)
        │  Builds same-source qwencode-sdk + server-local slim JAR
        │  Runs -Pcentral-release Javadoc/Checkstyle/SpotBugs +
        │  ManagedSurfaceCaptureTest + ManagedAgentPackagingIT + JarLauncher check
        │  Uploads immutable artifact `managed-runtime` (retention 3d)
        ▼
publish (ubuntu-latest, environment: production-release, concurrency per channel)
  1. Restore/prepare release branch + push-release-branch (version & resume guard)
  2. Build bundle / standalone archives + verify-archives (BEFORE external writes)
  3. Download `managed-runtime` by exact `artifact_id` + verify local SHA-256 & JarLauncher
  4. Export renderer OSS publish (hosted fallback)
  5. OIDC -> publish-managed-runtime-oss (preflight --check-oss, upload missing, verify public HTTPS)
     [immediately scrubs all 9 Aliyun STS env vars from GITHUB_ENV & process env]
  6. Auto-label internal CI PRs + stage-github-release-draft (--draft with ALL assets:
     cli.js, standalone/*, SHA256SUMS, managed runtime .jar & .sha256; verifies uploaded
     draft asset state, size, and byte-for-byte SHA-256 via GitHub Asset API)
  7. Verify export renderer before npm (--verify-only)
  8. Publish npm packages (npm publish --provenance + pnpm -r publish)
  9. Re-pin .release-workflow + Create GitHub Release and Tag (CI_BOT_PAT PATCH draft=false)
 10. verify-managed-runtime-channels (public HTTPS byte check on BOTH OSS & GitHub Releases)
 11. Trigger ECS runner qwen update (latest only)
```

### 2. Fast vs. Slow Verification Separation

| Layer                           | Where It Runs                                                                                                                  | Scope & Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Typical Duration                              |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| **Pre-cut gate**                | `release.yml` (`prepare`)                                                                                                      | Verifies `managed-agent-gate.yml` succeeded on `main` for the release commit (or latest `main` push run when `HEAD` is a `[skip ci]` commit)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | < 5s                                          |
| **Fast release packaging gate** | `release.yml` (`build_managed_runtime`)                                                                                        | Same-source `qwencode-sdk` `clean install` (unit tests + checkstyle + javadoc); `managed-agent-server` `-pl '!verification' -Pcentral-release -DskipTests -Dgpg.skip=true clean install` (all 14 production modules: compile, Checkstyle, Javadoc doclint, sources, SpotBugs, cloud `server` exec JAR, slim `server-local` exec JAR); `verification` `ManagedSurfaceCaptureTest` (API surface snapshot parity) + `surefire:test@artifact-packaging` (`ManagedAgentPackagingIT`: JAR contents, 35 MiB slim savings, `-Djarmode=tools extract`, real `managed-local` boot & `/actuator/health/liveness`); `META-INF/MANIFEST.MF` exact `JarLauncher` check | ~5.6 min local (~6–10 min on `ubuntu-latest`) |
| **Slow full regression suite**  | `managed-agent-gate.yml` / `sdk-java.yml` (PR, `main`, approved `full` tier) & `release-managed-runtime.yml` (manual backfill) | Full `verification` module (~8,370 tests), MySQL/MariaDB persistence, RocketMQ EventTransport, Hosted failover & fault gates                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | 20–90+ min (off release critical path)        |

### 3. `prepare` Gate Semantics (`check-managed-agent-gate`)

To prevent cutting a release from a broken `main` without ever causing an operational deadlock:

| Scenario                                                                                                                                                                               | Behavior                                                                                                                                                                       |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `is_dry_run == 'true'`                                                                                                                                                                 | Skip pre-check (dry-runs still run `build_managed_runtime`).                                                                                                                   |
| `github.repository != 'QwenLM/qwen-code'` (fork)                                                                                                                                       | Skip pre-check (forks lack official `main` gate history).                                                                                                                      |
| `force_skip_tests == 'true'`                                                                                                                                                           | Log `::warning::` and bypass `prepare` pre-check; `build_managed_runtime` **still runs** and blocks `publish` on failure.                                                      |
| `RELEASE_SHA` has `managed-agent-gate.yml` run(s)                                                                                                                                      | Inspect latest run (preferring `push` on `main`). Pass iff `status == 'completed' && conclusion == 'success'`; otherwise **fail closed** with run URL, status, and conclusion. |
| No run for `RELEASE_SHA`, non-`main` ref (e.g. hotfix branch/tag)                                                                                                                      | Log `::notice::` and continue; `build_managed_runtime` still verifies packaging and surface parity on `RELEASE_SHA`.                                                           |
| No run for `RELEASE_SHA`, `main` ref, commit message carries `[skip ci]` / `[ci skip]` / `[no ci]` / `[skip actions]` / `[actions skip]` (e.g. merged `chore(release): ... [skip ci]`) | Query latest `push` run of `managed-agent-gate.yml` on `branch=main`; pass iff `completed` + `success`, otherwise **fail closed**.                                             |
| No run for `RELEASE_SHA`, `main` ref, not a skip-CI commit                                                                                                                             | **Fail closed** (CI has not run or failed to trigger).                                                                                                                         |
| GitHub API error after 3 bounded retries                                                                                                                                               | **Fail closed** (never treat API failure as green).                                                                                                                            |

### 4. Security Boundaries (OIDC, Secrets, and Workflow Pinning)

1. **`build_managed_runtime` least privilege**:
   - Runs on ephemeral `ubuntu-latest` with `permissions: { contents: 'read' }`.
   - Declares no `environment`, no `id-token`, no `secrets.*`, no `OPENAI_*`, no Aliyun/npm/GPG/Central credentials.
   - Checks out `needs.prepare.outputs.release_sha` with `persist-credentials: false`, and loads helper scripts exclusively from `.release-workflow` pinned to `github.workflow_sha`.
   - Hands off artifacts via immutable `artifact_id` + `asset_sha256` job outputs; `publish` downloads by exact `artifact_id` and re-verifies SHA-256 and `JarLauncher` before any upload.
2. **Aliyun OIDC STS isolation**:
   - OIDC assumption (`aliyun/configure-aliyun-credentials-action`) runs only inside `publish` (`environment: production-release`, `github.repository == 'QwenLM/qwen-code'`, `is_dry_run == 'false'`) after `push-release-branch` succeeds.
   - `publish-managed-runtime-oss` downloads SHA-256-pinned `ossutil 1.7.19` into a private `mktemp -d` directory, writes `.ossutilconfig` under `umask 077`, **immediately scrubs all 9 `ALIBABA_CLOUD_*` / `ALICLOUD_*` / `ALIBABACLOUD_*` aliases from `GITHUB_ENV` and the process environment** before invoking Node/upload, and deletes the temp directory in an `EXIT` trap. `Publish npm packages` never inherits Aliyun credentials.
   - Upload prefix is strictly `releases/qwen-code/${RELEASE_TAG}` (inside the documented `production-release` RAM policy prefix `releases/qwen-code/`).
3. **`CI_BOT_PAT` minimization**:
   - `Stage Draft GitHub Release` runs with run-scoped `github.token` (`contents: write`) because drafts never trigger downstream `release: published` workflows.
   - `CI_BOT_PAT` remains scoped strictly to `Conditionally push release branch`, `Create GitHub Release and Tag` (the atomic `PATCH draft=false` that must emit `release: published` for `finalize-release.yml` and `sync-release-to-oss.yml`), and `Trigger ECS runner qwen update`.
4. **Trusted runner re-pinning**:
   - `.release-workflow` is reset and re-checked out from `github.workflow_sha` after every step whose command or helper body invokes `npm` (`Build Bundle and Prepare Package`, `Build Standalone Archives`, `Verify Standalone Archives`, `Publish npm packages`), preventing selected-ref code from tampering with trusted release scripts.

### 5. Draft-then-Publish Failure Semantics, Resumability, and Rollback / Backfill

| Failure Point                                                                     | External Side Effects                                                                                                                                                                                                                 | Recovery / Rollback                                                                                                                                                                                        |
| --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `prepare` (`check-managed-agent-gate`) or `build_managed_runtime`                 | Zero external writes (no branch, no OSS, no GitHub Release, no npm).                                                                                                                                                                  | Fix `main` or runtime build and re-run.                                                                                                                                                                    |
| `verify-archives` or `verify-managed-runtime-artifact`                            | Only `release/v<ver>` branch pushed (no OSS, no GitHub Release, no npm).                                                                                                                                                              | Fix and re-run (resumable because no npm or published release exists).                                                                                                                                     |
| `publish-managed-runtime-oss` (preflight mismatch or upload/HTTPS check failure)  | Zero npm packages published; zero GitHub Release created. Identical bytes on OSS are idempotently skipped; differing bytes fail closed (`refusing overwrite`).                                                                        | On transient OSS error, re-run failed jobs (idempotent preflight skips already-uploaded identical files). On byte mismatch, investigate before touching immutable release coordinates.                     |
| `stage-github-release-draft` (asset upload or draft SHA-256 verification failure) | OSS has verified bytes; GitHub Release is still an invisible Draft (or absent); **zero npm packages published**; no git tag created; `release: published` has not fired.                                                              | Re-run failed jobs: `push-release-branch` permits resume while `isDraft != false`, and `stage-github-release-draft` deletes stale `draft == true` releases for `RELEASE_TAG` before staging a clean draft. |
| `Publish npm packages` (transient npm 5xx)                                        | OSS already serves verified Managed runtime (the CLI's primary mirror); GitHub Release is still a **Draft** (`isDraft: true`, so `push-release-branch` still permits resume!).                                                        | Re-run failed jobs: skips already-published npm packages and identical OSS files, re-stages Draft, finishes npm, publishes Draft, verifies both channels.                                                  |
| `Create GitHub Release and Tag` or `verify-managed-runtime-channels`              | Single atomic `PATCH draft=false` exposes all pre-verified assets at once (0-second missing-asset window). If public GitHub download verification fails after `PATCH`, `publish` fails red and triggers `notify_failure` immediately. | Inspect GitHub Release / OSS status; for legacy releases or emergency single-channel backfill, dispatch `.github/workflows/release-managed-runtime.yml` manually (`workflow_dispatch`).                    |

### 6. Post-Merge Coordination Boundary (P0 / P2)

- During parallel execution of P0, P1, and P2, this change intentionally does **not** modify `.github/workflows/release-managed-runtime.yml` (owned by P0).
- **Important post-merge follow-up**: Currently `.github/workflows/release-managed-runtime.yml` still triggers on `on: release: types: [published]` and uses the committer timestamp of the `chore(release): v<ver>` tag commit as `BUILD_TIMESTAMP`, whereas `build_managed_runtime` in `release.yml` runs on `release_sha` (the parent commit before `chore(release): v<ver>`). Because ZIP entry timestamps differ, an automatic `release: published` trigger of `release-managed-runtime.yml` will fail harmlessly on `refusing overwrite` (mutating nothing and leaving users unaffected) until `on: release: types: [published]` is removed from `release-managed-runtime.yml` in a follow-up after P0 and P1 land, leaving `release-managed-runtime.yml` as a `workflow_dispatch`-only emergency backfill workflow.

## Verification and Acceptance Criteria

1. **Fast Maven packaging & verification proof**: Same-source `qwencode-sdk` `clean install`, `managed-agent-server` `-pl '!verification' -Pcentral-release -DskipTests -Dgpg.skip=true clean install`, `verification` `ManagedSurfaceCaptureTest` and `surefire:test@artifact-packaging` (`ManagedAgentPackagingIT`), and `JarLauncher` manifest verification all pass under JDK 21 + Maven 3.9.11.
2. **Workflow & shell static gates**:
   - `actionlint` (with repo lint flags) and `shellcheck -x` on `.github/scripts/run-release-step.sh` and extracted `release.yml` `run:` blocks pass cleanly.
   - `/opt/homebrew/bin/bash .github/scripts/check-workflow-size.sh` and `node .github/scripts/check-ci-budget.mjs` pass after updating `.github/workflows/.size-baseline`.
   - `prettier --check` passes on all modified YAML, JS, and Markdown files.
3. **Workflow meta-tests & unit tests**:
   - All existing `scripts/tests/` suites referencing `release.yml` and `run-release-step.sh` pass (`release-workflow.test.js`, `release-workflow.handoff.test.js`, `release-workflow.batch0-credentials.test.js`, `release-workflow.reconcile.test.js`, `release-branch-retry.test.js`, `release-fanout-workflows.test.js`, `publish-export-renderer-oss.test.js`, `upload-aliyun-oss-assets.test.js`, `install-script.test.js`, `macos-native-helpers.test.js`, `ai-release-notes-workflow.test.js`, `managed-runtime-release.test.js`, `audio-prebuilds.test.js`, `runtime-archive-cache.test.js`, `package-scripts.test.js`).
   - Dedicated P1 behavioral & security tests verify:
     - `build_managed_runtime` minimal permissions (`contents: read`), no OIDC/secrets/environment, `release_sha` checkout, fast Maven flags (Javadoc enabled, no `-DforkCount=1 -DreuseForks=false` full regression), artifact handoff by `artifact_id` + `asset_sha256`.
     - `check-managed-agent-gate` behavior across passing `main`, red/in-progress/missing `main`, `[skip ci]` commit on green/red `main`, non-`main` ref, `dry_run`, `force_skip_tests`, and API errors (fail closed).
     - `verify-managed-runtime-artifact` mismatch rejection.
     - `publish-managed-runtime-oss` idempotent preflight, mismatch fail-closed, STS scrubbing from `GITHUB_ENV`, and public HTTPS verification.
     - `stage-github-release-draft` + `create-github-release` Draft-then-Publish flow (stale draft cleanup, draft asset SHA-256 verification before npm, `CI_BOT_PAT` atomic `PATCH draft=false`) and `verify-managed-runtime-channels` dual-channel verification.
     - `notify_failure` and `reconcile_failure` wiring for `build_managed_runtime`.
