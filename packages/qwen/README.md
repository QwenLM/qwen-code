# @qwen-code/qwen-code-next

The next Qwen Code CLI, built on the Harness kernel in `packages/harness`. It is the product layer: it chooses the open-source defaults and adds Qwen-only commands, while the agent loop, TUI, ACP and headless modes come from the kernel.

During the coexistence period the workspace is named `@qwen-code/qwen-code-next` so it does not clash with the current CLI in `packages/cli`. It is not published to npm.

## Run it

```bash
npm run build
QWEN_CONFIG_DIR=$(mktemp -d) node packages/qwen/dist/main.js
```

Use a separate `QWEN_CONFIG_DIR` for now. Settings compatibility with the 0.28 format is not in place yet, so changing settings from the new TUI can write keys that `qwen serve`, Web Shell and the VS Code extension do not read.

When pointing at an existing 0.28 config directory, `QwenSettingsService` automatically migrates supported 0.28 user-level `settings.json` keys additively in place (preserving comments and legacy keys) and adapts project-level `.qwen/settings.json` files in memory without modifying tracked repository files. Note that migration is one-way: existing Harness keys take precedence over legacy keys and later edits in one version do not sync back to the other.

Invoke `dist/main.js` directly rather than `qwen` from `node_modules/.bin`: both this package and `packages/cli` declare the `qwen` bin.

## Single-file executable

```bash
npm run build
npx tsx scripts/build-qwen-aot.ts --version 1.0.0-beta.0 --outfile /tmp/qwen
```

This compiles the CLI for the machine it runs on: darwin-arm64, or linux-x64 and linux-arm64 with glibc. The result is about 360 MB and needs neither Node nor Bun. The build takes about 4 GB of memory and downloads a pinned Bun. Unlike the CLI on Node, it reads PDF files with the built-in PDFium when Poppler is not installed.

`qwen serve` and `qwen daemon` are experimental there. Web Shell is embedded; the first start unpacks it to `~/.qwen/cache`. Managed mode (`--managed`, `--profile hosted-harness` and the `managed-runtime-*` workers) needs Node.js and is refused.

With `--notices <path>`, the script also writes the licenses of the third-party software in the executable. A bundled package without a license file fails that build until it is added to `scripts/lib/qwen-aot-notices.ts`.

Betas are released by hand as GitHub prereleases. See [how to release one](../../docs/developers/development/qwen-next-release.md), [how to install one](../../docs/users/qwen-next-beta.md), and [the design](../../docs/design/2026-12-25-qwen-next-beta.md) for the known limits.

## What differs from the kernel defaults

- Usage statistics are off unless `privacy.usageStatisticsEnabled` is set to `true`.
- Without `security.auth.selectedType`, the CLI uses the OpenAI-compatible provider auth.
- `qwen serve` and `qwen daemon` run the daemon in `packages/serve` with this CLI as its `qwen --acp` child. Opening Web Shell, creating a session, chatting, switching the approval mode and closing it work; daemon features that need other private methods do not yet. See the designs for [the commands](../../docs/design/2026-12-24-qwen-serve-command.md) and [the child](../../docs/design/2026-12-24-qwen-acp-server.md).
- `qwen serve` refuses `--experimental-lsp`, `--restore-ask-user-question`, `--openai-logging-dir`, `--experimental-paired-engines` and `--channel`. Channels listed in a workspace's `serve.channels` are reported and not started.
- `serve` and `daemon` must be the first argument: `qwen --debug serve` is refused.
- `qwen channel` explains that it is not supported yet and exits with status 1.
- The 0.x `qwen serve` can also start this CLI: set `QWEN_CLI_ENTRY` to the absolute path of `dist/main.js`.
