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
2. **Reuse a verified published Managed runtime on pure-TS releases**: In `prepare`, detect when all runtime-affecting inputs (`packages/managed-agent-server`, `packages/sdk-java/qwencode`, `protocolVersion`, `scripts/managed-runtime-release.js`, and the `build-managed-runtime` recipe in `.github/scripts/run-release-step.sh`) are byte-for-byte identical to a channel-eligible published GitHub Release whose JAR and `.sha256` are live and matching on both GitHub Releases and Aliyun OSS. When verified, skip `build_managed_runtime` and redundant OSS/GitHub JAR uploads.
3. **Fail open to fresh build on discovery misses; fail closed on cryptographic or channel verification**: Any ambiguity, missing candidate, channel-tier mismatch, recipe change, or transient API hiccup in `prepare` cleanly falls back to a normal `build_managed_runtime` run (never breaking a release). Once `publish` commits to a build or reuse pin, every digest, ZIP magic, bundle embed, and dual-channel check fails closed.
4. **Preserve `release/<tag>` retry semantics and legacy ref compatibility**: Stamp the manifest after `push-release-branch` so release-branch resume tree comparisons stay deterministic, refuse switching a partially published draft-with-JAR release from fresh-build to reuse on retry, and leave legacy refs without `packages/managed-agent-server/pom.xml` or `managed-runtime-manifest.json` unaffected.

### Non-Goals

- Do not commit pinned `runtimeVersion`/`serverSha256` back to `main` or `release/<tag>` (source stays unpinned for local dev and clean branch resume).
- Do not change the CLI runtime resolution rules or `--reset-local-storage` behavior landed in P2 (#21678).
- Do not change `release-managed-runtime.yml` manual emergency backfill semantics (#21835).
- Do not backport or alter historical releases (`v0.30.8`, `v0.30.9`).

## Architecture and Detailed Design

### 1. Core Helper Script (`.github/scripts/managed-runtime-manifest.mjs`)

All P3 logic lives in a standalone, zero-dependency Node ESM script under `.github/scripts/` (already included in `release.yml`'s trusted `.release-workflow` sparse checkout), exposing four subcommands:

- `resolve-reuse`: Runs in `prepare` (read-only, `continue-on-error: true`).
- `pin-manifest`: Runs in `publish` after `push-release-branch` and before `build-package`.
- `verify-pinned-bundle`: Runs in `publish` right after `build-package` (after the trusted `.release-workflow` re-pin) and before `build-archives`.
- `verify-reused-channels`: Runs in `publish` on reused-runtime releases both pre-build (streaming full JAR SHA-256 + ZIP magic verification on both channels to eliminate any TOCTOU gap after `prepare`) and post-publish (re-confirming public channel health).

### 2. Runtime Input Fingerprint & Candidate Eligibility

A release target at `RELEASE_SHA` is eligible for Managed runtime reuse only when all of the following hold:

1. `force_rebuild_managed_runtime` is not `'true'`.
2. `packages/managed-agent-server/pom.xml` and `packages/cli/src/serve/managed-runtime-manifest.json` both exist on `RELEASE_SHA`.
3. `managed-runtime-manifest.json` on `RELEASE_SHA` has `schemaVersion === 1`, positive integer `protocolVersion`, and unpinned `runtimeVersion: null` / `serverSha256: null` (manual pins committed in git are never overridden).
4. No existing draft GitHub Release for `RELEASE_TAG` already attaches `qwen-managed-agent-server-<RELEASE_VERSION>.jar` or `.sha256` (prevents a retried release that previously built and uploaded `<RELEASE_VERSION>` from switching mid-resume to an older runtime and stripping the draft's JAR).
5. The candidate GitHub Release `v<V_prev>` satisfies all of:
   - `draft === false` and `tag_name` is `v<exact-semver>`.
   - **Channel stability ceiling**:
     - `npm_tag === 'latest'` (stable) may ONLY reuse non-prerelease stable releases (`!prerelease` and no `-` prerelease suffix).
     - `npm_tag === 'preview'` may reuse stable or `-preview` releases (never `-nightly`).
     - `npm_tag === 'nightly'` may reuse stable, preview, or nightly releases.
   - Attaches both `qwen-managed-agent-server-<V_prev>.jar` (`size > 0`) and `qwen-managed-agent-server-<V_prev>.jar.sha256` (`0 < size <= 1024`).
   - Blobless depth-1 tag fetch (`git fetch --no-tags --filter=blob:none --depth=1 origin refs/tags/v<V_prev>:refs/tmp/managed-runtime-candidate`) yields an identical cryptographic input fingerprint across:
     - `git ls-tree` tree OID of `packages/managed-agent-server` (recursive Merkle hash of all files and modes),
     - `git ls-tree` tree OID of `packages/sdk-java/qwencode`,
     - `protocolVersion` in `packages/cli/src/serve/managed-runtime-manifest.json`,
     - SHA-256 of `scripts/managed-runtime-release.js` (compared against `.release-workflow/scripts/managed-runtime-release.js`),
     - SHA-256 of the `build-managed-runtime)` case body in `.github/scripts/run-release-step.sh` (compared against `.release-workflow/.github/scripts/run-release-step.sh`).
   - Live channel screening confirms matching `<64-hex>  qwen-managed-agent-server-<V_prev>.jar` checksums on GitHub Releases (and Aliyun OSS when `VERIFY_OSS_CHANNEL=true`), matching GitHub asset `digest` when present, and HTTP 200 `HEAD` with exact `Content-Length === asset.size` on both channels.

Up to 5 recent qualifying releases with JAR assets are inspected (newest first). Pure-TS releases that reused an earlier runtime carry no JAR asset and are skipped automatically without daisy-chaining. Any mismatch or transient error leaves reuse outputs empty so `build_managed_runtime` executes normally.

### 3. Workflow Execution Flow in `.github/workflows/release.yml`

1. **`workflow_dispatch.inputs`**: Adds optional boolean `force_rebuild_managed_runtime` (default `false`) as an operator escape hatch to force a fresh Java build even when inputs are unchanged.
2. **`prepare`**: After `Get the version`, runs `Resolve reusable Managed runtime` (`continue-on-error: true`, read-only `GITHUB_TOKEN`, no secrets) and exposes `managed_runtime_reuse_version`, `managed_runtime_reuse_sha256`, and `managed_runtime_reuse_size`.
3. **`build_managed_runtime`**: Adds `if: "${{ needs.prepare.outputs.managed_runtime_reuse_version == '' }}"`. When skipped due to verified reuse, `publish`'s gate accepts `needs.build_managed_runtime.result == 'skipped'` only if all three reuse outputs (`version`, `sha256`, `size`) are non-empty.
4. **`publish` step ordering**:
   - `Prepare release branch` → `Conditionally push release branch` (keeps `release/<tag>` tree deterministic for retries).
   - Audio prebuilds + signed macOS native helpers.
   - **Fresh build path** (`needs.build_managed_runtime.outputs.has_runtime == 'true'`): `Download Managed runtime artifact` (by immutable `artifact_id`) → `Verify Managed runtime artifact` (SHA-256, `.sha256`, `JarLauncher`).
   - **Reused runtime path** (`needs.prepare.outputs.managed_runtime_reuse_version != ''`): `Verify reused Managed runtime channels (pre-build)` streams the live JAR bytes from GitHub Releases and Aliyun OSS (`VERIFY_OSS_CHANNEL=true` on official repo) verifying ZIP magic `504b0304`, exact byte count, exact SHA-256, and `.sha256` file content before any build or publish proceeds.
   - **`Pin Managed runtime manifest`** (both paths): Writes verified `runtimeVersion` and `serverSha256` into `packages/cli/src/serve/managed-runtime-manifest.json` while preserving `schemaVersion` and `protocolVersion`. Fails closed if the file already carries a conflicting non-null pin; no-ops cleanly if the file is absent on a pre-P2 legacy ref.
   - **`Build Bundle and Prepare Package`** (`build-package`): Compiles `packages/cli/dist/` and bundles `dist/` with the pinned manifest embedded.
   - `*reset_release_workflow_scripts` + `*checkout_release_workflow_scripts` (existing trusted runner re-pin).
   - **`Verify pinned Managed runtime manifest`**: Verifies both `packages/cli/dist/src/serve/managed-runtime-manifest.json` and the bundled `dist/` JS chunks embed the exact pinned `runtimeVersion`, `serverSha256`, and `protocolVersion`, and that no bundled JS chunk retains an unpinned `runtimeVersion:null,serverSha256:null` copy.
   - `Build Standalone Archives` → `Verify Standalone Archives` (standalone bundles inherit the verified pinned `dist/`).
   - `Publish export renderer to Aliyun OSS`.
   - `Authenticate to Aliyun via OIDC for Managed runtime` + `Publish Managed runtime to Aliyun OSS` (fresh build path only, non-dry-run).
   - `Stage Draft GitHub Release` (`HAS_MANAGED_RUNTIME` is `'true'` only on fresh build; reused releases omit duplicate JAR attachments) → `Publish npm packages` → `Create GitHub Release and Tag`.
   - **`Verify Managed runtime public download channels`**: On fresh build, runs existing `managed-runtime-release.js` local-file verification against `RELEASE_TAG`; on reuse, runs `managed-runtime-manifest.mjs verify-reused-channels` against `v<REUSE_VERSION>`.

## Constraints, Security, and Risks

- **Pinned SHA-256 disables fallback by design (P2 invariant)**: Because P2 fails closed without compatible-cache fallback whenever `serverSha256` is pinned, both mirrors (GitHub Releases and Aliyun OSS) MUST serve the exact pinned bytes before npm publish. P1's Draft-then-Publish enforces this for fresh builds; P3's pre-build streaming dual-channel verification enforces this for reused runtimes.
- **No elevated credentials in `prepare` or `build_managed_runtime`**: `resolve-reuse` uses only `github.token` (`contents: read`) and public HTTPS; OIDC/STS credentials remain strictly isolated to `publish` and are never invoked on pure-TS reused releases.
- **Workflow size ratchet**: Core logic stays in `.github/scripts/managed-runtime-manifest.mjs` and `.github/scripts/run-release-step.sh` so `.github/workflows/release.yml` stays well within `.github/workflows/.size-baseline`.
- **Fallback safety**: The first release after P3 merges (or any release after a Java/recipe/protocol change) simply finds no matching candidate and builds fresh while still pinning the newly built `runtimeVersion` and `serverSha256`.

## Validation Plan and Acceptance Criteria

1. **Unit & behavioral tests (`scripts/tests/managed-runtime-manifest.test.js`)**:
   - `isCandidateVersionAllowedForChannel` matrix across `latest`, `preview`, `nightly`, and unknown channels.
   - `computeManagedRuntimeInputKey` stability across unrelated TS/`package.json`/unrelated-shell edits, and immediate invalidation on changes to `packages/managed-agent-server`, `packages/sdk-java/qwencode`, `protocolVersion`, `scripts/managed-runtime-release.js`, or the `build-managed-runtime)` recipe.
   - `resolveReusableManagedRuntime` against a real local git repository + loopback HTTP dual-channel server: selects newest matching published release, skips pure-TS JAR-less releases and incompatible channels, refuses reuse when a draft for `RELEASE_TAG` already carries a JAR, refuses tampered `.sha256` / mismatched `Content-Length` / mismatched asset `digest` / already-pinned git manifest, honors `forceRebuild`, and fails open cleanly on API errors.
   - `verifyReusedRuntimeChannels` streaming mode: verifies real ZIP JAR bytes + SHA-256 + `.sha256` on both GitHub and OSS, rejects tampered JAR bytes of identical length, rejects non-ZIP magic, rejects mismatched `.sha256`, rejects non-HTTPS URLs, and retries transient 404s within bounded wait time.
   - `pinManagedRuntimeManifest` & `verifyPinnedManagedRuntimeBundle`: pins unpinned manifest preserving `protocolVersion`, is idempotent for identical pin, fails closed on conflicting manual pin, skips cleanly on missing manifest (legacy ref), and catches both missing/mismatched `dist` manifest and unpinned or mismatched `dist/chunks/*.js` bundles.
2. **Workflow meta-tests**: Update and pass `scripts/tests/release-workflow.managed-runtime.test.js`, `scripts/tests/release-workflow.handoff.test.js`, and all remaining `scripts/tests/` suites referencing `release.yml` or `run-release-step.sh`.
3. **Static & workflow gates**: `actionlint`, `shellcheck -x`, `.github/scripts/check-workflow-size.sh`, `node .github/scripts/check-ci-budget.mjs`, `prettier --check`, `eslint`, and `oxlint`.
4. **Real-environment end-to-end verification**: Run `pin-manifest` + real `npm run build` + `DEV=true npm run bundle` + `verify-pinned-bundle` against the real workspace output, verify `resolveManagedLocalRuntime` enforces the pinned SHA-256 from the compiled output, and restore the clean unpinned manifest afterward.
