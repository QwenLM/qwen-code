# Dual-Engine `@qwen-code/qwen-code` (`@next` / `@beta` / `@rc`) npm Distribution and Engine Switching

[English](qwen-code-next-npm-dual-engine.md) | [简体中文](qwen-code-next-npm-dual-engine.zh-CN.md)

- **Status**: Implemented (pending npm Trusted Publisher binding for `release-qwen-next-npm.yml`)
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

- Publish dual-engine `1.x` prereleases under the existing `@qwen-code/qwen-code` npm package name (tagged `@next` / `@beta` / `@rc`, e.g. `1.0.0-beta.1` or `1.0.0-rc.1`), containing both the `1.x` (`next`) and `0.x` (`legacy`) Node bundles behind one `qwen` (and `qwen-next`) entry wrapper.
- Provide a unified `--engine=next|legacy` CLI flag (also `--engine next|legacy`) and `QWEN_ENGINE=next|legacy` environment variable:
  - Defaults to `next` inside dual-engine `@qwen-code/qwen-code` prerelease installations (detected by the presence of `qwen-next.js`).
  - Defaults to `legacy` in single-engine `0.x` `@qwen-code/qwen-code` packages and in `scripts/dev.js` / `scripts/daemon-dev.js` when unspecified, preserving backwards compatibility.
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
2. Falls back to `process.env.QWEN_ENGINE` (also validated against `'next' | 'legacy'`), then defaults to `'next'` when `qwen-next.js` exists beside `cli-entry.js`, or `'legacy'` otherwise. With no explicit selection, a `worker start` invocation stays on `'legacy'`: `next` has no personal-worker command, and a service definition saved by a published `0.x` survives an npm upgrade unchanged.
3. Points `cliPath` to `dist/qwen-next.js` (`next`) or `dist/cli.js` (`legacy`), skips the `0.x` managed update cache for both engines in the preview package, stamps `process.env.QWEN_ENGINE`, emits a one-time deprecation warning on `stderr` when falling back to `legacy` in a dual-engine install (skipping `--version`, `--help`, `--acp`, internal workers, and child processes via `QWEN_LEGACY_ENGINE_WARNED`), and splices `[cliPath, ...cliArgs]` into `process.argv` on both the POSIX/Windows execution paths and the `isInProcessFastPath()` (`serve`, `mcp`, `memory`) branch.

The dual-engine launcher sets `QWEN_CLI_ENTRY` to the selected script, which ACP, daemon and Managed workers check before `process.argv[1]`. A personal worker installed from legacy records `QWEN_ENGINE=legacy` in its launchd `EnvironmentVariables` / systemd `Environment` so it restarts under a fresh environment, while its saved argv stays `worker start`: a published `0.x` launcher rejects unknown arguments, so the selection must not travel in the argv that survives a downgrade.

### 2. `1.x` Node ESM Bundle and Shared `dist/` Layout (`scripts/build-qwen-next-bundle.mjs`)

Opting in via `esbuild.config.js --with-next` or `QWEN_BUNDLE_NEXT=1` emits three Node ESM bundles alongside `0.x`'s `dist/cli.js`:

- `dist/qwen-next.js` (from `packages/qwen/src/main.ts`, `splitting: false`, `__CODE_MODE_WORKER__: '"bundled"'`, `__PDF_PROCESS__: '"bundled"'`, without defining `__QWEN_VERSION__` so `isSingleFile()` stays `false` on Node)
- `dist/codemode-worker.mjs` (from `packages/harness/core/dist/src/codemode/worker.js`)
- `dist/pdf-process.mjs` (from `packages/harness/core/dist/src/utils/pdfProcessEntry.js`)

Placing `dist/qwen-next.js` at the root of `dist/` lets both engines share `dist/web-shell/` and `dist/vendor/` without duplicating ~15 MiB of frontend assets, while `1.x`-specific runtime assets (`dist/builtin/`, `dist/pdfium/pdfium.esm.wasm`, `dist/native-modifiers/prebuilds/`) never collide with `0.x`'s `dist/bundled/` or `dist/chunks/`. Bundle-time `onLoad` replacements stamp `CLI_VERSION`, enable `pdfWasm`, rewrite `native-modifiers` lookup, resolve the PTY helper through the public module entry, and use the existing installation and version checks for native ripgrep. PDFium ships with its redistribution notices.

### 3. Local Source-Mode Switching (`scripts/dev.js`, `scripts/daemon-dev.js`)

`scripts/dev.js` and `scripts/daemon-dev.js` accept `--engine=next|legacy` and `QWEN_ENGINE`. Under `next`, `scripts/dev.js` launches `packages/qwen/src/main.ts` with `packages/qwen/tsconfig.json`, maps `@qwen-code/{core,cli,resource}` to `packages/harness/*/dist` in the generated ESM loader while preserving live TypeScript resolution for `@qwen-code/serve/*`, `@qwen-code/settings/*`, `@qwen-code/acp-protocol/*`, and `@qwen-code/acp-bridge`, and injects `tsx/dist/esm/index.mjs` into `NODE_OPTIONS` so `--acp` children spawned by `qwen serve` execute `.ts` entrypoints directly.

### 4. Manifest Generation and OIDC Release Workflow (`scripts/prepare-package.js`, `.github/workflows/release-qwen-next-npm.yml`)

`npm run prepare:package -- --next-package --package-version <version>` keeps `dist/package.json` under `@qwen-code/qwen-code` with `bin: { qwen, "qwen-next" }`, pins `@qwen-code/native-*` and `@qwen-code/audio-capture` to `rootPackageJson.version`, adds exact-pinned `@silvia-odwyer/photon-node` and `@crosscopy/clipboard` to `optionalDependencies`, and applies a dedicated `220 MiB` unpacked size budget (single-engine `0.x` `@qwen-code/qwen-code` remains at `172 MiB`). `.github/workflows/release-qwen-next-npm.yml` restricts versions to `X.Y.Z-(beta|next|rc).N` and `npm_tag` to `next` / `beta` / `rc` (never `latest`, `preview`, or `nightly`, so ongoing `0.x` releases and `get-release-version.js` channels stay completely isolated), builds the dual-engine tarball, installs it into an isolated prefix to smoke-test both `next` and `legacy` modes, and publishes via `production-release` OIDC provenance.

The workflow pins the Managed JAR and SHA-256 from the release matching the bundled 0.x dependencies and builds Web Shell with the prerelease version. A retry succeeds only if both the tarball and the requested npm tag match. Legacy detects dual-engine installations by checking for `qwen-next.js` alongside `cli.js`, uses the installed package for OpenTUI, and offers manual npm updates because the managed updater stages only the single-engine 0.x package.

## Constraints, Risks, and Acceptance Criteria

- **Constraints & Risks**:
  - Keeping `@qwen-code/qwen-code` avoids two global packages competing for the `qwen` binary and requires no placeholder package on npmjs; before running `dry_run=false`, a maintainer with `@qwen-code` npm organization access only needs to add `.github/workflows/release-qwen-next-npm.yml` (`production-release` environment) to `@qwen-code/qwen-code`'s npm Trusted Publishers list.
  - Dual-engine bundling increases the prerelease unpacked tarball size by roughly the `1.x` JS + PDFium WASM payload (~25–30 MiB); single-engine `0.x` `@qwen-code/qwen-code` releases are unaffected.
- **Validation & Acceptance Criteria**:
  - Unit and contract tests verify `cli-entry.js` routing/stripping, `dev.js` / `daemon-dev.js` engine switching, `prepare-package.js --next-package` manifest invariants, and `release-qwen-next-npm.yml` security/smoke-test contracts.
  - Installing the packed tarball globally exposes `qwen` and `qwen-next`, runs `1.x` by default, switches cleanly to `0.x` via `--engine=legacy` or `QWEN_ENGINE=legacy` without `yargs.strict()` errors, and rejects unknown `--engine` values with exit code `1`.
