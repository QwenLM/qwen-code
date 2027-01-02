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
  一个 `running` 状态的 `user_shell` 块，保存 `command`、`cwd`、`startedAt`
  与执行标识；流式 `user.shell.output` 增量写入同一块；新的 `user.shell.result`
  事件就地结算该块的 `status`（`completed` / `failed` / `aborted` /
  `timed_out`）、`exitCode`、`signal`、`aborted`、`timedOut`、`error`、
  `completedAt` 与 `durationMs`。不再伪造 `$ cmd` 用户气泡，不再发送孤立状态行。
- **Bridge 元数据（`packages/acp-bridge`）**：在 `user_shell_command`、输出更新
  与 `user_shell_result` 中加入稳定的 `executionId`，并发布 `timedOut`，使守护
  进程超时与并发命令都能区分。超时常量导出为 `SHELL_COMMAND_TIMEOUT_MS`，命令
  结果体也携带 `timedOut`，让守护进程超时能穿过 REST 边界。SDK 可在 shell 请求
  中发送经过校验的调用方生成执行标识；路由把它传给 bridge 上下文，bridge 在
  command/output/result 事件中复用该标识，调用方未提供时回退为随机 UUID。
- **适配器结构化字段（`packages/web-shell`）**：给 `DaemonUserShellMessage` 增加
  可选字段 `status`、`exitCode`、`signal`、`aborted`、`timedOut`、`truncated`、
  `durationMs`、`originatorClientId`、`executionId`、`error`，从 transcript 块透传；Managed 的
  `user_shell` 事件也结构化传递 status/exitCode/aborted/timedOut/truncated
  （不为 Managed 声称 duration），而不是拼接到 `output` 文本。
- **卡片 UI 与交互（`UserShellMessage`）**：真实状态图标与徽章（运行中显示
  spinner 与「停止」按钮；`exitCode === 0` 或旧历史兼容无 exitCode 显示绿色
  `✓` 并提供可访问的已完成状态；失败显示红色 `✗` 与退出码徽章；已中止/超时
  显示琥珀色徽章）；头部以紧凑路径展示 `cwd`（完整路径放入 `title`）；按行数
  或字符数限制折叠并提供展开/收起按钮，同时保留
  `data-transcript-render-mode='document'` 全展开契约；占位文案遵循文档方向；
  快捷动作包含复制命令、复制输出、不触碰输入框草稿的重新运行、保存草稿历史后
  回填编辑命令、失败/超时且可用时在终端中打开，以及仅对归属当前客户端且命令
  匹配的运行中卡片提供取消按钮。分屏面板自身没有 shell 下发路径，因此刻意不
  提供这些操作，避免把字面量 `!cmd` 发给模型。
- **兼容性与下游消费者**：缺少 `status`/`exitCode` 的历史 `user_shell` 块仍可
  渲染；没有执行标识的 `user.shell.output` 边界事件仍能创建兼容块。轨迹搜索
  索引状态（含界面显示的 `timed out` 文案）与退出码，已结算与截断 shell 块的
  变更会让 `retainedBytes` 与块估算保持一致，轨迹标签/详情渲染它们，终端事件
  投影打印命令与结果结局，
  复制 transcript 追加同样的结果行；轮次分割、消息删除、导出文档与反馈归属
  保持不变。

### 范围外

- 输入框 `/` 与 `!` 菜单入口、shell 模式切换与能力门控（兄弟切片 S1：
  `AddMenu.tsx`、`ChatEditor.tsx` 与既有 `useComposerCore.ts`；本切片仅加入
  卡片「编辑命令」所需的精简 `editShellCommand` handle 方法）。
- 排队中的 `!` 命令展示与 at-mention shell 处理（兄弟切片 S3：
  `QueuedPromptDisplay.tsx`、`queuedShellCommandsRef`、`useAtMentionMenu.ts`）。

## 设计决策、约束与风险

- **单块就地结算**：在命令到达时创建块，保证无输出命令也有完整卡片，后续结果
  字段不会改变行顺序。输出与结果事件按执行标识匹配命令；携带未知执行标识的
  输出会被丢弃而不是归到别的命令，没有标识的历史事件回退到最新的运行中（或无
  状态历史）输出块，结果结算会跳过已结算块，避免并发结果乱序时丢弃更早的运行
  中卡片。输出达到文本上限被截断时会给块标记 `truncated: true`，适配器将其
  透传到卡片。
- **向后兼容**：块与消息的 `status` 均为可选；卡片把缺失 status/exitCode 的旧
  历史视为成功（`✓`）。归一化结果事件在原始载荷提供时保留显式 `false` 布尔值
  和 `null` 退出码/信号。
- **取消路径**：`sendShellCommand` 为每个并发 shell 命令在
  `getShellPromptKey(sessionId)` 派生的独立槽键下注册 AbortController、命令
  标识与客户端生成的执行标识，活跃提示检查会扫描该会话的全部 shell 槽；
  `cancelShellCommand(command, executionId)` 在提供执行标识时精确中止该执行，
  旧卡片没有执行标识时回退为只中止第一个命令文本（trim 后）匹配的槽位，并把
  刻意中止转成 `{ exitCode: null, output: '', aborted: true, timedOut: false }`。
  卡片仅在块处于运行中且 `originatorClientId` 与当前客户端一致时提供「停止」，
  并在存在 `block.executionId` 时通过 `onCancelCommand` 透传。bridge 观察到
  响应关闭信号后中止底层执行并发布 `aborted`、`timedOut: false` 结果。
- **回调接线**：MessageList/MessageItem 只新增一个可选的 `userShellActions`
  对象（`clientId`、`onRerunCommand`、`onEditCommand`、`onCancelCommand`、
  `onOpenTerminal`）。App 的重新运行直接调用既有 shell 提交路径而不消费输入框，
  草稿与暂存附件得以保留。编辑调用 composer handle 的 `editShellCommand`：
  先把当前草稿存入 prompt 或 shell 历史桶，清空暂存的顶部标签以及暂存图片/
  附件，退出历史浏览状态，在可用时进入 shell 模式（禁用时回退为 `!command`
  前缀）并用命令替换文本，使 shell 意图由状态承载，`!` 永远不会落到标签块
  后面。ManagedSessionsPage 的重新运行直接执行 shell，编辑复用同一 handle，
  仅在终端能力与 provider 同时存在时暴露 `onOpenTerminal`，并在
  `composerVisible` 不满足时隐藏卡片操作。ChatPane 分屏面板没有 shell 下发
  路径，因此刻意省略操作；冻结的历史视图清空 `userShellActions`。
- **可访问性与展示**：完成态卡片提供视觉隐藏的本地化 Completed 文案（不只依赖
  `aria-hidden` 图标）；本地化占位文案不强制 LTR；信号详情行使用本地化的
  `shell.result.signal`；操作按钮使用前景色文字，悬停停止按钮时保留危险色；
  运行中 spinner 遵循 `prefers-reduced-motion`；单行超长输出除 12 行阈值外还
  受字符上限约束。
- **文件体积纪律**：逻辑保持在现有模块内且不突破仓库棘轮（`App.tsx` 净增量
  受控，`transcript.ts` 复用现有块辅助函数），新增用例写入独立的聚焦测试文件。
- **风险**：长输出折叠可能隐藏错误；切换按钮提供明确的展开入口，document 导出
  模式始终展示完整输出。非安全 HTTP 上下文中的剪贴板失败会展示既有的复制失败
  回退提示。

## 验证计划与验收标准

1. **协议与 reducer 测试**
   （`packages/sdk-typescript/test/unit/transcript.user-shell.test.ts`）：命令创建
   运行中块；流式输出追加到同一块；结果结算
   `completed` / `failed` / `aborted` / `timed_out` 及退出码、信号、错误与耗时；
   无输出命令正常结算；旧的仅输出块仍兼容；并发命令保留独立块，两种结果顺序都
   按执行标识正确结算，未知执行标识输出被丢弃，超限输出标记截断，终端事件/块
   文案包含命令、结局与优先级；结算、截断以及执行标识与 legacy 输出两条路径上
   迟到的首个 `eventId` 之后，`retainedBytes` 始终等于块估算值。
2. **Bridge 测试**（`packages/acp-bridge/src/executeShellCommand-timeout.test.ts`）：
   fake timer 超时在命令/输出/结果事件上发布 `timedOut: true` 与同一执行标识，
   正常完成发布 `timedOut: false`，调用方中止发布 `timedOut: false` 且
   `aborted: true`。
3. **适配器与 Managed 测试**
   （`packages/web-shell/client/adapters/transcriptToMessages.user-shell.test.ts`、
   `packages/web-shell/client/components/managed/managed-session-messages.test.ts`、
   `packages/web-shell/client/components/managed/ManagedSessionsPage.user-shell.test.tsx`）：
   结构化字段透传（含 signal/error/originator/truncated）；Managed 结果携带
   status/exitCode/timedOut/truncated 且不再改写输出文本或携带耗时；标签变化
   仍会重新投影缓存结果；composer 不可见时隐藏操作，重新运行不消耗 composer，
   编辑调用 `editShellCommand`，仅在终端能力与 provider 同时存在时提供在终端
   打开。
4. **组件与 App 测试**（`UserShellMessage.test.tsx`、
   `MessageItem.user-shell.test.tsx`、`AppUserShellActions.test.tsx`、
   `actions.shell-cancel.test.ts`、
   `useComposerCore.input-history-sync.dom.test.tsx`、
   `UserShellMessage.css.test.ts`）：五种语言的状态图标/徽章与派生状态、可访问
   的完成态、本地化信号详情、紧凑 cwd 与完整 title、按行与字符折叠、document
   模式全展开、复制/重跑/编辑/停止/终端回调及其归属与命令匹配校验、并发 shell
   取消隔离、重跑保留草稿/附件、编辑在 prompt/shell 模式下的草稿历史与暂存标签
   清理、同文本命令在 action/card/route/SDK 各层的执行标识取消测试、遍历全部
   匹配规则的悬停/减弱动效 CSS 契约，以及 ChatPane 省略操作。
5. **轨迹与复制测试**（`filterTrajectory.test.ts`、
   `TrajectoryDetail.test.tsx`、`TrajectoryPanel.test.tsx`、
   `copyTranscript.test.ts`）：user_shell 状态/退出码可被搜索，并在详情/行标签
   与复制文本中渲染。
6. **验证门禁**：完整 `npm run build && npm run typecheck`、定向 SDK / Web Shell /
   CLI 测试（含 i18n 对齐、RTL CSS、MessageList DOM、导出文档、轨迹/删除/反馈）
   以及文件体积门禁检查。
