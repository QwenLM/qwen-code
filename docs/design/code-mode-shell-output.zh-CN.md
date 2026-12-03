# Code Mode 中的结构化工具结果

[English](code-mode-shell-output.md) | [简体中文](code-mode-shell-output.zh-CN.md)

## 接口

嵌套 Shell 调用的 `output` 包含进程合并输出，有退出码时通过 `exit_code` 返回。JavaScript 可以直接解析完整的 JSON 输出。空输出保持空字符串。文本解码和终端格式处理沿用 Shell 执行器的已有规则。进程正常退出时可以返回非零退出码。启动错误、超时、取消和权限拒绝仍会使调用失败。后台启动返回任务 ID 和输出文件，供后续检查。

例如，先检查退出码和截断标记，再读取命令返回的 JSON。

```js
const result = await tools.run_shell_command({
  command: 'node -p "JSON.stringify({count: 2})"',
});
if (result.exit_code === 0 && !result.truncated) {
  text(JSON.parse(result.output).count);
}
```

## 搜索和 MCP 工具

`glob` 的 `paths` 是按显示顺序返回的绝对路径数组，`truncated` 表示是否截断。无匹配时返回 `[]`。两种 `grep_search` 实现均在 `matches` 中提供完整的匹配行。每行包含绝对路径 `path`、从 1 开始的行号 `line` 和行文本 `text`。达到限制或扫描未完成时设置 `truncated`。JavaScript 可以把找到的路径直接传给读取工具。

```js
const files = await tools.glob({ pattern: '**/report.json' });
if (files.paths.length) {
  const file = await tools.read_file({ file_path: files.paths[0] });
  text(file.output);
}
```

公开 MCP 工具的结果同时提供服务端的 `structuredContent`、已有的 `output` 与图片。服务端声明了输出 schema 时，返回签名据此显示字段。直接列出工具和延迟工具搜索使用同一份签名。回执被替换或缩短后，结构化字段只能包含仍可见的数据。宿主预算不足时，搜索数组按完整条目截断；过大的 MCP 值会整体省略，并标记为截断。

## 工具覆盖范围

| 已注册工具                           | JavaScript 返回值                                                                                                    |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| Shell、Glob、Grep                    | 上述专用字段及已有文本。                                                                                             |
| 启用后的 `list_directory`            | 对本次返回的目录项提供 `entries: Array<{ name: string; isDirectory: boolean }>` 和 `truncated`。名称相对于所列目录。 |
| 公开 MCP 工具                        | 可选的 `structuredContent`、文本和可用图片。服务端也可以只返回文本或图片。                                           |
| 其余允许嵌套的内置工具及动态注册工具 | 通用成功结果包含 `callId`、`name`、`status`、`output`，以及可选的图片 `content`。失败时 Promise 会拒绝。             |

部分工具已在内部生成可组合的数据，例如 LSP 的位置、网页搜索来源、读取文件的行范围、团队任务 ID 和状态、定时任务 ID、生成图片的路径。部分 Agent 列表、目标与记忆工具已经返回 JSON 文本。这些工具继续使用通用返回类型。界面上的差异、未经裁剪的内部记录和 MCP App 的私有元数据有各自的可见性规则。

每个会话按启用的注册工具和允许名单生成签名。`exec` 是入口。以下控制工具在注册后从顶层调用：`tool_search`、`agent`、`ask_user_question`、`structured_output`、`enter_plan_mode`、`exit_plan_mode`、`send_message`、`enter_worktree`、`exit_worktree`、`create_sub_session`、`autofix_pr`、`speak_to_user`、`wait_threads`。隐藏的 `tool_call` 路由不可在 JavaScript 中调用。列目录等可选工具只在已启用时出现在声明中。

## 传递过程

Shell 分别提供进程数据和给模型的提示。核心调度器与 ACP 调度器在权限检查、钩子和输出限额生效后返回结果。输出被缩短时附上截断标记，并保留可用的恢复信息。直接调用 Shell 的客户端沿用已有回执。每条命令仍执行原有的制品登记提醒判断。

## 验证

直接解析 JSON，检查空输出和合并输出、正常退出的非零状态、拒绝或超时的调用，以及后台任务元数据。在独立和持久化两种 JavaScript 运行时中验证同一接口。
