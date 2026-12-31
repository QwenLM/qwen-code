# Dual-Engine `@qwen-code/qwen-code-next` npm Distribution and Engine Switching

[English](qwen-code-next-npm-dual-engine.md) | [简体中文](qwen-code-next-npm-dual-engine.zh-CN.md)

- **Status**: Implemented (pending release bootstrap)
- **Date**: 2026-12-31
- **Issue**: [#23450](https://github.com/QwenLM/qwen-code/issues/23450)
- **Related PR**: [#22480](https://github.com/QwenLM/qwen-code/pull/22480)

## Problem Statement and Current State

`packages/qwen` builds the 1.x Qwen Code CLI on top of the Harness kernel (`packages/harness/{core,cli,resource}`) and `@qwen-code/serve`. While PR `#22480` introduces standalone single-file Bun AOT executables published as GitHub Prereleases and installed into `~/.qwen-next` via `install-qwen-next.sh`, npm distribution was explicitly left out of scope there.

In practice, major dogfooding and production environments depend on standard Node/npm global installation:

1. **GitHub Actions CI headless jobs** (`-p` / `--prompt` workflows such as triage, PR review, and flaky-test reruns) install Qwen Code globally into root-owned `/usr/local/bin/qwen`, and security checks reject binaries writable by the job UID.
2. **Downstream `qwen serve` and Web Shell deployments** rely on `0.x`-only server flags (`--channel`, `--managed`, standby pools, extension commands, and legacy tool names) as an immediate rollback target when validating `1.x` behavior.
3. **Local source-mode development** (`scripts/dev.js` and `scripts/daemon-dev.js`) previously launched only `packages/cli/index.ts` (`0.x`), preventing developers from debugging `1.x` `qwen serve` alongside the Vite hot-reloading `packages/web-shell` frontend without a full bundle build.

## Goals and Non-Goals

### Goals

- Publish a single unified npm package `@qwen-code/qwen-code-next` containing both the `1.x` (`next`) and `0.x` (`legacy`) Node bundles behind one `qwen` (and `qwen-next`) entry wrapper.
- Provide a unified `--engine=next|legacy` CLI flag (also `--engine next|legacy`) and `QWEN_ENGINE=next|legacy` environment variable:
  - Defaults to `next` inside `@qwen-code/qwen-code-next`.
  - Defaults to `legacy` in the standard `@qwen-code/qwen-code` `0.x` package and in `scripts/dev.js` / `scripts/daemon-dev.js` when unspecified, preserving backwards compatibility.
- Lock all spawned child processes (`--acp` session workers, `qwen daemon` background daemons, channel workers, and managed runtime workers) to the selected engine without leaking `--engine` into downstream strict flag parsers.
- Reuse existing `@qwen-code/native-*` and `@qwen-code/audio-capture` packages at the repository's current `0.x` version rather than republishing six native platform packages on every `next` beta.
- Keep `packages/harness/**` source files untouched so upstream kernel syncs remain conflict-free.

### Non-Goals

- Modifying the existing `@qwen-code/qwen-code` `0.x` release workflow (`release.yml`) or raising its `172 MiB` unpacked size gate.
- Replacing the standalone single-file Bun AOT prerelease pipeline in `#22480`.
- Mixing `1.x` and `0.x` ACP sessions inside a single running `qwen serve` daemon process (switching engines applies per CLI / daemon invocation, or by running two `qwen serve` instances on separate ports).

## Proposed Solution and Design Decisions

### 1. Entry Dispatcher and Child-Process Locking (`scripts/cli-entry.js`)

Before evaluating fast-path commands or importing either bundle, `scripts/cli-entry.js`:

1. Scans `cliArgs` before `--`, extracts `--engine=<next|legacy>` or `--engine <next|legacy>` (last flag wins; missing or invalid values fail closed with exit code `1`), and strips those tokens from `cliArgs`. `-p` and `--print` allow a selector immediately after them. Use `--prompt=--engine=legacy` to pass the selector as text.
2. Falls back to `process.env.QWEN_ENGINE` (also validated against `'next' | 'legacy'`), then defaults to `'next'` when `qwen-next.js` exists beside `cli-entry.js`, or `'legacy'` otherwise.
3. Points `cliPath` to `dist/qwen-next.js` (`next`) or `dist/cli.js` (`legacy`), skips the `0.x` managed update cache for both engines in the preview package, stamps `process.env.QWEN_ENGINE`, and splices `[cliPath, ...cliArgs]` into `process.argv` on both the POSIX/Windows execution paths and the `isInProcessFastPath()` (`serve`, `mcp`, `memory`) branch.

The dual-engine launcher sets `QWEN_CLI_ENTRY` to the selected script, which ACP, daemon and Managed workers check before `process.argv[1]`. A personal worker installed from legacy records `--engine=legacy` in its service arguments so it can restart under launchd or systemd with a fresh environment.

### 2. `1.x` Node ESM Bundle and Shared `dist/` Layout (`scripts/build-qwen-next-bundle.mjs`)

Opting in via `esbuild.config.js --with-next` or `QWEN_BUNDLE_NEXT=1` emits three Node ESM bundles alongside `0.x`'s `dist/cli.js`:

- `dist/qwen-next.js` (from `packages/qwen/src/main.ts`, `splitting: false`, `__CODE_MODE_WORKER__: '"bundled"'`, `__PDF_PROCESS__: '"bundled"'`, without defining `__QWEN_VERSION__` so `isSingleFile()` stays `false` on Node)
- `dist/codemode-worker.mjs` (from `packages/harness/core/dist/src/codemode/worker.js`)
- `dist/pdf-process.mjs` (from `packages/harness/core/dist/src/utils/pdfProcessEntry.js`)

Placing `dist/qwen-next.js` at the root of `dist/` lets both engines share `dist/web-shell/` and `dist/vendor/` without duplicating ~15 MiB of frontend assets, while `1.x`-specific runtime assets (`dist/builtin/`, `dist/pdfium/pdfium.esm.wasm`, `dist/native-modifiers/prebuilds/`) never collide with `0.x`'s `dist/bundled/` or `dist/chunks/`. Bundle-time `onLoad` replacements stamp `CLI_VERSION`, enable `pdfWasm`, rewrite `native-modifiers` lookup, resolve the PTY helper through the public module entry, and use the existing installation and version checks for native ripgrep. PDFium ships with its redistribution notices.

### 3. Local Source-Mode Switching (`scripts/dev.js`, `scripts/daemon-dev.js`)

`scripts/dev.js` and `scripts/daemon-dev.js` accept `--engine=next|legacy` and `QWEN_ENGINE`. Under `next`, `scripts/dev.js` launches `packages/qwen/src/main.ts` with `packages/qwen/tsconfig.json`, maps `@qwen-code/{core,cli,resource}` to `packages/harness/*/dist` in the generated ESM loader while preserving live TypeScript resolution for `@qwen-code/serve/*`, `@qwen-code/settings/*`, `@qwen-code/acp-protocol/*`, and `@qwen-code/acp-bridge`, and injects `tsx/dist/esm/index.mjs` into `NODE_OPTIONS` so `--acp` children spawned by `qwen serve` execute `.ts` entrypoints directly.

### 4. Manifest Generation and OIDC Release Workflow (`scripts/prepare-package.js`, `.github/workflows/release-qwen-next-npm.yml`)

`npm run prepare:package -- --next-package --package-version <version>` emits `dist/package.json` for `@qwen-code/qwen-code-next` with `bin: { qwen, "qwen-next" }`, pins `@qwen-code/native-*` and `@qwen-code/audio-capture` to `rootPackageJson.version`, adds exact-pinned `@silvia-odwyer/photon-node` and `@crosscopy/clipboard` to `optionalDependencies`, and applies a dedicated `220 MiB` unpacked size budget (`@qwen-code/qwen-code` remains at `172 MiB`). `.github/workflows/release-qwen-next-npm.yml` builds the dual-engine tarball, installs it into an isolated prefix to smoke-test both `next` and `legacy` modes, and publishes via `production-release` OIDC provenance.

The workflow pins the Managed JAR and SHA-256 from the release matching the bundled 0.x dependencies and builds Web Shell with the preview version. A retry succeeds only if both the tarball and the requested npm tag match. Legacy uses the preview package for OpenTUI and offers manual npm updates because the managed updater installs the stable package.

## Constraints, Risks, and Acceptance Criteria

- **Constraints & Risks**:
  - Because `@qwen-code/qwen-code-next` does not yet exist on npmjs, a maintainer with `@qwen-code` npm organization access must publish an initial `0.0.0` placeholder once and bind `.github/workflows/release-qwen-next-npm.yml` (`production-release` environment) under npm Trusted Publishers before running `dry_run=false`.
  - Dual-engine bundling increases `@qwen-code/qwen-code-next` unpacked tarball size by roughly the `1.x` JS + PDFium WASM payload (~25–30 MiB); `@qwen-code/qwen-code` is unaffected.
- **Validation & Acceptance Criteria**:
  - Unit and contract tests verify `cli-entry.js` routing/stripping, `dev.js` / `daemon-dev.js` engine switching, `prepare-package.js --next-package` manifest invariants, and `release-qwen-next-npm.yml` security/smoke-test contracts.
  - Installing the packed tarball globally exposes `qwen` and `qwen-next`, runs `1.x` by default, switches cleanly to `0.x` via `--engine=legacy` or `QWEN_ENGINE=legacy` without `yargs.strict()` errors, and rejects unknown `--engine` values with exit code `1`.
