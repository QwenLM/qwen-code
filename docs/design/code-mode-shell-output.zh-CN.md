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

## 分页读取文本

在 Code Mode 和持久 REPL 中，`read_file` 的 `output` 保留展示用的页眉和截断标记。可选字段 `rawText` 返回完整的行，并保留原有空白字符。为了让展示文本和 JSON 编码后的 `rawText` 一起满足结果大小限制，分页可能提前结束。完整原始行仍能容纳时，可以单独截断其展示副本。从偏移量 0 开始，按 `nextOffset` 续读，直到该字段消失。用 `\n` 拼接各页，空字符串也要保留。只要起始行在第一行之后，即使已读到文件末尾，该页仍会标记为 `truncated: true`。

内置读取器的字节上限足以容纳一页原始文本。自定义文件系统服务若因自身响应上限较低而截断最后一行，必须设置 `truncatedByBytes`。当 `lastLineIncomplete` 为真时，`rawText` 会排除被截断的行，以便下一页完整读取该行。若此时没有续读位置，说明本页首行超出服务的字节上限。遇到这种情况，或任一页缺少 `rawText` 时，应停止读取，避免解析不完整的内容。如果本页首行经 JSON 编码后超出原始正文分页预算，读取器会同时省略 `rawText` 和 `lastLineIncomplete`，并回退到普通的展示分页方式。

行偏移需要从文件开头扫描解析，跨多页续读可能反复读取前面的内容。REPL 的 `exec` 工具说明中的文件重组示例只适用于几页就能读完的文件。如果宿主追加的提示导致结果超出预算，可以缩短展示副本，完整保留提示和原始行。若页眉、截断标记、宿主提示和原始字段仍无法一起放入预算，则返回最终输出并省略附加字段。

## 工具覆盖范围

注册表先按会话可用性、模型可见性和代理允许名单过滤。同一工具实现提供直接列出的声明和 `tool_search` 发现的签名。JavaScript 保留原来的 `output` 及可选图片 `content`。新增业务字段为可选项。如果完整公开文本被替换，或按上文允许的方式缩短展示副本后仍无法容纳附加字段，调用方收到最终文本和 `truncated: true`。

E 表示本轮或所链接的历史测试通过打包 CLI 执行过，U 表示包内测试执行过工具或调度器，可使用测试依赖，D 表示核对过注册或声明。LSP 的 CLI 测试使用 clangd，网页测试使用本地服务端点。每项操作的证据和外部依赖限制见 PR 测试报告。

| 工具                                                                                                                                                                              | 返回值与可用条件                                                                                                                                                                      | 验证 |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| `run_shell_command`                                                                                                                                                               | 合并命令输出、退出码或信号，以及可用的后台任务 ID、日志和状态文件。                                                                                                                   | E    |
| `glob`                                                                                                                                                                            | 按展示顺序返回绝对路径，零匹配返回空数组。                                                                                                                                            | E    |
| `grep_search`                                                                                                                                                                     | ripgrep 和后备实现都返回匹配的路径、从 1 开始的行号和文本。                                                                                                                           | E    |
| `list_directory`                                                                                                                                                                  | 启用后返回本页的相对名称和目录标记。                                                                                                                                                  | E    |
| `read_file`                                                                                                                                                                       | 文本页可含 `rawText`、`lastLineIncomplete`、从 1 开始的起止行、总行数及其精确性和从 0 开始的 `nextOffset`。Notebook 提供可见单元格 ID、类型。PDF 可提供页范围与续读页。媒体传输不变。 | E    |
| `write_file`, `edit`                                                                                                                                                              | 两者均提供 created，edit 还提供替换次数和适用的审批修改或陈旧文本恢复标记，完整差异仍由界面展示。                                                                                     | U    |
| `notebook_edit`                                                                                                                                                                   | 返回的单元格 ID 可用于后续编辑。                                                                                                                                                      | U    |
| `lsp`                                                                                                                                                                             | 需要启用语言服务器。位置含 filePath 和从 1 开始的行列，符号、诊断、悬浮提示、调用层级和代码操作按请求返回。                                                                           | E/U  |
| `web_search`                                                                                                                                                                      | 需要配置搜索后端。受预算限制的答案、查询和来源区分已打开的网页与搜索候选。                                                                                                            | E    |
| `web_fetch`                                                                                                                                                                       | 按结果提供最终 URL、HTTP 状态、跨主机重定向目标或已保存的文件。                                                                                                                       | U    |
| `read_mcp_resource`                                                                                                                                                               | 公开文本分段及截断标记，沿用媒体传输和资源可见性检查。                                                                                                                                | E    |
| `image_gen`, `zoom_image`                                                                                                                                                         | 生成文件路径或裁剪、缩放尺寸，沿用图片传输和 generatedImage(result)。                                                                                                                 | U    |
| `display_image`                                                                                                                                                                   | 交互式终端显示图片，模型获得显示回执。                                                                                                                                                | U    |
| `todo_write`                                                                                                                                                                      | write_status 区分已更新、未变化、被阻止及失败，只有更新回执附带公开的 todos。                                                                                                         | U    |
| `task_create`, `task_update`, `task_list`                                                                                                                                         | 需要启用团队。创建返回 task_id，更新按情况返回 task_status 和负责人，列表包含各任务 ID。                                                                                              | E    |
| `team_create`, `team_delete`                                                                                                                                                      | 启用团队后，可在后续操作中使用实际规范化的 team_name。                                                                                                                                | E/U  |
| `team_plan_approval`, `request_shutdown`                                                                                                                                          | 回执确认决定或关闭请求的送达，目标及决定由入参指定。关闭请求工具只为带队会话注册。                                                                                                    | U    |
| `list_agents`                                                                                                                                                                     | 代理记录含 task_id 与可用性，列出会话时返回消息目标。                                                                                                                                 | U    |
| `task_stop`, `monitor`                                                                                                                                                            | 后台任务句柄和状态。monitor 的 task_id 可直接传给 task_stop。                                                                                                                         | U    |
| `cron_create`, `cron_list`, `cron_delete`                                                                                                                                         | 启用调度器时，创建返回 id，列表返回公开任务，删除确认已提交的 ID。                                                                                                                    | E    |
| `loop_wakeup`                                                                                                                                                                     | 启用调度器后，提供单次唤醒 ID、预定时间、延迟和被替换的 ID。                                                                                                                          | U    |
| `workflow`                                                                                                                                                                        | 启用工作流后，提供公开运行状态、运行 ID、脚本和日志路径，前台结果可用时一并返回。                                                                                                     | U    |
| `get_goal`, `update_goal`, `propose_goal`                                                                                                                                         | 按目标许可返回工作快照或受限的 lastGoal 摘要、提案决定或审批结果，沿用结束当前轮次的条件。                                                                                            | U    |
| `search_memory`, `manage_memory`                                                                                                                                                  | 结构化记忆模式按操作给出搜索命中与游标、读取页、分类树、写入数量及作用范围。                                                                                                          | U    |
| `artifact`, `record_artifact`, `record_source`                                                                                                                                    | 按各自服务返回发布 URL、登记的工作区定位信息和文件列表，或持久化的 sourceId。                                                                                                         | U    |
| `report_findings`                                                                                                                                                                 | 返回交给界面的发现数，调用方已持有所提交的发现。                                                                                                                                      | U    |
| `skill`, `advisor`                                                                                                                                                                | 通过 output 返回已加载的技能指令或顾问意见。顾问需要配置模型，技能遵循启用和激活条件。                                                                                                | U    |
| `list_threads`, `read_thread`, `send_message_to_thread`, `create_thread`                                                                                                          | 可信 ACP Live 会话按操作在 data 对象中返回会话 ID、会话列表或轮次页及 page.nextCursor。                                                                                               | U    |
| `capture_screen_context`                                                                                                                                                          | 可信 Live 截图带公开的 screenContext 信息，临时私有截图路径不进入回执。                                                                                                               | U    |
| `read_session`                                                                                                                                                                    | ACP 当前轮次已授权的会话引用。output 含受长度限制的不可信历史，excerptTruncated 标记截断。                                                                                            | U    |
| `omni_convert_image`                                                                                                                                                              | 启用对应 Omni 策略后，可将 outputFiles 中的转换路径交给下一个工具。                                                                                                                   | E    |
| `omni_downsample_image`, `omni_downscale_video`, `omni_downsample_audio`, `omni_extract_keyframes`, `omni_extract_audio`, `omni_clip_video`, `omni_clip_image`, `omni_clip_audio` | 启用 Omni 且向模型开放该项策略后，返回本次输出文件路径。                                                                                                                              | U    |
| `omni_transcribe_audio`, `omni_caption_image`, `omni_caption_audio`, `omni_ocr_image`, `omni_understand_video_segments`                                                           | 同样需要逐项开放给模型，所选服务将结果写入返回的文件。                                                                                                                                | U    |
| `omni_recall_media_memory`                                                                                                                                                        | 启用主动媒体记忆召回后，按授权资源句柄返回公开的条目、缺口和下一步策略操作。                                                                                                          | U    |
| `mcp__*`                                                                                                                                                                          | 面向模型的 MCP 工具保留可选 structuredContent，按已注册的输出 schema 声明字段。纯文本、纯图像服务使用通用结果。                                                                       | E    |
| `<discovered>`, `<registered>`                                                                                                                                                    | 命令发现提供入参声明与 stdout。程序注册的工具若未声明业务字段，使用 output 和可选图片。运行时名称取决于配置。                                                                         | E/D  |

`exec` 是入口。按条件注册的顶层控制工具为 `tool_search`、`agent`、`ask_user_question`、`structured_output`、`enter_plan_mode`、`exit_plan_mode`、`send_message`、`enter_worktree`、`exit_worktree`、`create_sub_session`、`autofix_pr`、`speak_to_user`、`wait_threads`。隐藏路由 `tool_call` 和旧名称 `save_memory` 没有嵌套绑定。MCP 的直接或延迟发现、会话视图、代理复制和命令发现均使用实际注册的实现。规范化名称冲突时按原名的字典序保留第一项；覆盖原工具的实现使用自己的返回契约。

Bare 和 Shell 沙箱配置注册的内置工具较少。这两个分支中，Managed 托管工具、外部执行环境或容器工具、只读 Agent Host 及由宿主提供模型的 Hosted Harness 路径均未提供本地 `exec` 入口。仅 App 可见的 MCP 工具和仅固定策略可见的 Omni 工具不进入模型绑定。

## 传递过程

Shell 分别提供进程数据和给模型的提示。核心调度器与 ACP 调度器在权限检查、钩子和输出限额生效后返回结果。输出被缩短时附上截断标记，并保留可用的恢复信息。直接调用 Shell 的客户端沿用已有回执。每条命令仍执行原有的制品登记提醒判断。

## 验证

直接解析 JSON，检查空输出和合并输出、正常退出的非零状态、拒绝或超时的调用，以及后台任务元数据。在独立和持久化两种 JavaScript 运行时中验证同一接口。
