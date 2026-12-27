# 新 CLI 的 beta 版

[English](./qwen-next-beta.md) | [简体中文](./qwen-next-beta.zh-CN.md)

下一代 Qwen Code CLI 提供 beta 版，版本号为 `1.0.0-beta.N`。它是一个名为 `qwen` 的可执行文件，不需要 Node.js 或 Bun。它和你现有的 `qwen` 并存，不会替换后者。

beta 以 prerelease 的形式发布在 [Releases 页面](https://github.com/QwenLM/qwen-code/releases)，tag 以 `qwen-next-v` 开头。

## 支持的平台

- Apple 芯片的 macOS
- 使用 glibc 的 Linux x64 和 arm64

不支持 Windows、Intel Mac，以及 Alpine 等使用 musl 的 Linux。请在这些平台继续使用[稳定版 CLI](./quickstart.md)。

## 开始之前

beta 和稳定版共用 `~/.qwen` 目录。两者都读写 `~/.qwen/settings.json`，所以在其中一个 CLI 里改的设置，对另一个也生效。稳定版不认识的值会存到单独的键里，只有 beta 会读取。想分开使用，可以在运行 beta 时把 `QWEN_HOME` 设为另一个目录。

工具换了新名字，比如 `run_shell_command` 改为 `Bash`。如果权限规则、`tools.core` 或 `tools.exclude` 的条目，或者工具 hook 的 matcher 还在用旧名字，beta 会拒绝启动，因为这些规则不会再生效。报错会列出每一处（“is a 0.28 tool name”），有新名字的也会写明。稳定版也接受新名字（hook 从 0.23.4 开始），`ScheduleWakeup` 和 `CodeMode` 除外。遇到这两个，或者 beta 没有的工具，请像上面那样设置 `QWEN_HOME`，稳定版的规则就不用改。

和稳定版一样，beta 默认开启使用统计，但会发送到另一个服务。要关闭它，可以在设置里把 `privacy.usageStatisticsEnabled` 设为 `false`，或设置环境变量 `QWEN_USAGE_STATISTICS_ENABLED=false`。发送的内容和地址见[隐私说明](./support/tos-privacy.md#next-qwen-code-cli)。

## 安装

把版本换成你要安装的版本：

```bash
TAG=qwen-next-v1.0.0-beta.1
curl -fsSL "https://raw.githubusercontent.com/QwenLM/qwen-code/$TAG/scripts/installation/install-qwen-next.sh" -o install-qwen-next.sh
sh install-qwen-next.sh --tag "$TAG"
~/.qwen-next/current/qwen
```

脚本会下载约 160 MB，用 Release 里的 `SHA256SUMS` 校验，并在安装前先启动一次。它只写入 `~/.qwen-next`，或 `--dir` 指定的目录，不改 `PATH` 和 shell 配置。想用更短的命令，可以自己加一个别名：

```bash
alias qwen-next="$HOME/.qwen-next/current/qwen"
```

安装自己下载的压缩包时，需要提供校验值：

```bash
sh install-qwen-next.sh --archive qwen-darwin-arm64.tar.gz --sha256 <SHA256SUMS 里的校验值>
```

## 升级和回滚

beta 不会自动更新。升级前先用 `~/.qwen-next/current/qwen daemon stop` 停掉正在运行的 daemon，否则它会用另一个版本启动会话。然后用新的 tag 再运行一次脚本。

上一个版本保留在 `~/.qwen-next/previous`。下面的命令会交换两个版本：

```bash
sh install-qwen-next.sh --rollback
```

如果新版本无法启动，脚本会自动恢复旧版本。

## 卸载

删除 `~/.qwen-next`。如果还在使用稳定版，不要删除 `~/.qwen`；其中 `~/.qwen/cache/web-shell-*` 属于 beta，可以删除。

## 已知限制

- 可执行文件由 Bun 提前编译，这仍是 Bun 的实验功能。
- `qwen serve` 和 `qwen daemon` 是实验功能。每个版本第一次运行 `qwen serve` 时，会往 `~/.qwen/cache` 解压约 56 MB 文件；旧版本的文件会留在那里。
- 不支持 Managed 模式：`--managed` 和 `--profile hosted-harness` 会被拒绝。
- 不支持 channels。
- 原生模块会解压到临时目录。如果该目录不允许执行，图片、剪贴板和内置的 ripgrep 不可用。
- 在 Linux X11 桌面上，`/copy` 需要 `xsel`。

遇到问题请提交 [issue](https://github.com/QwenLM/qwen-code/issues)，并附上 `qwen --version` 的输出。
