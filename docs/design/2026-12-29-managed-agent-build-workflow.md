# Managed Agent Developer Build Workflow

[English](2026-12-29-managed-agent-build-workflow.md) | [简体中文](2026-12-29-managed-agent-build-workflow.zh-CN.md)

Status: Implemented

## Problem Statement

The default `npm run build` targets all workspace packages (40+ JS/TS packages) and leaves major gaps for Managed Agent development:

1. **JS/TS and Java control-plane builds are disconnected**: `scripts/build.js` never builds `packages/sdk-java/qwencode` or packages `packages/managed-agent-server` (`server` and `server-local` executable JARs). Developers iterating on Managed Agent integration tests or end-to-end harnesses must manually chain multiple npm and Maven commands.
2. **`npm run build` does not refresh `dist/cli.js`**: Java verification ITs (`packages/managed-agent-server/verification/src/test/**`), `scripts/run-managed-agent-server-e2e.ts`, and `npm run dev:managed-local` all execute `dist/cli.js`. Running only `npm run build` after editing `packages/core/src/managed-runtime/**` or `packages/serve/src/**` leaves `dist/cli.js` stale.
3. **Full and `--cli-only` builds are unnecessarily heavy and non-incremental for Managed iteration**: `npm run build -- --cli-only` still pulls `@qwen-code/web-shell` and `@qwen-code/web-templates` through `packages/cli -> @qwen-code/web-templates -> @qwen-code/web-shell`. Worse, `scripts/generate-git-commit-info.js` unconditionally rewrites `git-commit.ts` and `scripts/build_package.js` deletes `dist/` and `tsconfig.tsbuildinfo` on every run, forcing packages that consume it (`core`, `settings`, `acp-bridge`, `acp-protocol`, `serve`, `cli`, `qwen`) to rebuild from scratch on every single edit, while `sdk-typescript`, `web-shell`, and `web-templates` also wipe their outputs on every build — slowing down both standalone builds and `npm run dev:managed-local`.
4. **OpenAPI client sync and `build:managed-host` are disconnected**: Edits to `packages/managed-agent-server/contracts/src/main/resources/openapi/managed-agent-public-api.openapi.json` are not synchronized to `packages/web-shell/client/components/managed/generated/managed-agent-api.ts` during builds, and building the embedded `managed-host` bundle requires running a multi-step workspace chain (`core -> acp-bridge -> sdk-protocol -> sdk -> web-shell:build:managed-host`) by hand.
5. **`npm run dev -- serve --managed` fails late with an opaque child error**: In source mode `process.argv[1]` points to `packages/cli/index.ts`, which `managed-local-serve` passes to bare `node` when spawning child processes.

## Goals and Scope Boundaries

### Goals

- Provide opt-in Managed Agent build modes in `scripts/build.js` (`--managed`, `--managed-host`, plus `--no-java`, `--no-web`, `--no-bundle`, `--verify-java`, `--force`) and concise root npm scripts (`build:managed`, `build:managed:runtime`, `build:managed:host`) without changing default `npm run build`, `--cli-only`, or `--preflight` behavior.
- Enable opt-in incremental `tsc --build` (`QWEN_INCREMENTAL_BUILD=1`) in `scripts/build_package.js` and write-if-changed semantics in `scripts/generate-git-commit-info.js`, combined with composite upstream input-digest caching in `.qwen/cache/managed-build-stamps.json`.
- Wire `scripts/managed-local-dev.mjs` (`npm run dev:managed-local`) to delegate JS/TS/Web Shell rebuilds to `npm run build -- --managed --no-java` so local Managed serve iterations reuse incremental builds and caches automatically.
- Fail fast in `resolveManagedLocalRuntime` when invoked from a TypeScript source entry (`index.ts`).

### Non-Goals

- Do not require JDK 21 or Maven 3.8.9+ for default `npm run build`, `--cli-only`, or pure-JS CI jobs.
- Do not duplicate `npm run dev:managed-local`'s Java auto-discovery, `-Pmanaged-local-aot` build, or runtime staging launcher.
- Do not introduce a new build orchestrator (Turborepo, Nx, Bazel) or write dev cache metadata inside `dist/`.

## Proposed Solution

### 1. Incremental Compilation Plumbing

- **`scripts/generate-git-commit-info.js`**: Writes `packages/cli/src/generated/git-commit.ts` only when its content changes so `tsc --build` mtime checks stay valid across repeated builds on the same commit.
- **`scripts/build_package.js`**: Preserves clean full rebuilds by default. When `QWEN_INCREMENTAL_BUILD=1` is set, `tsconfig.tsbuildinfo` (root or `dist/tsconfig.tsbuildinfo`) exists, the empty `dist/.last_build` completion marker exists, `.qwen/cache/build-package/<package>.json` carries a readable manifest whose recorded outputs all still exist on disk, and every package-local source listed in `tsconfig.tsbuildinfo` still exists (falling back to a clean rebuild on any missing output, deleted/renamed source, or malformed manifest so no orphan outputs remain in `dist/`), it removes `dist/.last_build` before emitting, streams incremental `tsc --build` with a rolling TS5055/TS6305 detector (no fixed-size output buffer), retries via clean rebuild on `TS5055`/`TS6305`, writes the refreshed output manifest under `.qwen/cache/build-package/` after `copy_files.js` succeeds, and writes `dist/.last_build` last as the completion marker.
- **`scripts/copy_files.js`**: Prunes stale copied `.md`/`.json`/`.sb` files from `dist/` whose source no longer exists (and re-syncs the `cli` examples and `serve` locales directories) so incremental builds do not keep deleted non-TypeScript assets.
- **`scripts/copy_bundle_assets.js` / `scripts/prepare-package.js`**: Wipes and re-copies `dist/examples` and `dist/locales` inside the source-exists branches so the bundle-time and release-time resync cannot retain stale example/locale files, while missing source directories still warn and skip without wiping existing destinations.

### 2. Managed Build Orchestration (`scripts/managed-build.js` + `scripts/build.js`)

`scripts/build.js` remains single-file self-contained for default, `--cli-only`, and `--preflight` runs, dynamically importing `./managed-build.js` only when Managed flags are present:

- **`npm run build:managed` (`node scripts/build.js --managed`)**:
  1. **OpenAPI sync**: Hashes `packages/managed-agent-server/contracts/src/main/resources/openapi/managed-agent-public-api.openapi.json`, the OpenAPI generator script `packages/web-shell/scripts/generate-managed-agent-api.mjs`, and the global build-input digest, then runs `npm run generate:managed-agent-api --workspace=packages/web-shell` to refresh `packages/web-shell/client/components/managed/generated/managed-agent-api.ts` only when inputs changed or the generated file is missing/modified.
  2. **Minimal TS dependency closure with composite upstream digest caching**:
     - Global build-input closure: root `package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `tsconfig.json`, `.npmrc`, `.pnpmfile.mjs`, plus shared build recipes (`scripts/build.js`, `scripts/managed-build.js`, `scripts/build_package.js`, `scripts/copy_files.js`, `patches/**`, `esbuild.config.js`) are mixed into every stage key and the bundle composite, and `MANAGED_BUILD_STAMPS_VERSION` invalidates legacy stamps on format changes.
     - Cached heavy prerequisites: `@qwen-code/browser-use` and (unless `--no-bundle`) `@qwen-code/generated-ui`.
     - Fast incremental TS workspaces (`@qwen-code/network-policy`, `@qwen-code/acp-protocol`, `@qwen-code/audio-capture`, `@qwen-code/worker-gateway`, and the 12 built-in channel packages, preserving `scripts/vitest-global-setup.js` prerequisites for `packages/cli` and `packages/serve`).
     - Digest-cached, composite-upstream-keyed incremental builds (`QWEN_INCREMENTAL_BUILD=1` unless `--force` or output integrity recovery is triggered) for `@qwen-code/qwen-code-core`, `@qwen-code/settings`, `@qwen-code/acp-bridge`, `@qwen-code/sdk-protocol` (including shared `packages/sdk-typescript/src/daemon/types.ts`), `@qwen-code/sdk`, `@qwen-code/web-shell` (skipped under `--no-web`; `QWEN_SKIP_NOTICE_GENERATION=1` avoids dirtying tracked `NOTICES.txt`), `@qwen-code/web-templates` (unified cache key over `packages/web-templates` and `packages/web-shell/dist/transcript.js`; under `--no-web`, builds minimal `vite --mode transcript` only when `dist/transcript.js` is absent or `--force`, skips rebuilding `web-shell` once `dist/transcript.js` exists, and still refreshes `web-templates` whenever `packages/web-templates` or `dist/transcript.js` changes), `@qwen-code/serve`, and `@qwen-code/qwen-code` (`packages/cli`).
     - `sdk-protocol`, `sdk`, and `web-shell` parse production imports with the TypeScript compiler AST (`ts.createSourceFile`, so comments/strings/regex literals cannot spoof imports), map `@qwen-code/qwen-code-core` specifiers through `packages/core/package.json` `exports`, and walk the transitive `.js` runtime import closure of seeded core modules (without walking `.d.ts` type graphs), so transitive runtime edits (such as `auth-type.ts` or `runtimeModelPrefix.ts`) invalidate downstream bundles while unrelated edits in `packages/core/src/` still skip frontend rebuilds. `sdk` and `web-shell` digests also include inlined workspace outputs (`packages/acp-protocol/dist`, `packages/network-policy/dist`, and `packages/browser-use/dist` for `sdk`, plus `LICENSE` for `sdk`), so editing those upstream meta-keys rebuilds the affected bundles.
     - Each cached stage clears its stamp before executing and records a fast output stat signature (ignoring `*.tsbuildinfo`/`.last_build`) on completion; a failed partial emit, interrupted build, or external `dist/` mutation automatically triggers a clean rebuild on the next run.
  3. **Conditional bundle refresh** (unless `--no-bundle`): Runs `npm run bundle` when any upstream digest, bundle script, `external-context`, `worker-gateway`, or `docs/users` input changes, the real `packages/web-shell/dist` payload digest (hashed in both web and `--no-web` modes) changes, `dist/cli.js` is missing/modified externally, or `dist/web-shell/index.html` is absent in web mode; skips bundling on Java-only or no-op reruns.
  4. **Java control plane** (unless `--no-java`):
     - Verifies Java 21 (honoring `JAVA_HOME` when it contains an executable java, else falling back to `PATH`), Maven `>= 3.8.9`, and that Maven itself executes on Java 21; `--verify-java` cannot be combined with `--no-java`.
     - Installs `packages/sdk-java/qwencode` when production inputs (excluding `src/test`) or global inputs change, the local Maven repository lacks the JAR, or the installed JAR's recorded SHA-256 differs from the current file (another checkout overwrote the shared local repository; `QWEN_MANAGED_MAVEN_REPO_LOCAL` supported).
     - Packages `server` and `server-local` executable JARs in a single reactor call (`mvn ... -pl server,server-local -am -DskipTests -Dcheckstyle.skip=true -Dspotbugs.skip=true package`, or `verify` under `--verify-java`) with host `SPRING_*` / `QWEN_MANAGED_AGENT_*` / `JAVA_TOOL_OPTIONS` variables scrubbed, tracking shared contracts under `packages/core/src/managed-runtime/contracts` as well.
- **`npm run build:managed:runtime` (`--managed --no-java --no-web`)**: Fast inner loop for Managed TS (`core` / `serve` / `cli`) + `dist/cli.js`.
- **`npm run build:managed:host` (`--managed-host`)**: Runs `npm run generate`, OpenAPI sync, and builds the exact Managed Host dependency chain (`browser-use`, `network-policy`, `acp-protocol`, `core`, `acp-bridge`, `sdk-protocol`, `sdk`, then `web-shell:build:managed-host`).

### 3. `dev:managed-local` Integration and Early Source-Entry Guard

- **`scripts/managed-local-dev.mjs`**: Replaces its `npm run build -- --cli-only` + `npm run bundle` rebuild sequence with a single `npm run build -- --managed --no-java`, reusing incremental compilation and frontend/SDK caching during local Managed serve development; its watch-path closure drops `packages/node-repl` and `packages/channels/plugin-example` (the `--cli-only` extras not built by `--managed`) so edits there cannot keep the launcher in a stale rebuild loop, while root `package.json` stays watched and is covered by the global build-input digest. After a successful delegated pass it records the newest watched-source mtime in `.qwen/managed-local-dev/js-build-stamp.json`; later decisions use that baseline instead of `dist/cli.js` mtime, so content-identical touches where the bundle is skipped still converge instead of rebuilding forever.
- **`packages/serve/src/managed-local-runtime.ts`**: Rejects `.ts`/`.tsx`/`.mts`/`.cts` CLI entry paths immediately after `realpath` in `resolveManagedLocalRuntime`, pointing developers to `npm run dev:managed-local` (or `npm run dev:managed-agent`).

## Design Decisions and Rationale

- **Composite upstream digests prevent cross-mode cache holes**: Storing upstream stage digests inside downstream composite cache keys (`acpBridge`, `settings`, `serve`, `cli`, `bundle`) ensures that running `--managed-host` after editing `core` cannot cause a subsequent `--managed --no-java --no-web` run to skip rebuilding `serve`, `cli`, or `dist/cli.js`.
- **Store dev stamps in `.qwen/cache/managed-build-stamps.json`**: Keeping dev metadata under git-ignored `.qwen/cache/` avoids contaminating release bundles (`dist/`) scanned by `scripts/prepare-package.js` and `scripts/create-standalone-package.js`.
- **Single-file `--preflight` compatibility in `scripts/build.js`**: Dynamic import of `./managed-build.js` preserves `scripts/tests/ci-build-cache.test.js`, which copies `scripts/build.js` standalone to run `--preflight`.

## Constraints and Risks

- **Partial failure persistence**: `runManagedBuild` persists stamps for completed stages even when a later stage fails so retries skip already-built heavy packages.
- **External manual rebuilds**: Pass `--force` to bypass cached stamps and run clean non-incremental rebuilds across all selected stages.

## Validation Plan and Acceptance Criteria

1. Unit tests in `scripts/tests/managed-build.test.js` covering flag validation, `scripts/build.js --managed` dispatch, Java/Maven toolchain checks with PATH fallback, env scrubbing, digest stability (`*.tsbuildinfo` / `junit.xml` ignored), TypeScript AST core import parsing (including a poisoned regex-literal fixture), cold/hot caching, global input invalidation (`package.json`, shared build scripts, `patches`), per-stage cache holes (`--no-web` payload, OpenAPI generator, shared sdk-protocol types, inline `acp-protocol`/`network-policy` outputs, `docs/users`), SDK JAR SHA-256 identity recovery, output-signature recovery, shared contract invalidation, cross-mode invalidation, `--force`, failed-stage stamp cleanup, `--managed-host`, and `--verify-java`; plus `scripts/tests/build-package-incremental.test.js` covering `scripts/build_package.js` output-manifest verification, copied-asset pruning, oversized diagnostic streaming, `TS5055` clean retry, interrupted-build marker recovery, and `scripts/tests/package-assets-resync.test.js` covering `copy_files.js` / `copy_bundle_assets.js` destination resync.
2. Existing regression suites (`scripts/tests/managed-local-dev.test.js`, `scripts/tests/managed-local-dev-hardening.test.js`, `scripts/tests/package-scripts.test.js`, `scripts/tests/ci-build-cache.test.js`, `scripts/tests/web-shell-managed-host-workflow.test.js`, `scripts/tests/package-assets.test.js`, `packages/serve/src/managed-local-runtime.test.ts`) pass.
3. Real local verification on this checkout:
   - Cold, hot, and single-file edit runs of `npm run build:managed:runtime`, `npm run build:managed`, and `npm run build:managed:host`, verifying real speedup and clean `git status`.
   - Real `npm run dev:managed-local -- --dry-run` and live `npm run dev:managed-local -- --port 0 --managed-data-dir <tmp>` confirming end-to-end startup with HTTP 200 responses and clean teardown.
   - Real `npm run dev -- serve --managed` confirming immediate fail-fast guidance.
