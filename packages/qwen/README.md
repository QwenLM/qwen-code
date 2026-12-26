# @qwen-code/qwen-code-next

The next Qwen Code CLI, built on the Harness kernel in `packages/harness`. It is the product layer: it chooses the open-source defaults and adds Qwen-only commands, while the agent loop, TUI, ACP and headless modes come from the kernel.

During the coexistence period the workspace is named `@qwen-code/qwen-code-next` so it does not clash with the current CLI in `packages/cli`. It is not published yet.

## Run it

```bash
npm run build
QWEN_CONFIG_DIR=$(mktemp -d) node packages/qwen/dist/main.js
```

A separate `QWEN_CONFIG_DIR` keeps a trial run away from your own settings.

Settings can be shared with 0.28 (`qwen serve`, Web Shell, the VS Code extension). They stay under the 0.28 keys on disk, and `QwenSettingsService` converts them when it reads and writes. A value 0.28 cannot express is stored under the new key, which then takes precedence. New API keys go to the `env` block of the user file and are referenced from there. Startup copies nothing; it only drops new keys that repeat their 0.28 key. See the [design](../../docs/design/qwen-settings-writeback.md).

Invoke `dist/main.js` directly rather than `qwen` from `node_modules/.bin`: both this package and `packages/cli` declare the `qwen` bin.

## What differs from the kernel defaults

- Usage statistics are off unless `privacy.usageStatisticsEnabled` is set to `true`.
- Without `security.auth.selectedType`, the CLI uses the OpenAI-compatible provider auth.
- `qwen serve` and `qwen daemon` run the daemon in `packages/serve` with this CLI as its `qwen --acp` child. Opening Web Shell, creating a session, chatting, switching the approval mode and closing it work; daemon features that need other private methods do not yet. See the designs for [the commands](../../docs/design/2026-12-24-qwen-serve-command.md) and [the child](../../docs/design/2026-12-24-qwen-acp-server.md).
- `qwen serve` refuses `--experimental-lsp`, `--restore-ask-user-question`, `--openai-logging-dir`, `--experimental-paired-engines` and `--channel`. Channels listed in a workspace's `serve.channels` are reported and not started.
- `serve` and `daemon` must be the first argument: `qwen --debug serve` is refused.
- `qwen channel` explains that it is not supported yet and exits with status 1.
- The 0.x `qwen serve` can also start this CLI: set `QWEN_CLI_ENTRY` to the absolute path of `dist/main.js`.
