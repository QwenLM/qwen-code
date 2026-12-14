# Web Shell `!` 命令结果卡片重整

[English](2026-12-14-web-shell-user-shell-card.md) | [简体中文](2026-12-14-web-shell-user-shell-card.zh-CN.md)

状态：已在 `feat/web-shell-user-shell-card` 分支实现（Web Shell `!` 命令交互
系列切片 S2）。

## 问题与基线行为

一次用户 shell 执行（`!cmd`）此前被投影成三段割裂内容：

1. 归一化器在 `user_shell_command` 时伪造一条带 `$ cmd` 的普通用户文本块。
2. 只有收到 `shell_output` 时才创建 `user_shell` 块，导致无输出命令
   （`git add .`、`touch foo`）完全没有命令/结果卡片。
3. `user_shell_result` 被归一化成一个孤立的英文 `status` 行
   （`Shell command exited with code X`），而卡片本身硬编码绿色 `✓`、忽略
   `cwd`、把输出卡在固定 `max-height: 200px` 内滚框里，也没有复制、重跑、
   编辑或在终端打开等操作。

Managed 会话把 `Timed out` / `Exit code: N` / 截断标签硬拼到输出文本头部，
没有传递结构化字段，Daemon 与 Managed 卡片无法统一展示状态。

## 目标与范围边界

### 范围内

- **协议投影（`packages/sdk-protocol`）**：`user.shell.command` 到达时立即创建
  一个 `running` 状态的 `user_shell` 块，保存 `command`、`cwd`、`startedAt`；
  流式 `user.shell.output` 增量写入同一块；新的 `user.shell.result` 事件就地
  结算该块的 `status`（`completed` / `failed` / `aborted` / `timed_out`）、
  `exitCode`、`signal`、`aborted`、`timedOut`、`completedAt` 与 `durationMs`。
  不再伪造 `$ cmd` 用户气泡，不再发送孤立状态行。
- **Bridge 元数据（`packages/acp-bridge`）**：在发布的 `user_shell_result` 数据
  中加入 `timedOut`，使守护进程超时能与手动中止区分。
- **适配器结构化字段（`packages/web-shell`）**：给 `DaemonUserShellMessage` 增加
  可选字段 `status`、`exitCode`、`aborted`、`timedOut`、`truncated`、
  `durationMs`，从 transcript 块透传；Managed 的 `user_shell` 事件也结构化传递
  这些字段，而不是拼接到 `output` 文本。
- **卡片 UI 与交互（`UserShellMessage`）**：真实状态图标与徽章（运行中显示
  spinner 与「停止」按钮；`exitCode === 0` 或旧历史兼容无 exitCode 显示绿色
  `✓`；失败显示红色 `✗` 与退出码徽章；已中止/超时显示琥珀色徽章）；头部以
  紧凑路径展示 `cwd`（完整路径放入 `title`）；输出超过阈值行数时默认折叠并
  提供展开/收起按钮，同时保留 `data-transcript-render-mode='document'` 全展开
  契约；快捷动作包含复制命令、复制输出、重新运行、回填编辑命令、失败/超时且
  可用时在终端中打开，以及运行中的取消按钮。
- **兼容性与下游消费者**：缺少 `status`/`exitCode` 的历史 `user_shell` 块仍可
  渲染；只有 `user.shell.output` 的边界事件仍能创建兼容块。核查轮次分割、消息
  删除、轨迹过滤、导出文档与反馈归属不被破坏。

### 范围外

- 输入框 `/` 与 `!` 菜单入口、shell 模式切换与能力门控（兄弟切片 S1：
  `AddMenu.tsx`、`ChatEditor.tsx`、`useComposerCore.ts`）。
- 排队中的 `!` 命令展示与 at-mention shell 处理（兄弟切片 S3：
  `QueuedPromptDisplay.tsx`、`queuedShellCommandsRef`、`useAtMentionMenu.ts`）。

## 设计决策、约束与风险

- **单块就地结算**：在命令到达时创建块，保证无输出命令也有完整卡片，后续结果
  字段不会改变行顺序。reducer 从尾部查找最新的运行中（或无状态的历史）
  `user_shell` 块进行结算，也兼容只含输出事件的重放日志。
- **向后兼容**：块与消息的 `status` 均为可选；卡片把缺失 status/exitCode 的旧
  历史视为成功（`✓`）。归一化结果事件在原始载荷提供时保留显式 `false` 布尔值
  和 `null` 退出码/信号。
- **取消路径**：`sendShellCommand` 把 AbortController 注册在
  `getShellPromptKey(sessionId)` 下；`cancelShellCommand()` 中止该 controller，
  并把中止结果转成 `{ exitCode: null, output: '', aborted: true }`，避免弹出失败
  提示。bridge 观察到响应关闭信号后中止底层执行并发布 `aborted` 结果。
- **回调接线**：MessageList/MessageItem 只新增一个可选的 `userShellActions`
  对象（`onRerunCommand`、`onEditCommand`、`onCancelCommand`、
  `onOpenTerminal`）；App 与 ManagedSessionsPage 构建稳定回调来回填或提交输入
  框。冻结的历史 transcript 视图清空 `userShellActions`。
- **文件体积纪律**：逻辑保持在现有模块内且不突破仓库棘轮（`App.tsx` 净增量
  受控，`transcript.ts` 复用现有块辅助函数），新增用例写入独立的聚焦测试文件。
- **风险**：长输出折叠可能隐藏错误；切换按钮提供明确的展开入口，document 导出
  模式始终展示完整输出。非安全 HTTP 上下文中的剪贴板失败会展示既有的复制失败
  回退提示。

## 验证计划与验收标准

1. **协议与 reducer 测试**
   （`packages/sdk-typescript/test/unit/transcript.user-shell.test.ts`）：命令创建
   运行中块；流式输出追加到同一块；结果结算
   `completed` / `failed` / `aborted` / `timed_out` 及退出码与耗时；无输出命令
   正常结算；旧的仅输出块仍兼容。
2. **适配器与 Managed 测试**
   （`packages/web-shell/client/adapters/transcriptToMessages.user-shell.test.ts`、
   `packages/web-shell/client/components/managed/managed-session-messages.test.ts`）：
   结构化字段透传；Managed 结果携带 status/exitCode/timedOut/truncated 且不再
   改写输出文本；标签变化仍会重新投影缓存结果。
3. **组件测试**（`UserShellMessage.test.tsx`、`MessageItem.user-shell.test.tsx`）：
   五种语言的状态图标/徽章、紧凑 cwd 与完整 title、折叠与 document 模式全展开、
   复制/重跑/编辑/停止/终端回调，以及结构化字段变化时的 memo 比较器刷新。
4. **取消测试**（`actions.shell-cancel.test.ts`）：取消活动 shell 请求会中止其
   signal，并以刻意中止结果 resolve。
5. **验证门禁**：完整 `npm run build && npm run typecheck`、定向 SDK / Web Shell /
   CLI 测试（含 i18n 对齐、RTL CSS、MessageList DOM、导出文档、轨迹/删除/反馈）
   以及文件体积门禁检查。
