# @qwen-code/qwen-code-next

The next Qwen Code CLI, built on the Harness kernel in `packages/harness`. It is the product layer: it chooses the open-source defaults and adds Qwen-only commands, while the agent loop, TUI, ACP and headless modes come from the kernel.

During the coexistence period the workspace is named `@qwen-code/qwen-code-next` so it does not clash with the current CLI in `packages/cli`. It is not published yet.

## Run it

```bash
npm run build
node packages/qwen/dist/main.js
```

On startup, `QwenSettingsService` automatically migrates 0.28 user-level `~/.qwen/settings.json` keys additively in place (preserving comments and legacy 0.28 keys so coexisting 0.28 hosts such as `qwen serve`, Web Shell and the VS Code extension keep working) and adapts project-level `.qwen/settings.json` files in memory without modifying tracked repository files. If you still want an isolated config directory, pass `QWEN_CONFIG_DIR=$(mktemp -d)`.

Invoke `dist/main.js` directly rather than `qwen` from `node_modules/.bin`: both this package and `packages/cli` declare the `qwen` bin.

## What differs from the kernel defaults

- Usage statistics are off unless `privacy.usageStatisticsEnabled` is set to `true`.
- Without `security.auth.selectedType`, the CLI uses the OpenAI-compatible provider auth.
- `qwen serve` and `qwen channel` explain that they are not supported yet and exit with status 1.
