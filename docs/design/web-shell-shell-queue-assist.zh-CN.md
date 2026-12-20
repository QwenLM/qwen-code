# Web Shell Shell 队列与路径辅助

[English](web-shell-shell-queue-assist.md) | [简体中文](web-shell-shell-queue-assist.zh-CN.md)

## 问题与目标

当 Web Shell 输入框处于 `!` Shell 模式时，有三个效率缺口让命令操作比应有的更费力：

1. 当会话仍在流式输出时提交的 Shell 命令被存进一个不可见的 ref 队列。用户只会看到一次 toast，之后既看不到排队中的命令，也无法取消或编辑它，而普通排队消息早已有可见队列和逐项操作。
2. Shell 模式下 `@` 路径补全被完全关闭，即便文件 provider 已经索引了工作区文件与目录，用户仍只能凭记忆手打路径。
3. 命令提交后，要复用历史命令只能靠方向键历史（桌面）或触控编辑行，而且输入框必须为空且没有任何可见快捷入口。

本切片补齐这三个缺口，不改动 Shell 模式的进入/退出规则、`!` 队列的 drain 顺序、Shell 输出渲染，或除 `GET /capabilities` 公布的追加 `shell` 字段之外的 daemon capability。目标如下：

- 在现有排队提示面板中展示排队中的 `!` 命令，用清晰的 Shell 徽标区分，支持单独删除以及点击回填编辑。
- 当 `shellModeRef.current` 为 true 时为 `@` 仅启用工作区文件与目录 provider，并在 CodeMirror 与触控 textarea 两端都插入纯 Shell 安全相对路径文本，而不是 AI 附件 tag。
- 当处于 Shell 模式且输入为空时，以紧凑条展示最近最多五条去重后的 Shell 历史命令；点击后把命令填回输入框并聚焦以便编辑，而不是直接执行。

## 当前状态

- `App.tsx` 把待执行的 Shell 命令放在 `queuedShellCommandsRef` 中，在流式状态回到 idle 时按 FIFO drain。运行时停止、切会话、取消以及 drain 取消都会丢弃队列并弹 toast，但队列本身没有 UI 状态。
- `QueuedPromptDisplay` 只渲染 `QueuedPrompt` 行，`ComposerStatusStack` 转发其 props，`App.tsx` 仅在 `prompts.length > 0` 或存在 live goal 时挂载。
- `useAtMentionMenu.ts` 在 `shellModeRef.current` 为 true 时让 `refresh` 直接返回 `false`。`useComposerCore.ts` 还在 Shell 模式下通过 `getTouchAtEditor` 拒绝触控 @ 菜单编辑器。
- `useComposerCore.ts` 在内部持有 `shellHistory`，`useRemoteInputHistory` 会在进入 Shell 模式时同步工作区共享 Shell 历史，但没有任何组件读取最近的 Shell 历史命令。

## 范围边界

- 范围内：`App.tsx` 的队列状态接线、`QueuedPromptDisplay` 的统一 Shell 行、`useAtMentionMenu` 的 Shell 模式 provider 过滤与路径插入、`useComposerCore` 的 Shell 历史暴露与触控 @ 菜单门控、`ChatEditor.tsx` 中历史快捷条的一处极薄挂载，以及用于按宿主平台正确加引号的 daemon capabilities 追加字段 `shell`（既有 `shellModeEnabled` capability 接线仍不在范围内）。
- 范围外：`AddMenu.tsx`、`ChatEditor.tsx` 的模式 Chip/AddMenu 布局、Shell 模式进入/退出/Backspace/全角 `!`/粘贴/`oneShotShellMode` 逻辑、daemon `shellModeEnabled` capability 接线、`packages/sdk-protocol/**`、`UserShellMessage.tsx`、`MessageItem.tsx` 与 `managed-session-messages.ts`。这些属于兄弟切片 S1 与 S2。
- 不新增后端路由；所有历史数据都来自现有本地与工作区共享的 `shellHistory`。

## 建议方案

### 可见的排队 `!` 命令

新增 `packages/web-shell/client/hooks/use-queued-shell-commands.ts`：

- `useQueuedShellCommands` 拥有一个 ref 支撑的 FIFO 列表，条目为 `{ id, command }`，并把副本发布为响应式 `queuedCommands` 状态。它暴露稳定的 `enqueue`、`takeAll`、`dropAll`、`remove` 与 `getCount` 回调，使异步 drain 代码保留同步 ref 语义，同时 UI 从状态渲染。
- `useEditQueuedShellCommand` 先确认存在已挂载的编辑器，再从队列移出命令，展开折叠的移动端输入框，把当前草稿保存到当前输入历史（prompt 或 shell），并把编辑器填成纯命令（已在 Shell 模式时）或 `!command`（其他情况），随后聚焦编辑器。它绝不提交或执行命令；编辑器缺失时队列保持不变。

`App.tsx` 用该 hook 替换 `queuedShellCommandsRef`，同时保持所有既有状态转换不变：运行时停止、逻辑会话切换（含惰性创建豁免）、取消、drain generation 取消，以及 idle 后的 FIFO drain。`QueuedPromptDisplay` 新增可选 props：`shellCommands`、`onShellCommandDelete` 与 `onShellCommandEdit`。Shell 行与普通排队 prompt 渲染在同一个容器内，用可见的 `!` 徽标与命令文本区分，并附带本地化的编辑与删除操作，其无障碍名称包含对应命令。`App.tsx` 在面板挂载条件与折叠移动端输入框的 `hasComposerDraft` 中都计入 `queuedShellCommands.length`。

### Shell 模式的 `@` 路径补全

`useAtMentionMenu.ts` 在 ref 中保留完整 provider 列表，但每次 refresh 时计算生效的 provider 视图：当 `shellModeRef.current` 为 true 时，仅内置 `files` provider 生效。Shell 模式下会从文件结果中过滤掉上传项；所有 provider 查找、回退与分类逻辑都使用过滤后的列表，因此 sessions、extensions、MCP resources 与自定义 provider 均被隐藏。

在 Shell 模式接受条目时，`useAtMentionMenu.ts` 从 `targetPath` 或条目的 `@` 插入文本中解析纯相对路径（覆盖没有 `targetPath` 的 glob 结果），仅剥离 `@` 插入文本追加的单个分隔空格以保留路径首尾空格，并直接调用 `editor.replace`，不生成 composer tag，也不调用 `prepareFileReference`。目录条目插入带尾斜杠的路径而不是进入目录；文件插入追加一个尾随空格便于继续拼命令。`packages/web-shell/client/hooks/shell-path-escape.ts` 让普通安全路径保持裸文本（`packages/web-shell/client/App.tsx`），对以 `-` 开头的路径加 `./` 前缀，并按 daemon 宿主 shell 契约给包含空格或 Shell 元字符的路径加引号：bash 使用 POSIX `'\''` 单引号转义，PowerShell 使用双写单引号，cmd.exe 使用双写双引号。对于 `cmd`，包含成对 `%VAR%` 引用的路径会被拒绝而不是加引号（菜单关闭且不替换输入），因为 `cmd.exe` 即使在双引号内也会展开 `%...%`，这也对齐 core `escapeShellArg` 的 cmd 契约。daemon 通过 `GET /capabilities` 的追加字段 `shell` 公布其命令执行器解析出的 shell（`bash`、`powershell` 或 `cmd`）；未提供该字段时（旧 daemon），Web Shell 保持 Shell 模式 `@` 路径补全关闭，沿用此前行为而不是猜测引号契约。`useComposerCore.ts` 移除了 `getTouchAtEditor` 中的 Shell 模式拒绝，并把公布的 shell 类型传入菜单，使桌面与移动端最终汇入同一接受分支。

### Shell 历史快捷条

`useComposerCore.ts` 暴露 `shellHistoryQuickItems` 与 `fillShellHistoryCommand`。快捷项通过 `useMemo` 与 `selectShellHistoryQuickCommands` 缓存（从新到旧、去空白、去重、上限五条），仅在启用并处于 Shell 模式且输入框无内容时派生。`useRemoteInputHistory` 的 `onHistoryChanged` 会递增 revision 计数，作为刷新远端同步历史的缓存失效标记；本地历史更新则在下次输入框渲染时被观察。`fillShellHistoryCommand` 复用现有 `setText` 并聚焦编辑器；经由 `saveCurrentDraftToHistory` 保存的 Shell 模式草稿会写入 shell 历史，并以 `shell` 类型记录到远端输入历史。

`packages/web-shell/client/components/composer/ShellHistoryQuickStrip.tsx` 及其 CSS Module 将最近命令渲染为桌面紧凑横向滚动胶囊，移动端触摸目标最小高度 44px。`ChatEditor.tsx` 在输入框内容区、输入行之前仅挂载一次，按 Shell 模式、空内容与非空命令列表门控，并传入本地化翻译函数。

## 设计决策与理由

- **ref 与状态放在同一个 hook：** drain 循环、切会话与取消路径依赖同步的队列快照语义。保留 ref 作为真相来源并把副本发布到状态，可避免竞态，同时让队列可见且可单独修改。
- **插入纯文本而不是 tag：** Shell 命令走 Shell 通道，不是 AI 文件引用。绕开 composer tag 创建也避免在 Shell 模式触发 `prepareFileReference` 或附件 chip。
- **在 refresh 时过滤而非构造 provider 时过滤：** 一次 composer 会话内 Shell 模式可能切换。refresh 时过滤 provider 视图列表可保留单一 provider 缓存，避免重复实例。
- **点击只填回并聚焦而不执行：** 编辑排队命令与唤回历史都是文本编辑动作。要求用户显式发送可避免误执行高危命令；编辑替换输入框文本前会先把当前草稿保存到当前输入历史。
- **对齐宿主 shell 的引号契约：** daemon 使用其解析出的平台 shell 执行 `!` 命令，因此 daemon 追加公布该 shell，客户端对齐 core 转义规则，而不是在 Windows 宿主上假设 POSIX。
- **极薄的 ChatEditor 挂载：** 所有数据选择与变更逻辑留在 composer hook 与小工具模块内，使 `ChatEditor.tsx` 与 `App.tsx` 的净增量保持在仓库文件体积棘轮范围内。

## 约束与风险

- Shell 模式路径补全只列出工作区相对路径；有意不生成绝对路径与 `~` 展开。
- 引号规则通过追加的 `shell` capability 字段对齐 daemon 公布的 shell（`bash`、`powershell` 或 `cmd`）；缺少该字段时，Web Shell 保持 Shell 模式 `@` 路径补全关闭，而不是猜测引号契约。包含成对 `%VAR%` 引用的 cmd 路径会被拒绝（菜单关闭且不插入），因为 cmd.exe 会在双引号内展开它们。以 `-` 开头的路径加 `./` 前缀，目录插入以 `/` 结尾，文件插入以一个分隔空格结尾。
- 流式期间排队的 Shell 命令仍在 idle 后按 FIFO drain；可见队列会在每批命令开始执行时清空，保持既有顺序与取消语义。
- 删除最后一条排队 Shell 命令或把它填回输入框后，队列为空时面板会隐藏；编辑回填会先把当前草稿保存到 prompt 或 shell 输入历史，再用排队命令替换输入框文本并聚焦编辑。
- 历史快捷条仅在 Shell 模式且输入为空时显示，不会干扰正在输入或已附加附件的内容；远端同步变更通过 revision 递增使其缓存快照失效。

## 验证计划

- 单元测试：`shell-path-escape.test.ts`（安全裸路径、空格、元字符、bash/PowerShell/cmd 引号、成对 `%` 的 cmd 拒绝、前导 `-` 守卫、首尾空格、目录斜杠、尾随空格）、`use-queued-shell-commands.test.tsx`（FIFO、单独移除、take/drop 计数、编辑回填前保存草稿、编辑器缺失时保留队列、Shell 模式内外编辑回填）、`QueuedPromptDisplay.shell-queue.test.tsx`（统一渲染、徽标、含命令的无障碍名称、本地化操作、空状态）、`useAtMentionMenu.shell-mode.test.tsx`（仅 files provider、上传项隐藏、裸路径/引号/cmd/glob 插入、边缘空格、目录斜杠插入、触控编辑器、缺少 shell capability 时关闭及过期接受关闭）、`ShellHistoryQuickStrip.test.tsx`（去重/顺序/上限、渲染、点击、全部语言目录）、`useComposerCore.shell-at.dom.test.tsx`（公布 shell 时触控 Shell `@` 接受、未公布时保持关闭与快捷历史回填），以及输入历史同步套件（远端 shell 同步快捷项、Shell 草稿保存、daemon 公布的 shell 引号）。
- 涉及的既有测试：`useAtMentionMenu.test.tsx` 更新为 Shell 模式仅启用 files，daemon capabilities 测试钉住公布的 `shell`，App fixture/App shell 队列测试覆盖真实排队行的删除/编辑接线；`ChatEditor`、`useComposerCore`、`i18n` 及相关 DOM 套件须保持全绿。
- 门禁：`npm run build`、`npm run typecheck`、定向 Vitest、增量 ESLint、`scripts/ts-file-size-ratchet.mjs` 以及 diff 范围的测试文件体积门禁。

## 验收标准

- 排队中的 `!` 命令与普通排队 prompt 一并可见，可单独删除并可点击回填编辑；drain 顺序、取消、切会话清理与运行时停止清理保持不变。
- 在已公布宿主 shell 的 Shell 模式下输入 `@`，只展示工作区文件/目录结果，上传项与非路径 provider 被隐藏；桌面与移动端选择文件或目录后都插入按宿主 shell 正确加引号的纯相对路径文本（目录带斜杠或文件带分隔空格、保留首尾空格、前导 `-` 守卫），不生成 AI chip；未公布 shell 时 Shell 模式 `@` 补全保持关闭。
- Shell 模式且输入为空并存在本地或共享 Shell 历史时，最多五条去重后的最近命令以可点击胶囊展示，移动端触摸目标 44px；点击仅填回并聚焦输入框，不提交。
- 所有新增用户可见文案在 EN、zh-CN、zh-TW、ru、ar 目录中齐备；两份设计文档互链且内容对齐。

## 状态与待确认事项

已在分支 `feat/web-shell-bang-queue-assist` 的本 PR 中实现。无未决设计问题；Shell 模式进入、输出渲染与 capability 门控的后续体验改进由兄弟切片 S1 与 S2 负责。
