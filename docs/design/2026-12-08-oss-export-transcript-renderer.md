# Content-Addressed Aliyun OSS Hosting for Export Transcript Renderer

[English](2026-12-08-oss-export-transcript-renderer.md) | [简体中文](2026-12-08-oss-export-transcript-renderer.zh-CN.md)

**Status:** Proposed
**Date:** 2026-12-08

## Problem Statement

Exported HTML chat transcripts load their runtime bundle (`export-transcript-document.js`, ~2.19 MB) and scoped stylesheet (`export-transcript-document.css`, ~1.93 MB) externally with `sha384` Subresource Integrity (SRI) and `crossorigin="anonymous"`. Today those assets are bundled into the `@qwen-code/qwen-code` npm tarball and loaded from `unpkg.com`:

```text
https://unpkg.com/@qwen-code/qwen-code@<version>/export-transcript-document.{js,css}
```

This couples every downstream release — most visibly `.github/workflows/release-vscode-companion.yml` — to two external propagation delays:

1. **npm publish review/processing queue (~20–25 min):** `npm publish` returns after enqueueing the package, while registry availability lags behind.
2. **unpkg cache/sync lag (~5–10 min on top):** unpkg trails the npm registry, pushing end-to-end availability to ~30 minutes.

Because `release-vscode-companion.yml` is triggered immediately by the `release: published` event, its `prepare` job currently polls `unpkg.com` for up to 40 minutes (`--retry 80 --retry-delay 30 --retry-all-errors`) before any VSIX build can start. Any npm review spike past 40 minutes fails the companion release outright, and every release wastes ~30 minutes of wall-clock time waiting on third-party propagation.

Inlining the renderer back into exported HTML files is not viable: at ~4.1 MB combined, every exported conversation file would bloat by >4 MB (the exact reason `#9812` moved the renderer out of the HTML template).

## Current State

- **Build & template generation (`packages/web-templates/src/export-html/build.mjs`):**
  - Emits `packages/web-templates/src/export-html/dist/export-transcript-document.{js,css}` and computes `sha384-` SRI digests for both.
  - Embeds `https://unpkg.com/@qwen-code/qwen-code@<semver>/export-transcript-document.{js,css}` into `generated/exportTranscriptDocumentTemplate.ts`.
  - Supports delegated builds via `QWEN_EXPORT_RENDERER_IDENTITY`, `QWEN_EXPORT_RENDERER_INTEGRITY`, `QWEN_EXPORT_RENDERER_CSS_INTEGRITY`, and `QWEN_EXPORT_RENDERER_SCHEMA_MAX_VERSION`.
- **HTML security model (`packages/web-templates/src/export-html/src/document-index.html`):**
  - Enforces strict CSP (`default-src 'none'`, nonce-gated `<script>` and `<link>`), `crossorigin="anonymous"`, and `integrity="sha384-..."`.
  - Fails closed with an error banner if either asset fails to load or fails SRI verification.
- **Release workflows:**
  - `.github/workflows/release.yml` (`publish` job) already runs in `environment: production-release` with `id-token: write`, builds the package, publishes to npm, and then creates the GitHub Release (which triggers `release-vscode-companion.yml`).
  - `.github/workflows/sync-release-to-oss.yml` already authenticates to Aliyun OSS via OIDC (`vars.ALIYUN_OIDC_PROVIDER_ARN`, `vars.ALIYUN_OSS_ROLE_ARN`) and uploads release artifacts to `vars.ALIYUN_OSS_BUCKET` (default `qwen-code-assets`), served at `vars.ALIYUN_OSS_PUBLIC_BASE_URL` (default `https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com`).
  - `.github/workflows/release-vscode-companion.yml` runs `Verify published export renderer` in `prepare` with a 2400s (40-minute) curl retry loop against `unpkg.com`.

## Goals

1. **Eliminate the 20–30 minute npm/unpkg wait** from `release-vscode-companion.yml` and all future downstream release workflows.
2. **Decouple export renderer hosting from npm and unpkg** by publishing `export-transcript-document.{js,css}` directly to Aliyun OSS during `release.yml` before the GitHub Release is created.
3. **Use content-addressed, immutable URLs** derived directly from each asset's `sha384` digest so URL and SRI integrity are mathematically bound and unchanged assets (especially CSS) deduplicate automatically across releases.
4. **Preserve zero-regression security and compatibility:** keep strict CSP, `sha384` SRI, `crossorigin="anonymous"`, `file://` local opening (`Origin: null` CORS), delegated builds, and legacy exported HTML files intact.
5. **Keep the npm tarball unchanged during transition** so existing consumers and scripts that read `export-transcript-document.{js,css}` from the npm package or unpkg do not break.

## Scope Boundaries

### In Scope

- Updating `packages/web-templates/src/export-html/build.mjs` to emit content-addressed OSS URLs (with `QWEN_EXPORT_RENDERER_BASE_URL` override).
- Supporting explicit HTTP metadata headers (`Cache-Control`, `Content-Type`) and idempotent skip-if-present upload for Aliyun OSS uploads.
- Adding an OSS publish + verification step to `.github/workflows/release.yml` (`publish` job) prior to `Create GitHub Release and Tag`.
- Updating `.github/workflows/release-vscode-companion.yml` (`Verify published export renderer`) to verify the OSS URLs (including CORS header and byte-for-byte `cmp`) with a short bounded retry (~60s instead of 40m).
- Updating unit, contract, and workflow meta-tests affected by the URL format and workflow definitions.

### Out of Scope (Follow-Up Work)

- Provisioning a custom global CDN domain in front of `qwen-code-assets` (designed to be a 1-line default/env swap later).
- Removing `export-transcript-document.{js,css}` from the `@qwen-code/qwen-code` npm tarball (~4.1 MB reduction; deferred until after a clean transition window — track with a dedicated follow-up GitHub issue once this change lands).
- Changing the `EXPORT_TRANSCRIPT_RENDERER_VERSION` format (`<semver>+<16-hex-build-id>`) or the V1/V2 transcript envelope schema.
- Modifying `integration-tests/chat-transcript-document.test.ts`'s pinned `0.28.3` legacy compatibility test (which intentionally verifies a historical pre-V2 renderer from unpkg/npm).

## Proposed Solution

### 1. Content-Addressed URL Scheme

Each asset URL is derived directly from its `sha384` SRI integrity string:

```text
<baseUrl>/sha384-<hex32>/export-transcript-document.js
<baseUrl>/sha384-<hex32>/export-transcript-document.css
```

Where:

- `<baseUrl>` defaults to:
  ```text
  https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/export-renderer
  ```
  and can be overridden at build time via `QWEN_EXPORT_RENDERER_BASE_URL` (trimmed of trailing slashes; validated to be an `https:` URL with no embedded credentials, query string, or fragment).
- `<hex32>` is the first 32 lowercase hexadecimal characters (128 bits) of the raw `sha384` digest decoded from `sha384-<base64>`:
  ```js
  function integrityToHashSegment(integrity) {
    const base64 = integrity.slice('sha384-'.length);
    return `sha384-${Buffer.from(base64, 'base64').toString('hex').slice(0, 32)}`;
  }
  ```

### 2. Build-Time Generation (`packages/web-templates/src/export-html/build.mjs`)

- Compute `documentRendererIntegrity` and `documentRendererCssIntegrity` **before** constructing the URLs (already true for local builds; delegated builds supply them via `QWEN_EXPORT_RENDERER_INTEGRITY` and `QWEN_EXPORT_RENDERER_CSS_INTEGRITY`).
- Construct `documentRendererUrl` and `documentRendererCssUrl` using `integrityToHashSegment(...)` + `rendererBaseUrl`.
- Also write a small build manifest `packages/web-templates/src/export-html/dist/export-transcript-renderer-manifest.json` containing the exact asset filenames, relative OSS object keys (`export-renderer/sha384-<hex32>/export-transcript-document.{js,css}`), full URLs, and `sha384` digests. Both `release.yml` and `release-vscode-companion.yml` read from this manifest (or recompute via the same helper) so there is a single source of truth and no duplicated URL-derivation shell logic.

### 3. Aliyun OSS Bucket Configuration & Upload Semantics

#### One-Time Bucket Prerequisite (`qwen-code-assets`)

Exported HTML files are frequently opened directly from disk (`file://...`). Chromium sends `Origin: null` for `crossorigin="anonymous"` `<script>` and `<link>` elements. For SRI to succeed, the `qwen-code-assets` bucket must have a CORS rule permitting:

- **Allowed Origins:** `*`
- **Allowed Methods:** `GET`, `HEAD`
- **Allowed Headers:** `*`
- **Max Age:** `86400`

#### Upload Script & Headers

Add a dedicated script `scripts/publish-export-renderer-oss.js` (reusing the retry/timeout utilities from `scripts/upload-aliyun-oss-assets.js` and `scripts/release-script-utils.js`) that:

1. Reads `packages/web-templates/src/export-html/dist/export-transcript-renderer-manifest.json` and verifies each local file's `sha384` digest matches the manifest before touching OSS.
2. For each asset (`.js` and `.css`):
   - Probes the target public URL with `GET`/`HEAD` (`Origin: null`). If it already returns HTTP `200`, `Access-Control-Allow-Origin: *`, and the exact expected `sha384` bytes, **skips upload** (idempotent fast path; CSS hits this on every release where styles did not change).
   - Otherwise uploads via `ossutil cp` with:
     - `--acl public-read`
     - `--meta Cache-Control:public,max-age=31536000,immutable#Content-Type:<type>`
       - `.js` → `application/javascript; charset=utf-8`
       - `.css` → `text/css; charset=utf-8`
3. After upload, fetches each public URL with `Origin: null` and verifies:
   - HTTP status `200`
   - `Access-Control-Allow-Origin` is `*`
   - Downloaded bytes match the local file byte-for-byte (`sha384` equal).

### 4. Release Workflow Orchestration

#### `.github/workflows/release.yml` (`publish` job)

Add a `Publish export renderer to Aliyun OSS` step right **after** `Build Bundle and Prepare Package` (and before `Create GitHub Release and Tag`), gated on:

```yaml
if: >-
  ${{
    github.repository == 'QwenLM/qwen-code' &&
    needs.prepare.outputs.is_dry_run == 'false'
  }}
```

Steps:

1. Install `ossutil` (same pinned version & SHA-256 as `sync-release-to-oss.yml`).
2. Authenticate via `aliyun/configure-aliyun-credentials-action` using `vars.ALIYUN_OIDC_PROVIDER_ARN` and `vars.ALIYUN_OSS_ROLE_ARN` (the `publish` job already has `environment: production-release` and `id-token: write`).
3. Configure `ossutil` with STS credentials and run `node scripts/publish-export-renderer-oss.js`.
4. Clean up the temporary `.ossutilconfig` file immediately via `trap`.

Because this runs **before** `Create GitHub Release and Tag`, the renderer assets are guaranteed to be live and verified on OSS before the `release: published` event triggers `release-vscode-companion.yml`.

#### `.github/workflows/release-vscode-companion.yml` (`prepare` job)

Replace the 40-minute `unpkg.com` polling loop in `Verify published export renderer` with a fast OSS verification step:

- Derive the expected URLs from `packages/web-templates/src/export-html/dist/export-transcript-renderer-manifest.json` (respecting `ALIYUN_OSS_PUBLIC_BASE_URL` if set).
- Verify HTTP `200`, `Access-Control-Allow-Origin: *` (with `-H 'Origin: null'`), and byte-for-byte `cmp` against the local built files.
- Use a short bounded retry (`--retry 5 --retry-delay 5 --retry-all-errors --retry-max-time 60`) to absorb transient network blips instead of 2400s.
- Keep this step in `prepare`: at ~2 seconds runtime it acts as a fast fail-closed gate before spinning up the 5-platform `build` matrix.

## Design Decisions and Rationale

| Decision                             | Choice                                                                  | Rationale                                                                                                                                                                                                                                                                                                            |
| :----------------------------------- | :---------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| URL key                              | `sha384-<hex32>` derived from SRI                                       | Mathematically binds the OSS URL to SRI for locally-built published assets; delegated builds keep the version-keyed unpkg URL; deduplicates unchanged CSS across releases; safe for `immutable` 1-year browser caching.                                                                                              |
| Default host                         | `https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/export-renderer` | Reuses existing production OSS bucket and OIDC credentials with zero ops delay. `QWEN_EXPORT_RENDERER_BASE_URL` controls build-time URL generation and OSS publishing; preview and the Web Shell CSP stay pinned to the default host, so a future custom CDN domain also needs a follow-up updating those two sites. |
| Upload placement                     | `release.yml` `publish` job, before `Create GitHub Release and Tag`     | Guarantees OSS assets exist before `release: published` fans out to `release-vscode-companion.yml`. Avoids adding a second workflow-to-workflow race condition.                                                                                                                                                      |
| Verification placement               | Keep in `release-vscode-companion.yml` `prepare`                        | With 0s propagation delay, verification finishes in ~2s; keeping it in `prepare` fails fast before launching 5 build runners.                                                                                                                                                                                        |
| npm tarball contents                 | Keep `export-transcript-document.{js,css}` during transition            | Avoids breaking any existing script, mirror, or test that still reads those files from the npm package. Can be cleanly removed in a follow-up PR.                                                                                                                                                                    |
| `EXPORT_TRANSCRIPT_RENDERER_VERSION` | Keep `<semver>+<16-hex-build-id>`                                       | Preserves envelope schema, `document-main.tsx` version guard, and `export-artifact-contract.test.ts` without churn.                                                                                                                                                                                                  |

## Constraints and Risks

1. **Bucket CORS misconfiguration (Critical prerequisite):**
   - If `qwen-code-assets` does not return `Access-Control-Allow-Origin: *` for `Origin: null`, browsers opening exported HTML files will block the script/stylesheet and display the fail-closed error banner.
   - **Mitigation:** Both `publish-export-renderer-oss.js` and `release-vscode-companion.yml` explicitly send `Origin: null` and fail the release if `Access-Control-Allow-Origin: *` is absent. Verify bucket CORS on `qwen-code-assets` before merging.
2. **Overseas latency to `oss-cn-hangzhou`:**
   - Users outside mainland China opening an exported HTML for the first time will fetch ~4.1 MB (much smaller over the wire with gzip/br, ~900 KB) from Hangzhou OSS.
   - **Mitigation:** Immutable 1-year caching makes repeat opens instant; `QWEN_EXPORT_RENDERER_BASE_URL` controls build-time URL generation and OSS publishing, and switching future releases to a global CDN domain also needs a follow-up updating preview and the Web Shell CSP.
3. **OSS credential / workflow-size hygiene:**
   - `release.yml` is guarded by `.github/workflows/.size-baseline` and `scripts/tests/release-*.test.js`. Keep inline YAML minimal by placing upload/verification logic in `scripts/publish-export-renderer-oss.js`.
   - Ensure `ossutil` config is written under `RUNNER_TEMP` with `umask 077` and removed on exit.
4. **Manual `workflow_dispatch` of `release-vscode-companion.yml` against an unreleased ref:**
   - If someone dispatches `release-vscode-companion.yml` on `main` (not a tagged release), those exact bytes will not have been uploaded to OSS yet, and `Verify published export renderer` will fail fast (same fail-closed behavior as today with unpkg, except failing in 60s instead of 40m). Dry-run / preview dispatches that intentionally delegate to a published renderer can pass `QWEN_EXPORT_RENDERER_*` env vars.

## Validation Plan

1. **OSS Bucket Pre-Check (before merge):**
   - Confirm `qwen-code-assets` has CORS rule allowing `Origin: *`, `GET`/`HEAD`, and verify with `curl -I -H 'Origin: null'` against a test object.
2. **Unit & Contract Tests:**
   - `packages/cli/src/ui/utils/export/formatters/html.test.ts` — verify generated HTML references `<baseUrl>/sha384-<hex32>/export-transcript-document.{js,css}`, respects `QWEN_EXPORT_RENDERER_BASE_URL`, and keeps delegated builds working.
   - `integration-tests/export-artifact-contract.test.ts` — update expected renderer base URL assertions.
   - New `scripts/tests/publish-export-renderer-oss.test.js` — test manifest verification, idempotent skip-when-present, upload retry with `--meta` headers, and fail-closed behavior when `Access-Control-Allow-Origin: *` or `sha384` mismatches.
   - Workflow meta-tests: grep all `scripts/tests/*.test.js` referencing `release.yml` and `release-vscode-companion.yml` and update them (including `scripts/tests/release-fanout-workflows.test.js` and `scripts/tests/install-script.test.js`).
3. **End-to-End Dry Run & First Real Release:**
   - Open an exported HTML file from `file://` in Chromium pointing to the uploaded OSS URLs and confirm zero CSP/CORS errors and full transcript rendering.
   - Confirm on the first stable release after merge that `release-vscode-companion.yml`'s `Verify published export renderer` completes in seconds rather than ~30 minutes.

## Acceptance Criteria

- [ ] `build.mjs` emits `https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/export-renderer/sha384-<hex32>/export-transcript-document.{js,css}` by default and honors `QWEN_EXPORT_RENDERER_BASE_URL`.
- [ ] `build.mjs` writes `export-transcript-renderer-manifest.json` alongside the built `.js` and `.css` assets.
- [ ] `release.yml` uploads and verifies (HTTP 200 + `Access-Control-Allow-Origin: *` + `sha384`) the renderer assets on Aliyun OSS before `Create GitHub Release and Tag`.
- [ ] `release-vscode-companion.yml` verifies the OSS URLs with a ≤60s retry budget and no longer references `unpkg.com`.
- [ ] `export-transcript-document.{js,css}` remain present in the `@qwen-code/qwen-code` npm package during the transition period, and a follow-up GitHub issue is filed to track removing them from the npm tarball after the transition window.
- [ ] Exported HTML files open cleanly from `file://` in Chromium with zero CSP or CORS errors.
- [ ] All affected unit, contract, and workflow meta-tests pass.

## Open Questions

- **Custom CDN domain timeline:** If a global custom domain (e.g., `assets.qwen-code.ai`) will be ready soon, should we hold the default URL switch or ship with `qwen-code-assets.oss-cn-hangzhou.aliyuncs.com` now and switch the default once the domain is live? (Current plan assumes shipping with `qwen-code-assets.oss-cn-hangzhou.aliyuncs.com` now.)
- **OSS bucket CORS setup (completed):** Added the CORS rule (`AllowedOrigin: *`, `AllowedMethod: GET, HEAD`, `AllowedHeader: *`) to `qwen-code-assets` on 2026-12-08 while preserving the existing `https://qwen-know-how.io.alibaba-inc.com` rule, and verified that `Origin: null` GET requests return `Access-Control-Allow-Origin: *`. Bucket CORS is intentionally not overwritten by CI (`ossutil cors --method put` replaces all rules) so other bucket rules cannot be clobbered; `publish-export-renderer-oss.js` enforces the header on every release instead.
