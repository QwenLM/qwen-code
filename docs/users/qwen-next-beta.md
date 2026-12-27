# Beta of the new CLI

[English](./qwen-next-beta.md) | [简体中文](./qwen-next-beta.zh-CN.md)

The next Qwen Code CLI is available as a beta, `1.0.0-beta.N`. It is one executable named `qwen`; Node.js and Bun are not needed. It installs next to the `qwen` you have and does not replace it.

Betas are published as prereleases on the [releases page](https://github.com/QwenLM/qwen-code/releases), under tags that start with `qwen-next-v`.

## Supported platforms

- macOS on Apple silicon
- Linux x64 and arm64 with glibc

Windows, Intel Macs and Linux with musl, such as Alpine, are not supported. Keep using the [stable CLI](./quickstart.md) there.

## Before you start

The beta uses the same `~/.qwen` directory as the stable CLI. Both read and write `~/.qwen/settings.json`, so a setting you change in one CLI also applies to the other. A value that the stable CLI does not know is stored under a key of its own, which only the beta reads. To keep them apart, set `QWEN_HOME` to another directory when you run the beta.

The tools have new names, such as `Bash` for `run_shell_command`. If a permission rule, a `tools.core` or `tools.exclude` entry or the matcher of a tool hook still uses an old name, the beta does not start, because the rule would no longer apply. The error lists each place as "is a 0.28 tool name", with the new name if there is one. The stable CLI accepts the new names, too, in hooks since 0.23.4, except `ScheduleWakeup` and `CodeMode`. For those, and for tools that the beta does not have, set `QWEN_HOME` as above, so that the rules of the stable CLI stay as they are.

Usage statistics are on by default, as in the stable CLI, but the beta sends them to another service. To turn them off, set `privacy.usageStatisticsEnabled` to `false` in the settings or `QWEN_USAGE_STATISTICS_ENABLED=false` in the environment. The [privacy notice](./support/tos-privacy.md#next-qwen-code-cli) lists what is sent and where.

## Install

Replace the version with the one you want:

```bash
TAG=qwen-next-v1.0.0-beta.1
curl -fsSL "https://raw.githubusercontent.com/QwenLM/qwen-code/$TAG/scripts/installation/install-qwen-next.sh" -o install-qwen-next.sh
sh install-qwen-next.sh --tag "$TAG"
~/.qwen-next/current/qwen
```

The script downloads about 160 MB, checks it against the `SHA256SUMS` of the release and starts it once before it is installed. It writes to `~/.qwen-next` only, or to the directory given with `--dir`, and does not change `PATH` or your shell profile. For a shorter command, add an alias yourself:

```bash
alias qwen-next="$HOME/.qwen-next/current/qwen"
```

To install an archive you downloaded yourself, pass its checksum:

```bash
sh install-qwen-next.sh --archive qwen-darwin-arm64.tar.gz --sha256 <checksum from SHA256SUMS>
```

## Upgrade and roll back

The beta does not update itself. Stop a running daemon first with `~/.qwen-next/current/qwen daemon stop`; otherwise it starts sessions with the other version. Then run the script with the new tag.

The version before is kept in `~/.qwen-next/previous`. This swaps the two:

```bash
sh install-qwen-next.sh --rollback
```

If a new version does not start, the script puts the old one back by itself.

## Remove

Delete `~/.qwen-next`. Do not delete `~/.qwen` if you still use the stable CLI; `~/.qwen/cache/web-shell-*` belongs to the beta and can go.

## Known limits

- Bun's ahead-of-time compilation, which the executable is built with, is still experimental.
- `qwen serve` and `qwen daemon` are experimental. The first `qwen serve` of a version unpacks about 56 MB to `~/.qwen/cache`; the files of earlier versions stay there.
- Managed mode is not available: `--managed` and `--profile hosted-harness` are refused.
- Channels are not supported.
- The native modules are unpacked to the temporary directory. If it does not allow execution, images, the clipboard and the built-in ripgrep do not work.
- On a Linux X11 desktop, `/copy` needs `xsel`.

Report problems in the [issue tracker](https://github.com/QwenLM/qwen-code/issues), with the output of `qwen --version`.
