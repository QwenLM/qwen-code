# Web Shell Markdown 行内批注与自定义划词快捷动作

[English](web-shell-markdown-inline-annotations.md) | [简体中文](web-shell-markdown-inline-annotations.zh-CN.md)

## 问题陈述

第一阶段（PR #22114）已为 Web Shell 右侧预览面板渲染的 Markdown 文档增加了划词浮动弹层，提供三个固定快捷动作按钮（`Remove this`、`Go deeper`、`Rephrase`）以及单段内容插入聊天输入框的能力。

功能请求 #17054 仍有两部分尚未完成：

1. **行内批注与批量提交**：用户在审阅较长的计划、规格说明或架构文档时，希望连续对多个段落保存批注、在文档中直观看到已批注的段落、随时编辑或跳转回对应段落，并一次性将全部反馈批量插入对话提交给 agent。
2. **可自定义快捷动作模板**：用户希望无需修改源码即可添加、删除、重排或重置 Markdown 划词弹层中的快捷动作按钮。

## 当前状态

- `SelectionCopyMenu`（`packages/web-shell/client/components/messages/SelectionCopyMenu.tsx`）负责聊天消息与 Markdown 预览的选区追踪、Popover 定位与复制动作。
- `MarkdownSelectionPrompt` 与 `MarkdownSelectionMenu`（`packages/web-shell/client/components/artifacts/MarkdownSelectionPrompt.tsx`）通过 `renderExtra` 扩展 `SelectionCopyMenu`，并通过 `PreviewInsertScope` 将输入框插入能力严格限定在当前活跃聊天所属工作区。
- Web Shell 浏览器作用域的本地 UI 设置（如 `builtin:arrow-key-history`、`builtin:browser-notifications`、`builtin:read-aloud`）统一保存在 `localStorage` 中，并在 **设置 → 界面** 中以浏览器作用域徽章展示，不会扩展 CLI 的 `settings.json` schema。

## 目标与范围边界

### 目标

- 在 Web Shell 右侧预览面板渲染的任意 Markdown 文档中支持保存锚定到选区的行内批注。
- 复用对话搜索已采用的 CSS Custom Highlight API（`CSS.highlights`），在不破坏 DOM 结构的前提下高亮已锚定的段落。
- 优雅处理文档编辑：文档重新渲染时自动重新锚定未变化的段落；对于已被修改或删除的段落，在批注栏中标记为 **已变更（Outdated）**，避免批注丢失或异常崩溃。
- 提供可折叠的行内批注栏（无批注时不渲染任何额外界面），支持跳转定位、行内编辑、单条插入对话、批量插入全部批注与一键清空。
- 在 Web Shell **设置 → 界面**（`builtin:markdown-selection-actions`）中允许用户自定义、添加、上下重排、删除和重置 Markdown 划词快捷动作模板。
- 保持严格的工作区隔离：跨工作区预览标签页仅保留复制能力，不提供批注保存或向当前聊天输入框插入上下文的入口。

### 非目标

- 在 CLI `settings.json`（`packages/cli/src/config/settingsSchema.ts`）中引入第三套公开 prompt 模板契约（当前已有自定义命令与 Skills）。
- 在 daemon 侧或跨设备持久化存储文档行内批注。
- 通过向渲染后的 Markdown 插入 `<mark>` 包裹节点来绘制高亮（会与 React DOM 协调冲突）。

## 拟议方案

### 1. 文本引用锚定与变更失效生命周期

`packages/web-shell/client/components/artifacts/markdown-annotations.ts` 将每条批注存储为 `MarkdownInlineNote`，包含：

- `quoteText` 与 `quoteMarkdown`
- 从渲染后的 Markdown 容器可见文本节点中捕获的最多 32 个字符的上下文 `prefix` 与 `suffix`（忽略 `[hidden]`、`[aria-hidden="true"]`、`[data-selection-copy-ignore]` 与 `button` 子树）
- `note`（用户批注内容）、`workspacePath`、`id` 与 `createdAt`

当渲染文档挂载或 `content` 更新时：

1. 每条批注基于精确 `quoteText`（含去除首尾空白回退）在可见文本节点中重新匹配，并结合 `prefix` 尾部与 `suffix` 头部重合度打分以消歧重复短语。
2. 成功锚定的 `Range` 注册到 `CSS.highlights` 的 `qwen-markdown-annotation`（普通态）和 `qwen-markdown-annotation-active`（聚焦态），在 `ArtifactPanel.module.css` 中使用语义化 `--primary` token 着色；清理时仅移除当前预览实例持有的 `Range`。
3. 在更新后的文档中无法重新匹配的批注会进入 `outdatedIds`，在批注栏显示 **已变更** 徽章，但保留原始引用内容与批注，用户仍可编辑、提交或删除。

### 2. 文档作用域与存储上限

- 批注以 `workspaceCwd + "\0" + workspacePath` 为键，工作区路径通过 `PreviewInsertScope` 向下传递，无需在 `ArtifactPanel` 中层层透传 props。
- 持久化使用 `localStorage` 键 `qwen-code-web-shell-markdown-annotations`，上限为 40 个文档、单文档 50 条批注（按最近更新时间淘汰最旧文档）；在 `localStorage` 不可用时降级为内存状态，并通过 `storage` 事件支持跨标签页同步。
- 跨工作区标签页的 `insertContext` 为 `undefined`，自动禁止跨工作区创建批注或向当前对话插入内容。

### 3. 批量插入格式

`formatMarkdownNotesBatchForComposer` 在仅有单条批注时直接复用 `formatMarkdownSelectionForComposer`，与即时插入输出完全一致；多条批注时输出统一的文件路径标题及带编号的 Markdown 引用块与指令，并在插入后清空已提交的待审批注。

### 4. 可自定义快捷动作模板

- `packages/web-shell/client/components/artifacts/markdown-selection-actions-store.ts` 将自定义快捷动作保存在 `localStorage` 键 `qwen-code-web-shell-markdown-selection-actions` 中（最多 12 项，校验非空 `label` 与 `prefix`）。
- 未自定义（存储为 `null`）时，`MarkdownSelectionPrompt` 继续通过 `useI18n()` 渲染三个多语言默认动作（`移除此段`、`展开说明`、`换种说法`）。
- `MarkdownSelectionActionsSettingsRow` 以 `builtin:markdown-selection-actions` 注册到 `settings.ts`、`settings-formatting.ts`、`settings-categories.ts`、`settings-search.ts` 与 `SettingsPageRowItem.tsx`，支持添加、上移/下移重排、删除和恢复默认。

## 设计决策与权衡

- **采用浏览器作用域设置而非修改 CLI `settings.json`**：避免在与自定义命令、Skills 并行的位置新增公开 CLI/daemon 配置契约，同时直接满足 Web Shell 的 UI 定制需求。若未来需要跨设备或仓库级共享模板，可在本地覆盖层之下叠加 daemon 配置而不破坏现有 UI 消费方。
- **采用 CSS Custom Highlight API 而非包裹 DOM 节点**：保持 `react-markdown` 的 DOM 树纯净，避免 React 协调及复制序列化问题；不支持 `CSS.highlights` 的环境会自然退化为批注栏模式而不会报错。
- **客户端 `localStorage` 存储配合变更检测**：零 daemon/协议改动即可提供多段批注审阅与文档编辑韧性；若后续需要多人协作评审文档，可在此模型之上扩展服务端存储。

## 约束与风险

- **Shadow DOM 与嵌入宿主**：`SelectionCopyMenu` 与 `MarkdownAnnotationsBar` 均通过 `ownerDocument` / `getRootNode()` 访问选区，并在批注栏标记 `data-selection-copy-ignore` 与 `data-selection-copy-gesture`，确保在批注栏内点击或编辑文本不会误触发划词弹层或污染文本锚点。
- **设置项白名单**：将 `builtin:markdown-selection-actions` 加入 `WEB_SHELL_SETTING_ITEM_IDS`，确保宿主白名单与排除列表正常工作；既有白名单仅展示显式列出的条目。
- **无障碍标签**：`SelectionCopyMenu` 增加可选 `ariaLabel`，使 Markdown 预览弹层播报 `选区操作`（`Selection actions`）而非仅播报 `复制选区`。

## 验证计划与验收标准

1. `markdown-annotations.ts` 单元测试：覆盖单节点/跨节点/元素端点选区上下文捕获、前后缀消歧重复文本、文档修改后的过期检测、`CSS.highlights` 生命周期清理、存储上限及批量格式化。
2. `markdown-selection-actions-store.ts` 与 `MarkdownSelectionActionsSettingsRow.tsx` 单元测试：覆盖添加、重排、删除、空列表降级、恢复默认以及 `settings.ts` 白名单/排除项可见性。
3. `MarkdownSelectionPrompt.test.tsx` 集成测试：覆盖弹层保存批注、批注栏展开/收起/编辑/删除/批量插入、文档更新后的已变更徽章、自定义快捷动作渲染、跨工作区隔离以及 6 语言文案完整性（`en`、`zh-CN`、`zh-TW`、`ja`、`ru`、`ar`）。
4. 运行类型检查（`tsconfig.json`、`tsconfig.e2e.json`、`tsconfig.type-tests.json`）、Prettier、Oxlint、ESLint，并在无头 Chromium 中验证构建后的 Web Shell 端到端交互。
