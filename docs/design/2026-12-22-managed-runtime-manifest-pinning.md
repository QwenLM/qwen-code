# Release Manifest Pinning and Pure-TS Managed Runtime Reuse (`release.yml` P3)

[English](2026-12-22-managed-runtime-manifest-pinning.md) | [简体中文](2026-12-22-managed-runtime-manifest-pinning.zh-CN.md)

Status: Implemented (P3), 2026-12-22.

## Background and Problem

P0 (#21667), P1 (#21679 / #21835), and P2 (#21678) established schema immutability, atomic Draft-then-Publish release of the Managed Agent Server JAR, and the CLI's embedded manifest (`packages/cli/src/serve/managed-runtime-manifest.json`) with pinned SHA-256 verification.

However, `.github/workflows/release.yml` still leaves `packages/cli/src/serve/managed-runtime-manifest.json` unpinned (`runtimeVersion: null`, `serverSha256: null`) when packaging every CLI release. That leaves two critical gaps:

1. **Embedded SHA-256 trust root is inactive in production releases**: Shipped CLIs never carry a pinned `serverSha256`, so first-time downloads and cache startup continue trusting remote `.sha256` files rather than the signed CLI package's embedded digest.
2. **Pure TypeScript/WebShell CLI releases still rebuild and invalidate the 53 MB Java runtime**: Even when no Java code, protocol version, or Java build recipe changed since the previous published release, `release.yml` still spends 5–10 minutes rebuilding the Spring Boot JAR in `build_managed_runtime`, attaches a duplicate 53 MB JAR to the new GitHub Release and OSS path, and forces every end user to re-download 53 MB and retrain AppCDS.

## Goals and Non-Goals

### Goals

1. **Pin `managed-runtime-manifest.json` on every Managed-capable CLI release**: Whether the runtime JAR is built fresh or reused from a prior release, stamp the verified `runtimeVersion` and `serverSha256` into `packages/cli/src/serve/managed-runtime-manifest.json` before `build-package` and `build-archives`, and fail closed if the compiled `packages/cli/dist/` output or bundled `dist/` JS chunks do not embed the exact pinned values.
2. **Reuse a verified published Managed runtime on pure-TS releases**: In `prepare`, detect when all runtime-affecting inputs (`packages/managed-agent-server`, `packages/sdk-java/qwencode`, `protocolVersion`, `scripts/managed-runtime-release.js`, and the `build-managed-runtime` recipe in `.github/scripts/run-release-step.sh`) match the target fingerprint recorded on a channel-eligible published GitHub Release whose JAR and `.sha256` are live and matching on both GitHub Releases and Aliyun OSS. When verified, skip `build_managed_runtime` and redundant OSS/GitHub JAR uploads.
3. **Fail open to fresh build on discovery misses; fail closed on cryptographic or channel verification**: Any ambiguity, missing candidate, channel-tier mismatch, recipe change, or transient API hiccup in `prepare` cleanly falls back to a normal `build_managed_runtime` run. Manual non-null pins committed in git are never overridden: discovery skips reuse and a fresh-build release fails fast in `build-managed-runtime` before Maven with an explicit error until the manual pin is reverted. Once `publish` commits to a build or reuse pin, every digest, ZIP magic, CLI size ceiling, bundle embed, draft-conflict guard, and dual-channel check fails closed.
4. **Preserve `release/<tag>` retry semantics and legacy ref compatibility**: Stamp the manifest after `push-release-branch` so release-branch resume tree comparisons stay deterministic; refuse to delete or replace an existing draft carrying a current-version JAR when reusing a runtime; and leave legacy refs without `packages/managed-agent-server/pom.xml` or `managed-runtime-manifest.json` unaffected.

### Non-Goals

- Do not commit pinned `runtimeVersion`/`serverSha256` back to `main` or `release/<tag>` (source stays unpinned for local dev and clean branch resume).
- Do not change the CLI runtime resolution rules or `--reset-local-storage` behavior landed in P2 (#21678).
- Do not change `release-managed-runtime.yml` manual emergency backfill semantics (#21835).
- Do not backport or alter historical releases (`v0.30.8`, `v0.30.9`).

## Architecture and Detailed Design

### 1. Core Helper Script (`.github/scripts/managed-runtime-manifest.mjs`)

All P3 logic lives in a standalone, zero-dependency Node ESM script under `.github/scripts/` (already included in `release.yml`'s trusted `.release-workflow` sparse checkout), exposing nine subcommands:

- `resolve-reuse`: Runs in `prepare` (read-only, `continue-on-error: true`), emitting `managed_runtime_reuse_version`, `managed_runtime_reuse_sha256`, `managed_runtime_reuse_size`, and `managed_runtime_reuse_input_key`.
- `assert-unpinned`: Runs at the start of `build-managed-runtime` before Maven to reject manually pinned source manifests fail-fast.
- `compute-input-key`: Runs in `build-managed-runtime` after staging to record the actual build-time input fingerprint (`managed_runtime_input_key`).
- `pin-manifest`: Runs in `publish` after `push-release-branch` and before `build-package`; on both fresh and reuse runs it first performs an authoritative draft pin-compatibility check using the publish job's `contents: write` token.
- `check-draft-pin`: Runs in `stage-github-release-draft` before deleting any workflow-owned draft, sharing `assertDraftsCompatibleWithRuntimePin` with `pin-manifest` so neither fresh nor reuse resumes can silently swap or drift a previously staged pin.
- `pin-marker`: Single source of truth for constructing `<!-- qwen-managed-runtime-pin: ... -->` via `buildRuntimePinMarker` from shell steps (`stage-github-release-draft` and `create-github-release`).
- `max-jar-bytes`: Emits `MAX_INSTALLABLE_JAR_BYTES` (`268435456`) so shell size checks in `build-managed-runtime` and `verify-managed-runtime-artifact` never drift from the JS constant.
- `verify-pinned-bundle`: Runs in `publish` right after `build-package` (after the trusted `.release-workflow` re-pin) and before `build-archives`.
- `verify-reused-channels`: Runs in `publish` on reused-runtime releases both pre-build and post-publish with full streaming JAR SHA-256 + ZIP magic verification on both channels (`STREAM_JAR=true`).

### 2. Runtime Input Fingerprint & Candidate Eligibility

A release target at `RELEASE_SHA` is eligible for Managed runtime reuse only when all of the following hold:

1. `force_rebuild_managed_runtime` is not `'true'`.
2. `packages/managed-agent-server/pom.xml` and `packages/cli/src/serve/managed-runtime-manifest.json` both exist on `RELEASE_SHA`.
3. `managed-runtime-manifest.json` on `RELEASE_SHA` has `schemaVersion === 1`, positive integer `protocolVersion`, and unpinned `runtimeVersion: null` / `serverSha256: null`. Manual pins committed in git are never overridden: discovery skips reuse, and `build-managed-runtime` runs `assert-unpinned` before Maven to fail fast with an explicit error instead of spending a Java build before publish.
4. No existing draft GitHub Release for `RELEASE_TAG` conflicts with this run's runtime pin. Because GitHub hides draft releases from read-only tokens, `prepare`'s draft inspection is best-effort (skipping reuse when a visible draft carries current-version JAR/checksum assets or an invalid/fresh pin, and locking reuse discovery to the exact `(version, jar-sha256)` when a visible draft already records a reuse pin). Authoritative guards run in `publish` (`contents: write`) on **both fresh and reuse paths**—at `pin-manifest` (before `build-package` / OSS upload / npm publish) and again in `stage-github-release-draft` before issuing `DELETE`:
   - Any malformed or duplicate `<!-- qwen-managed-runtime-pin: ... -->` comment on a draft fails closed and preserves the draft.
   - Any existing draft whose pin marker records a different `(version, jar-sha256)` than this run (including a reuse resume picking a different candidate, switching between reuse and fresh, or a forced fresh rebuild producing a byte-different SHA-256) fails closed and preserves the draft so already-published npm packages and GitHub/standalone artifacts cannot diverge.
   - Any existing draft carrying current-version JAR or `.sha256` assets without a verified SHA-256 matching a fresh rebuild (or at all on reuse runs) fails closed and preserves the draft without issuing `DELETE`.
5. The candidate GitHub Release `v<V_prev>` satisfies all of:
   - `draft === false` and `tag_name` is `v<exact-semver>`.
   - **Channel stability ceiling** (explicit prerelease prefix allowlist):
     - `npm_tag === 'latest'` (stable) may ONLY reuse non-prerelease stable releases (`!prerelease` and no `-` prerelease suffix).
     - `npm_tag === 'preview'` may reuse stable or explicit `-preview` / `-preview.*` releases (never `-nightly` or arbitrary prereleases such as `-x-preview.1` or `-rc.1`).
     - `npm_tag === 'nightly'` may reuse stable, explicit `-preview` / `-preview.*`, or explicit `-nightly` / `-nightly.*` releases (never arbitrary prereleases such as `-rc.1` or `-beta.2`).
   - Attaches both `qwen-managed-agent-server-<V_prev>.jar` (`0 < size <= 268,435,456` bytes, matching the CLI's 256 MiB download limit) and `qwen-managed-agent-server-<V_prev>.jar.sha256` (`0 < size <= 1024`).
   - Release body contains exactly one runtime pin marker recording the actual build-time provenance:
     `<!-- qwen-managed-runtime-pin: version=<candidateVersion> input-key=<64-hex> jar-sha256=<64-hex> -->`
     where:
     - `input-key` matches the target fingerprint computed from `RELEASE_SHA`'s `git ls-tree` tree OIDs for `packages/managed-agent-server` and `packages/sdk-java/qwencode`, `protocolVersion`, SHA-256 of `scripts/managed-runtime-release.js`, and SHA-256 of the `build-managed-runtime)` case body in `.github/scripts/run-release-step.sh` (using the actual `.release-workflow` scripts checked out from `github.workflow_sha`), and
     - `jar-sha256` matches the published `.sha256` file content.
       Missing, malformed, duplicate, or mismatched markers skip the candidate so the release builds fresh; tag scripts from the candidate's own tree are never used to infer how its JAR was built. Releases backfilled manually by `release-managed-runtime.yml` (which builds with `-Pcentral-release,managed-local-aot` and does not record this marker) are therefore skipped.
   - Live channel screening confirms matching `<64-hex>  qwen-managed-agent-server-<V_prev>.jar` checksums on GitHub Releases (and Aliyun OSS when `VERIFY_OSS_CHANNEL=true`), matching GitHub asset `digest` when present, and HTTP 200 `HEAD` with exact `Content-Length === asset.size` on both channels.

Up to 5 recent qualifying releases with JAR assets are inspected (newest first). Pure-TS releases that reused an earlier runtime carry no JAR asset and are skipped automatically without daisy-chaining. Any mismatch or transient error leaves reuse outputs empty so `build_managed_runtime` executes normally. Reuse streaming verification retries transient HTTP 404/429/5xx, network errors, and mid-body stream disconnects within the bounded wait budget, while size, ZIP magic, and SHA-256 mismatches fail immediately.

### 3. Workflow Execution Flow in `.github/workflows/release.yml`

1. **`workflow_dispatch.inputs`**: Adds optional boolean `force_rebuild_managed_runtime` (default `false`) as an operator escape hatch to force a fresh Java build even when inputs are unchanged.
2. **`prepare`**: After `Get the version`, runs `Resolve reusable Managed runtime` (`continue-on-error: true`, read-only `GITHUB_TOKEN`, no secrets) and exposes `managed_runtime_reuse_version`, `managed_runtime_reuse_sha256`, `managed_runtime_reuse_size`, and `managed_runtime_reuse_input_key`.
3. **`build_managed_runtime`**: Adds `if: "${{ needs.prepare.outputs.managed_runtime_reuse_version == '' }}"`. It rejects manually pinned source manifests via `assert-unpinned` before Maven, enforces the 256 MiB staged JAR size limit sourced from `managed-runtime-manifest.mjs max-jar-bytes`, emits `asset_size`, computes and emits the actual build-time `input_key` via `compute-input-key`, and exposes `asset_size`/`input_key` as job outputs. When skipped due to verified reuse, `publish`'s gate accepts `needs.build_managed_runtime.result == 'skipped'` only if all four reuse outputs (`version`, `sha256`, `size`, `input_key`) are non-empty.
4. **`publish` step ordering**:
   - `Prepare release branch` → `Conditionally push release branch` (keeps `release/<tag>` tree deterministic for retries).
   - Audio prebuilds + signed macOS native helpers.
   - **Fresh build path** (`needs.build_managed_runtime.outputs.has_runtime == 'true'`): `Download Managed runtime artifact` (by immutable `artifact_id`) → `Verify Managed runtime artifact` (SHA-256, `.sha256`, 256 MiB size limit sourced from `max-jar-bytes`, `JarLauncher`).
   - **Reused runtime path** (`needs.prepare.outputs.managed_runtime_reuse_version != ''`): `Verify reused Managed runtime channels (pre-build)` streams the live JAR bytes from GitHub Releases and Aliyun OSS (`VERIFY_OSS_CHANNEL=true` on official repo) verifying ZIP magic `504b0304`, exact byte count (≤256 MiB), exact SHA-256, and `.sha256` file content before any build or publish proceeds. Mid-body disconnects in checksum or JAR streams are retried as transient network errors; integrity mismatches fail immediately.
   - **`Pin Managed runtime manifest`** (both paths): Receives write-scoped `GITHUB_TOKEN`, `RELEASE_TAG`, `RELEASE_VERSION`, `REUSE_RUNTIME_VERSION`, `RUNTIME_VERSION`, `RUNTIME_SHA256`, and `RUNTIME_SIZE`. On **both fresh and reuse** releases it checks existing drafts via `assertNoDraftRuntimeConflict` (`assertDraftsCompatibleWithRuntimePin`) and aborts before building the package, uploading OSS, or publishing npm whenever a draft pins a different `(version, sha256)` or carries unverified/conflicting runtime assets. Validates `runtimeVersion`, `serverSha256`, and `assetSize <= 256 MiB`, then writes verified values into `packages/cli/src/serve/managed-runtime-manifest.json` while preserving `schemaVersion` and `protocolVersion`; conflicts fail closed and missing manifests on pre-P2 legacy refs no-op cleanly.
   - **`Build Bundle and Prepare Package`** (`build-package`): Compiles `packages/cli/dist/` and bundles `dist/` with the pinned manifest embedded.
   - `*reset_release_workflow_scripts` + `*checkout_release_workflow_scripts` (existing trusted runner re-pin).
   - **`Verify pinned Managed runtime manifest`**: Verifies both `packages/cli/dist/src/serve/managed-runtime-manifest.json` and the bundled `dist/` JS chunks embed the exact pinned `runtimeVersion`, `serverSha256`, and `protocolVersion`, and that no bundled JS chunk retains an unpinned `runtimeVersion:null,serverSha256:null` copy. The bundle pattern expects esbuild's minified consecutive key order and is documented alongside its fixtures.
   - `Build Standalone Archives` → `Verify Standalone Archives` (standalone bundles inherit the verified pinned `dist/`).
   - `Publish export renderer to Aliyun OSS`.
   - `Authenticate to Aliyun via OIDC for Managed runtime` + `Publish Managed runtime to Aliyun OSS` (fresh build path only, non-dry-run).
   - `Stage Draft GitHub Release` (`HAS_MANAGED_RUNTIME` is `'true'` only on fresh build; reused releases omit duplicate JAR attachments): before deleting any stale workflow-owned draft, runs `managed-runtime-manifest.mjs check-draft-pin` on the live draft list so neither reuse nor fresh resumes can delete a draft whose recorded pin or JAR assets differ from the current run. When the source manifest exists on **either fresh or reuse** runs, constructs `<!-- qwen-managed-runtime-pin: version=... input-key=... jar-sha256=... -->` via `managed-runtime-manifest.mjs pin-marker`, appends it to draft notes, and verifies it on the staged draft. → `Publish npm packages` → `Create GitHub Release and Tag`, which reconstructs and re-verifies the exact pin marker via `pin-marker` against `MANAGED_RUNTIME_INPUT_KEY` and `MANAGED_RUNTIME_SHA256` before `PATCH draft=false`.
   - **`Verify Managed runtime public download channels`**: On fresh build, runs existing `managed-runtime-release.js` local-file verification against `RELEASE_TAG`; on reuse, runs `managed-runtime-manifest.mjs verify-reused-channels` with `STREAM_JAR=true` against `v<REUSE_VERSION>`.

## Constraints, Security, and Risks

- **Pinned SHA-256 disables fallback by design (P2 invariant)**: Because P2 fails closed without compatible-cache fallback whenever `serverSha256` is pinned, both mirrors (GitHub Releases and Aliyun OSS) MUST serve the exact pinned bytes before npm publish. P1's Draft-then-Publish enforces this for fresh builds; P3's pre-build streaming dual-channel verification enforces this for reused runtimes.
- **CLI size ceiling parity**: Release checks enforce the same 256 MiB (`268,435,456` bytes) ceiling as the CLI downloader before pinning, both for fresh builds and reused runtimes, rejecting exact-limit-plus-one inputs fail-closed.
- **Recorded build provenance, not inferred tag scripts**: The input fingerprint is computed from the actual checked-out `release_sha` trees plus the actual `.release-workflow` scripts from `github.workflow_sha` and recorded in the published release body marker alongside the JAR SHA-256. Reuse never infers provenance from candidate tag scripts; missing or mismatched markers (including manually backfilled `managed-local-aot` JARs) fall back to a fresh build.
- **Draft visibility and resume safety**: `prepare` runs with a read-only token that cannot list drafts, so draft pin-consistency protection is enforced authoritatively in `publish` (`contents: write`) on both fresh and reuse runs before pinning and immediately before draft deletion; any conflicting draft (including reuse candidate switches or byte-different fresh rebuilds) is preserved rather than deleted so already-published npm packages and GitHub/standalone artifacts cannot diverge.
- **No elevated credentials in `prepare` or `build_managed_runtime`**: `resolve-reuse` uses only `github.token` (`contents: read`) and public HTTPS; OIDC/STS credentials remain strictly isolated to `publish` and are never invoked on pure-TS reused releases.
- **Workflow size ratchet**: Core logic stays in `.github/scripts/managed-runtime-manifest.mjs` and `.github/scripts/run-release-step.sh` so `.github/workflows/release.yml` stays within `.github/workflows/.size-baseline`.
- **Fallback safety**: The first release after P3 merges (or any release after a Java/recipe/protocol change) simply finds no matching candidate and builds fresh while still pinning the newly built `runtimeVersion` and `serverSha256` and recording its input marker.
- **Manual pin policy**: Manual non-null pins committed in `managed-runtime-manifest.json` are never overwritten; automatic releases fail fast in `build-managed-runtime` with an explicit error so maintainers must explicitly revert the manual pin before running a standard release.

## Validation Plan and Acceptance Criteria

1. **Unit & behavioral tests (`scripts/tests/managed-runtime-manifest.test.js`, `scripts/tests/managed-runtime-manifest.fixes.test.js`, `scripts/tests/managed-runtime-manifest.resume.test.js`)**:
   - `isCandidateVersionAllowedForChannel` matrix across `latest`, `preview`, `nightly`, arbitrary prereleases (`-x-preview.1`, `-rc.1`, `-beta.2`), and unknown channels.
   - `computeManagedRuntimeInputKey` stability across unrelated TS/`package.json`/unrelated-shell edits, and immediate invalidation on changes to `packages/managed-agent-server`, `packages/sdk-java/qwencode`, `protocolVersion`, `scripts/managed-runtime-release.js`, or the `build-managed-runtime)` recipe.
   - `buildRuntimePinMarker` / `inspectRuntimePinMarker` / `parseRuntimePinMarker` strict unit tests (prose mentions ignored; duplicate, malformed, and version-mismatched markers rejected).
   - `resolveReusableManagedRuntime` against a real local git repository: selects newest matching published release whose release-body marker matches target `input-key` and `.sha256` `jar-sha256`, locks to an existing reuse draft's pin when drafts are visible, skips pure-TS JAR-less releases, incompatible channels, missing/mismatched markers, oversized candidates, and tampered `.sha256`/`digest`; refuses reuse when a draft for `RELEASE_TAG` already carries a JAR, honors `forceRebuild`, and fails open cleanly on API HTTP 500, non-array, and invalid JSON responses.
   - `verifyReusedRuntimeChannels` streaming and HEAD modes: verifies real ZIP JAR bytes + SHA-256 + `.sha256` on both GitHub and OSS; enforces exactly 256 MiB accepted and 256 MiB + 1 byte rejected; rejects tampered same-length JAR bytes, non-ZIP magic (non-retryable under `waitSeconds: 30`), wrong stream/HEAD sizes, mismatched `Content-Length`, and non-HTTPS/credentialed URLs; retries transient 404 and mid-body checksum/JAR disconnects while integrity failures do not retry.
   - `assertDraftsCompatibleWithRuntimePin` / `assertNoDraftRuntimeConflict` / `assertUnpinnedRuntimeManifest`: authoritative cross-attempt draft pin-consistency checks across fresh, reuse, and unmarked legacy drafts (requiring token, HTTP error handling, and manual source pin rejection).
   - `pinManagedRuntimeManifest` & `verifyPinnedManagedRuntimeBundle`: pins unpinned manifest preserving `protocolVersion`, is idempotent for identical pin, enforces 256 MiB asset-size boundary, fails closed on conflicting manual pin, skips cleanly on missing manifest, and catches missing/mismatched `dist` manifest, missing pinned bundle literal, empty bundle dir, and unpinned or mismatched `dist/chunks/*.js` bundles (accepting quoted keys).
2. **Workflow meta-tests & behavior tests**: Update and pass `scripts/tests/release-workflow.managed-runtime.test.js`, `scripts/tests/release-workflow.managed-runtime-pinning.test.js` (fail-fast manual pin before Maven, input-key/asset-size outputs, draft-JAR preservation without DELETE, draft pin marker write/verify), `scripts/tests/release-workflow.managed-runtime-resume.test.js` (reuse & fresh resume pin consistency, `FORCE_REBUILD_MANAGED_RUNTIME` spawn plumbing, and dynamic `max-jar-bytes` boundaries in both build and verify shell guards), `scripts/tests/release-workflow.handoff.test.js`, and all remaining `scripts/tests/` suites referencing `release.yml` or `run-release-step.sh`.
3. **Static & workflow gates**: `actionlint`, `shellcheck -x`, `.github/scripts/check-workflow-size.sh`, `node .github/scripts/check-ci-budget.mjs`, `prettier --check`, `eslint`, and `oxlint`.
4. **Real-environment end-to-end verification**: Run `pin-manifest` + real `npm run build` + `DEV=true npm run bundle` + `verify-pinned-bundle` against the real workspace output, verify `resolveManagedLocalRuntime` enforces the pinned SHA-256 from the compiled output, and restore the clean unpinned manifest afterward.
