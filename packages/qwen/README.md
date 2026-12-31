# @qwen-code/qwen-code-next

The next Qwen Code CLI, built on the Harness kernel in `packages/harness`. It is the product layer: it chooses the open-source defaults and adds Qwen-only commands, while the agent loop, TUI, ACP and headless modes come from the kernel.

During the coexistence period the workspace is named `@qwen-code/qwen-code-next` so it does not clash with the current CLI in `packages/cli`. It is not published to npm.

## Run it

```bash
npm run build
QWEN_CONFIG_DIR=$(mktemp -d) node packages/qwen/dist/main.js
```

A separate `QWEN_CONFIG_DIR` keeps a trial run away from your own settings.

Settings can be shared with 0.28 (`qwen serve`, Web Shell, the VS Code extension). They stay under the 0.28 keys on disk, and `QwenSettingsService` converts them when it reads and writes. A value 0.28 cannot express is stored under the new key, which then takes precedence. New API keys go to the `env` block of the user file and are referenced from there. Startup copies nothing; it only drops new keys that repeat their 0.28 key. See the [design](../../docs/design/qwen-settings-writeback.md).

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

- `QWEN_USAGE_STATISTICS_ENABLED` overrides `privacy.usageStatisticsEnabled`, as in 0.x. See [Usage statistics](#usage-statistics).
- Without `security.auth.selectedType`, the CLI uses the OpenAI-compatible provider auth.
- `qwen serve` and `qwen daemon` run the daemon in `packages/serve` with this CLI as its `qwen --acp` child. Opening Web Shell, creating a session, chatting, switching the approval mode and closing it work; daemon features that need other private methods do not yet. See the designs for [the commands](../../docs/design/2026-12-24-qwen-serve-command.md) and [the child](../../docs/design/2026-12-24-qwen-acp-server.md).
- `qwen serve` refuses `--experimental-lsp`, `--restore-ask-user-question`, `--openai-logging-dir`, `--experimental-paired-engines` and `--channel`. Channels listed in a workspace's `serve.channels` are reported and not started.
- `serve` and `daemon` must be the first argument: `qwen --debug serve` is refused.
- `qwen channel` explains that it is not supported yet and exits with status 1.
- The 0.x `qwen serve` can also start this CLI: set `QWEN_CLI_ENTRY` to the absolute path of `dist/main.js`.

## Usage statistics

Usage statistics are on by default. Each CLI process sends one `qwen_cli_started` event to `https://api2.qoder.sh/otel/v1/logs` when it starts; `qwen --acp` sends one per process, not one per session. This is not the Alibaba Cloud RUM endpoint that the 0.x CLI uses. The [privacy notice](../../docs/users/support/tos-privacy.md#next-qwen-code-cli) lists the fields.

Any of these turns the event off:

- `QWEN_USAGE_STATISTICS_ENABLED=false` in the shell, `~/.qwen/.env` or the `.qwen/.env` of the directory you start in. It takes precedence over the setting: `true` and `1` mean on, any other value means off.
- `"privacy": { "usageStatisticsEnabled": false }` in `settings.json`.
- `QWEN_TELEMETRY_DISABLED=1` (or `true`), which wins over both.

For both variables, a value in the shell wins over the files, and an opt-out in either file wins over the other file. As in 0.x, `QWEN_USAGE_STATISTICS_ENABLED=true` in a project's `.qwen/.env` overrides the setting unless the shell or `~/.qwen/.env` opts out.

`QWEN_TELEMETRY_ENDPOINT` replaces the base URL `https://api2.qoder.sh`. Point it at a local receiver when testing. Set it in the shell or `~/.qwen/.env`; the CLI ignores it in a project's `.qwen/.env`.

`qwen --acp` reports before it knows which project a session will use. It ignores `privacy.usageStatisticsEnabled` in project settings, and reads a project's `.qwen/.env` only when started in that project's directory, and then only to opt out.

`qwen serve` and `qwen daemon` run the daemon in `packages/serve`. It uses the 0.x reporting for extension management, which goes to Alibaba Cloud RUM and follows the same variable and setting, but not `QWEN_TELEMETRY_DISABLED`.
