# Opt-in Bun AOT archives

[English](./bun-aot-preview.md) · [简体中文](./bun-aot-preview.zh-CN.md)

## Scope

The direct executable measurements in [#21268](https://github.com/QwenLM/qwen-code/issues/21268) did not cover installation, external workers or updates. Keep npm, classic Node and the OpenTUI archive unchanged. Build on the target host. Support Linux x64 and Linux arm64 (glibc). Use macOS arm64 for local qualification. Windows needs a Bun PTY implementation first.

## Layout and launch

After the existing bundle step, use the standalone packager with `--runtime bun --bun-aot` and the matching npm tarball from `npm pack @oven/bun-linux-x64@1.5.0`, `npm pack @oven/bun-linux-aarch64@1.5.0`, or `npm pack @oven/bun-darwin-aarch64@1.5.0`. Use the separate suffix `-bun-aot-preview` and manifest field `flavor: "bun-aot-preview"`. The launcher runs `lib/qwen-aot` with application arguments and keeps renderer selection independent. Keep `bun/bin/bun`, standalone JS workers, and the `lib/chunks/` graph reachable from `lib/execution-worker.js` for offline JS subprocesses; after `bun compile` succeeds, prune CLI-only chunks unreachable from external workers and replace `lib/cli.js` with a forwarding stub to `lib/qwen-aot`. Deduplicate the OpenTUI native library out of `lib/node_modules/` when `lib/opentui-assets/` is complete, and omit macOS `.sb` sandbox profiles on non-macOS targets. Even after these cuts, `lib/qwen-aot` (~287 MiB raw / ~123 MiB gzip) and `bun/bin/bun` (~152 MiB raw / ~76 MiB gzip) account for ~199 MiB (~85%) of the Linux x64 archive, setting a structural floor around ~225 MiB compressed (~538 MiB unpacked) while a separate offline Bun 1.5.0 interpreter is shipped. Resolve external workers, native modules and vendor tools relative to the installed executable. Keep the Node path for users who require an enforced V8 heap limit.

## Installation and updates

Extract into a separate prefix. Invoke its `bin/qwen` directly. Verify target, flavor, digest, version, interpreter and executable before swapping directories. Preserve the previous directory for rollback. Leave the default wrapper, shell configuration and npm install alone. Use the existing Node command to opt out.

## Acceptance and open work

Move the extracted directory, run from another working directory without global Node or Bun, exercise JS workers, PTY, Rust scanning, ripgrep, daemon sessions and cancellation. Upgrade between two builds, inject bad checksums and wrong flavors, and restore the previous version. Compare archive size, RSS and timing with the equivalent Node archive. Gate any public preview on the [qualification plan](https://github.com/QwenLM/qwen-code/issues/21268#issuecomment-7868827296), including cold pagination, long-running sessions and real-provider tasks. A manual candidate build (`.github/workflows/bun-aot-candidate.yml`, running native `ubuntu-24.04` for `linux-x64` and `ubuntu-24.04-arm` for `linux-arm64`) must not publish or gate regular releases. When publishing opt-in Linux previews via `.github/workflows/bun-aot-preview-release.yml`, use manual dispatch (`dry_run: true` and `include_arm64: false` by default) and isolated `bun-aot-preview-v<version>` tags (`--latest=false`) so existing `v*` release fanout and Aliyun OSS sync workflows are never triggered; setting `include_arm64: true` builds and qualifies `linux-arm64` on GitHub-hosted `ubuntu-24.04-arm` and bundles both archives under one verified `SHA256SUMS` in the same draft prerelease. That workflow always creates the release as a draft, since its own checks are build sanity checks; promoting that exact archive to a public prerelease stays a manual step gated on this qualification plan. Public macOS distribution also needs signing and notarization checks.
