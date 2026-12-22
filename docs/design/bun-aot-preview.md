# Opt-in Bun AOT archives

[English](./bun-aot-preview.md) · [简体中文](./bun-aot-preview.zh-CN.md)

## Scope

The direct executable measurements in [#21268](https://github.com/QwenLM/qwen-code/issues/21268) did not cover installation, external workers or updates. Keep npm, classic Node and the OpenTUI archive unchanged. Build on the target host. Start with Linux x64 glibc. Use macOS arm64 for local qualification. Windows needs a Bun PTY implementation first.

## Layout and launch

After the existing bundle step, use the standalone packager with `--runtime bun --bun-aot` and the matching npm tarball from `npm pack @oven/bun-linux-x64@1.5.0` or `npm pack @oven/bun-darwin-aarch64@1.5.0`. Use the separate suffix `-bun-aot-preview` and manifest field `flavor: "bun-aot-preview"`. The launcher runs `lib/qwen-aot` with application arguments and keeps renderer selection independent. Keep the JS bundle and `bun/bin/bun` for JS subprocesses. This costs disk space and avoids depending on a global interpreter. Resolve external workers, native modules and vendor tools relative to the installed executable. Keep the Node path for users who require an enforced V8 heap limit.

## Installation and updates

Extract into a separate prefix. Invoke its `bin/qwen` directly. Automatic update checks and `bin/qwen update` query only the isolated GitHub Releases feed for non-draft `bun-aot-preview-v<version>[-r<revision>]` releases that include both the matching `qwen-code-<target>-bun-aot-preview.tar.gz` archive and `SHA256SUMS`; they never consult npm dist-tags or Aliyun OSS (`sync-release-to-oss.yml` stays isolated to stable `v*` releases). When multiple revisions exist for the highest semver release, discovery selects the highest `-r<revision>` tag and forwards it through `qwen update`, `/update`, relaunch updates, background auto-update, and `qwen serve` daemon self-updates; explicit `--target-version` accepts either a concrete version or a full `bun-aot-preview-v<version>[-r<revision>]` tag on AOT installs. Verify target, flavor, digest, version, interpreter and executable before swapping directories. Preserve the previous directory for rollback. Leave the default wrapper, shell configuration and npm install alone. Use the existing Node command to opt out.

## Acceptance and open work

Move the extracted directory, run from another working directory without global Node or Bun, exercise JS workers, PTY, Rust scanning, ripgrep, daemon sessions and cancellation. Upgrade between two builds, inject bad checksums and wrong flavors, and restore the previous version. Compare archive size, RSS and timing with the equivalent Node archive. Gate any public preview on the [qualification plan](https://github.com/QwenLM/qwen-code/issues/21268#issuecomment-7868827296), including cold pagination, long-running sessions and real-provider tasks. A manual candidate build must not publish or gate regular releases. When publishing opt-in Linux x64 previews via `.github/workflows/bun-aot-preview-release.yml`, use manual dispatch (`dry_run: true` by default) and isolated `bun-aot-preview-v<version>` tags (`--latest=false`) so existing `v*` release fanout and Aliyun OSS sync workflows are never triggered. That workflow always creates the release as a draft, since its own checks are build sanity checks; promoting that exact archive to a public prerelease stays a manual step gated on this qualification plan. Public macOS distribution also needs signing and notarization checks.
