# Diff Remember

[English](diff-remember.md) | [简体中文](diff-remember.zh-CN.md)

Diff Remember 会在模型读取或编辑过的文件于磁盘上发生变化时通知模型。该功能为 **opt-in**，默认关闭。

## 启用方式

在用户设置（`~/.qwen/settings.json`）或项目设置（`.qwen/settings.json`）中添加 `diffRemember.enabled: true`：

```json
{
  "diffRemember": {
    "enabled": true
  }
}
```

也可以在 `/settings` 中打开 **Enable Diff Remember**。修改设置后需要重启 Qwen Code。

该功能使用会话文件读取缓存，因此在 `fileReadCacheDisabled` 生效时（例如托管会话）或工具通过执行环境运行时（例如容器子智能体 `QWEN_AGENT_EXECUTION_BACKEND` / `executionBackend: container` 或 SSH 工作区）不会启用。

## 行为

Qwen Code 会跟踪 `read_file`、`read_many_files` / `@path`、`write_file`、`edit`、`notebook_edit`，以及 shell 工具中已跟踪的 `sed` 编辑。在下一次用户请求前，会将每个被跟踪文件与其快照进行比较。如果文件发生变化，Qwen Code 会在对话历史末尾追加一个 `<system-reminder>`，不修改可缓存的提示前缀。

提醒使用新文件的行号，并展示每处变更前后 `3` 行上下文：

```text
<system-reminder>
Note: /path/to/data.json changed on disk since you last read it. That's usually deliberate, so take it as the current state rather than reverting it; if the change looks wrong, say so rather than undoing it yourself — otherwise no need to call it out. Here are the relevant changes (shown with line numbers):
12	  "status": "approved"
</system-reminder>
```

发送提醒后会更新快照，因此下一轮不会重复提醒。文件读取缓存中的 stale 状态不会因此清除：模型在执行 `edit` 或 `write_file` 前仍需重新读取文件。

## 特殊情况

- **`@path` 附件**：当前提示已通过 `@path` 附加该文件时，内容已在上下文中，本轮不会重复提醒；之后的编辑仍会被检测到。
- **已删除的文件**：移除快照，并提示 `Note: <path> was deleted on disk since you last read it.`
- **大于 1 MB 的文件**：移除快照，并提示 `Note: <path> changed on disk and is larger than 1 MB. Read it again via read_file before relying on its contents.`
- **diff 超过 200 行或 8 KB**：改为提示 `Note: <path> changed on disk significantly (+N/-M lines). Read it again via read_file before relying on its contents.`
- **超出单次提示预算**：超过 `15` 个详细文件或 `20 KB` 提醒文本时，其余文件显示为 `<path> (changed on disk, diff omitted due to context budget)`。

## 限制

| 限制项                   | 值                       |
| ------------------------ | ------------------------ |
| 跟踪文件数（LRU）        | `100`                    |
| 单个跟踪文件最大大小     | `1 MB`（`1048576` 字节） |
| 每处变更的上下文行数     | `3`                      |
| 单个文件 diff 最大行数   | `200`                    |
| 单个文件 diff 最大字节数 | `8192`                   |
| 单次提示详细文件数上限   | `15`                     |
| 单次提示提醒文本字节上限 | `20480`                  |

## 其他限制

- 不会跟踪 `grep` 结果以及任意的 shell 读写（`cat`、重定向、脚本）；通过 shell 工具执行的 `sed` 编辑会被跟踪。
- 状态跟随会话文件读取缓存，在切换会话或工作目录时清空。
- 通过执行环境（容器子智能体或 SSH 工作区）执行的工具调用不会被跟踪；在这些会话中 `diffRemember.enabled` 会报告为未启用。
- 如果同时安装 `qwen-diff-reminder` 扩展，两套机制可能都会发送提醒；请只启用一个（设置 `diffRemember.enabled: false`，或禁用/移除扩展）。
- 该功能与上下文压缩（compaction）后的自动重读提醒相互独立。
