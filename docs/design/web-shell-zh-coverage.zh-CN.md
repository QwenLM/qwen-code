# Web Shell 中文覆盖补全

[English](web-shell-zh-coverage.md) | [简体中文](web-shell-zh-coverage.zh-CN.md)

状态：本变更已实现（2026-11-30），基于 `origin/main` `baf5cefce09`。早前在
`x1` 基线 `5248472ff66` 上的实现保留在本地分支
`feat/web-shell-zh-coverage-x1-base`；本版本把补全移植到 main 的分语言目录，
并扩展到 `zh-TW`。

## 问题陈述

Web Shell UI 提供四种语言（`en`、`zh-CN`、`zh-TW`、`ru`）。审计发现仍有一些
用户可见界面在 UI 语言为 `zh-CN`（以及同一批键的 `zh-TW`）时显示英文：

1. 组件中硬编码的英文 JSX 文本、`aria-label`、`title` 或模板字面量属性，
   从未调用 `t()`。
2. 目录中与英文文案完全相同、或整体缺失（查表时回退英文）的中文条目。

## 现状（审计方法与结果）

审计在 `baf5cefce09` 上用三个探针完成：

- **目录键集差异**：对 EN 表（`i18n.tsx`，5424 键）与独立的 ZH 表
  （`i18n-zh-cn.ts`，5778 键）求值。与 x1 的单体不同，main 的 ZH 不展开
  EN，因此缺失是真实缺口：3 个键在 ZH 中不存在
  （`sidebar.gitCloneJobGone`、`channels.editor.field.github.prCommentWatch`
  及其 `.description`），74 个键 EN/ZH 值相同，86 个 ZH 字符串值不含中文
  （可抓仅大小写差异的回退，如 `workflow.metric.tokens` EN "tokens" /
  ZH "Tokens"）。`zh-TW`（`i18n-zh-tw.ts`）逐键对照同一清单：克隆任务与
  PR 评论监视文案已翻译，其余缺口相同。每个候选都按消费方与各变体的既有
  术语惯例甄别。
- **设置覆盖**：`GET /workspace/settings` 下发的设置行已被既有 `settings.*`
  覆盖键覆盖，无需改动。
- **AST 扫描**：解析 `client/` 下全部生产 `.tsx`/`.ts`（排除测试与
  `e2e/`），查找英文 JSX 文本、字面量与模板属性（`aria-label`、
  `placeholder`、`title`、`alt`）以及 `new Error('…')` 字面量：87 处命中，
  其中用户可见子集与 x1 审计逐点对应。

独立文案表（`StandaloneAuth`、`RootErrorFallback`、
`conversation-search-i18n`）均已带完整中文文案。

## 目标

- 发现清单中的每个用户可见界面在 `zh-CN` 与 `zh-TW` 下显示中文。
- 英文文案保持逐字节不变（这是覆盖补全，不是文案重写）。
- 用内容级断言的测试钉住被修复的条目（含 main 的 zh-TW 简体专用字形守卫），
  防止静默回退英文的回归不被发现。

## 范围边界（保持不翻译，附理由）

- **与既有惯例一致的技术词**：MCP、API、PID、CPU、RSS、Daemon、Hooks、
  Memory、Skills（产品功能名）、Base URL、API Key、Bearer token、Shell、
  Git、Cron、`tok/s`、Esc、`/btw`、`stdio`、Streamable HTTP、macOS、
  Windows、审批模式名（`plan`、`yolo` 等）、URL/标识符示例占位符、`fork`
  智能体标签、`Juust Relax` 小游戏品牌。目录本就保留这些词（如
  `daemon.title` = "Daemon 状态"、`workspaceHooks.loading` = "正在加载
  hooks…"）。
- **模块内术语惯例**：`worktree`（`gitWorktrees.*`）、`tokens`
  （`daemon.usage.*`）、`MCP servers` / `Skills`（`extensions.manage.*`）、
  `Agent` / `Runtime`（`collab.*`）、`MCP server`（`managed.install.*`，如
  `managed.install.serverName` = "MCP server 名称"，故
  `managed.install.url` 保持不变）、凭据字段名（Bot ID、Bot Secret、
  WebSocket URL、App ID、App Secret）、`DashScope Realtime API Key`。
- **`contextUsage.tokens`（"tokens"）**：单位后缀，与 "Token 使用量" 惯例
  一致。
- **内部不变量错误**（`identity mismatch`、协议校验等）：面向开发者；UI 会
  捕获并展示已翻译的状态键。
- **`memory.lastDream`**：无生产消费方的死键。
- **Managed 会话导出 HTML**（`managed-session-export.tsx`）：独立文档生成器，
  自带英文文案体系。导出文档的本地化是独立功能（导出语言策略未定）；记为
  跟进项。
- **`ru` 部分目录策略（#13391）不变**：新键对 `ru` 回退英文，并有测试钉住。

## 提议的变更

### A. 未翻译的目录条目（仅改值，EN 不动）

zh-CN（`i18n-zh-cn.ts`）——补 3 个缺失条目，修 8 处值：

| 键                                                        | 新 zh-CN 值                                                                                                                                    |
| --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `sidebar.gitCloneJobGone`                                 | 该克隆任务已不可用，无法确认其结果。请检查工作区列表或目标是否存在，然后再尝试克隆。                                                           |
| `channels.editor.field.github.prCommentWatch`             | PR 评论监视                                                                                                                                    |
| `channels.editor.field.github.prCommentWatch.description` | 轮询绑定 PR 上同账号的会话评论与行内评审评论，并把每条新评论投递给未发布它的每个绑定会话。默认开启；关闭即禁用。需开启「投递到 PR 绑定会话」。 |
| `about.noProxy`                                           | 无代理                                                                                                                                         |
| `about.noSandbox`                                         | 无沙箱                                                                                                                                         |
| `sidebar.liveVoicePending`                                | 语音聊天                                                                                                                                       |
| `workflow.history.agents`                                 | 智能体                                                                                                                                         |
| `workflow.metric.agents`                                  | 智能体                                                                                                                                         |
| `workflow.metric.tokens`                                  | Token 数                                                                                                                                       |
| `tasks.detail.tokenCount`                                 | Token 数                                                                                                                                       |
| `goals.budget.tokens`                                     | Token 数                                                                                                                                       |

zh-TW（`i18n-zh-tw.ts`）——补 1 个缺失条目，修 6 处值，沿用该变体自身惯例
（`智慧體`、`Token 數`、`無代理`/`無沙箱`）：`goals.budget.tokens`（新增）、
`about.noProxy`、`about.noSandbox`、`workflow.history.agents`、
`workflow.metric.agents`、`workflow.metric.tokens`、
`tasks.detail.tokenCount`。克隆任务、PR 评论监视、语音聊天文案在 zh-TW
已翻译，不动。

`prCommentWatch` 的措辞沿用兄弟字段的既有术语（`prWatchEvents` = "PR 状态
监视事件"、`deliverToBoundSessions` = "投递到 PR 绑定会话"）。`i18n.test.ts`
中既有的 `goals.budget.tokens` 全串钉住把未翻译的 zh-CN 值 "Tokens" 编码为
期望；本次将其更新为新译文，钉住的目的不变（错误或缺失的翻译仍会红）。
兄弟预算行（轮数 / 活跃时长）与 ru 值（Токены）均已翻译，EN 回退才是异常。

### B. 组件硬编码字符串接入 `t()`

新增键对，加入 EN（`i18n.tsx`）、zh-CN（`i18n-zh-cn.ts`）、zh-TW
（`i18n-zh-tw.ts`）：

- `artifact.detailTitle`、`artifact.automationSnapshot`、
  `artifact.field.{type,storage,status,source,size,created,updated,tool,toolCall}`、
  `artifact.descriptionSection`、`artifact.detailsSection`、
  `artifact.locationSection`、`artifact.{automationId,schedule,timezone,nextRun}`、
  `artifact.{loading,notFound,loadingImage}`、
  `artifact.{noFileChanges,noDiff,diffUnavailable,directoryUnsupported,badge}`、
  `artifact.closeTab`（变量：`title`）、`artifact.closeTabTitle`、
  `artifact.downloadFile`（变量：`name`）、`artifact.previewTitle`（变量：
  `path`）——由 `ArtifactPanel.tsx` 与 `DocxPreview.tsx` 消费。
- `common.rightPanel`——`App.tsx` 抽屉 `DrawerTitle`（sr-only）与
  `ArtifactPanel.tsx` 面板/tablist 的 `aria-label`。
- `files.previewFailed`、`files.previewAttachmentFailed`——`App.tsx` 预览
  toast 的 `formatError` 兜底文案（EN/ZH 在 `files-messages.ts`，zh-TW
  内联在 `i18n-zh-tw.ts`）。
- `dialog.close`——`ui/dialog.tsx`：`DialogContent` 的 sr-only 关闭标签
  默认改为目录值，同时保留既有 `closeLabel` prop 覆盖；`DialogFooter`
  关闭按钮使用该键。
- `breadcrumb.label`、`breadcrumb.more`——`ui/breadcrumb.tsx`。
- `at.previousTab`、`at.nextTab`——`AtMentionPanel.tsx`。
- `composer.removeTag`（变量：`name`）、`composer.removeImage`——
  `ChatEditor.tsx`（`TopComposerTag` 新增 `useI18n`；主编辑器已有）。
- `diff.fileDiff`——`messages/tools/DiffView.tsx`（新增 `useI18n`）。

复用既有键：

- `common.loading`——`ui/spinner.tsx` 的 aria-label。Spinner 会在
  `StandaloneAuth` 中渲染于 **`I18nProvider` 之外**，默认上下文返回原始键；
  组件在查表返回键本身时保留英文字面量。
- `common.download`——ArtifactPanel 下载按钮 `title`。
- `attachment.loadingPreview`、`attachment.loadingFile`——ArtifactPanel
  HTML/Markdown/文件预览的加载态（既有已翻译键）。
- `workflow.title`——ChatEditor 工作流 chip（4 处）与 AddMenu 工作流菜单项
  （2 处）。
- `scheduledTasks.prompt`——ArtifactPanel 定时任务 "Prompt" 小节标题。
  相邻的 `Cron` 标签保持字面量（技术词，与 `scheduledTasks.cron` =
  "Cron 表达式" 一致）。

### B2. 导出渲染器体积预算

导出渲染器打包整张 i18n 表，新键使其增大：补全树实测 **2,169,180 注入 JS
字节**（比记录的 2,165,146 基线高 4,034）。按
`packages/web-templates/src/export-html/build.mjs` 的单源派生惯例，
`MEASURED_DOCUMENT_RUNTIME_BYTES` 移至该实测值并注释原因。合入 main 至
`245d03863f1`（模型默认设置行、侧栏入口开关、generated-ui 修订）后合并树
重测为 **2,169,496**（+316）；再合入至 `c1a4b414294`（键盘感知移动对话框
#18706、Responses/Gemini 多模态 #18523/#18522）重测为 **2,169,654**
（+158）；加入 Spinner 键与三语言 24 个协议取值键后，合并树重测为
**2,172,195**（+2,541）。常量跟随最新实测值，派生警告/上限为
2,172,908 / 2,173,908。

### B3. 产物时间戳按本地时间显示

详情面板此前把 daemon 的原始 ISO 8601 UTC 串逐字渲染
（`2026-08-13T06:13:59.048Z`）——是应用中唯一不做时间格式化的界面。
创建/更新时间与自动化快照的 `nextRunAt` 现在经既有 `formatTimestamp`
helper 按查看者本地时间渲染（与消息时间戳同一固定格式），原始 ISO 串保留
为值的悬停 `title` 供精确核对。无法解析的值回退为原始串。`Field` 原语新增
可选 `title` prop；`metadataField` 新增仅 `nextRunAt` 使用的 `timestamp`
标志。

### B4. 协议取值本地化与 Spinner 稳定英文名

验证轮发现两处一致性缺口：详情面板把中文标签与原始 daemon 标识混排
（`类型 link`、`存储 external_url`、`状态 available`、`来源 tool`），且
Spinner 的英文无障碍名已从原有的 `Loading` 变成共享 `common.loading` 值
`Loading...`，而 provider 外回退仍返回 `Loading`。封闭协议集合
（kind、storage、source、status）现在通过
`artifact.value.<group>.<value>` 目录键本地化，未知协议值原样透传。
英文值为原始协议 token，因此渲染英文与之前逐字节一致。Spinner 改读专用
`spinner.label` 键（英文值 `Loading`），provider 内外都恢复原名，并有测试
钉住两种挂载方式同名。parity 守卫对刻意跨语言一致的协议 token 与缩写
（HTML、Markdown、PDF、Word、Excel、PowerPoint、CSV）显式断言不变性，
而不是要求必须不同译。

### C. 受影响文件

- `packages/web-shell/client/i18n.tsx`（EN 键）
- `packages/web-shell/client/i18n-zh-cn.ts`（ZH 键 + 11 处值变更）
- `packages/web-shell/client/i18n-zh-tw.ts`（TW 键 + 7 处值变更）
- `packages/web-shell/client/i18n.test.ts`（内容钉住 + parity）
- `packages/web-shell/client/App.tsx`
- `packages/web-shell/client/components/artifacts/ArtifactPanel.tsx`
- `packages/web-shell/client/components/artifacts/DocxPreview.tsx`
- `packages/web-shell/client/components/artifacts/files-messages.ts`
- `packages/web-shell/client/components/ChatEditor.tsx`
- `packages/web-shell/client/components/composer/AddMenu.tsx`
- `packages/web-shell/client/components/AtMentionPanel.tsx`
- `packages/web-shell/client/components/messages/tools/DiffView.tsx`
- `packages/web-shell/client/components/ui/dialog.tsx`
- `packages/web-shell/client/components/ui/spinner.tsx`
- `packages/web-shell/client/components/ui/breadcrumb.tsx`
- 与改动源码同目录的组件测试。
- `packages/web-shell/client/e2e/web-shell.artifact-detail-i18n.spec.ts`
  （新增真实浏览器守卫：mock daemon 下 `en` 与 `zh-CN` 的产物详情面板文案）。
- `packages/web-templates/src/export-html/build.mjs`（实测常量 + 注释）。

## 设计决策与理由

1. **能复用就不造新键**：既有键承载同一字符串时复用。新键沿用既有按界面
   划分的命名空间。
2. **EN 文案逐字节不变**。本次只补中文值并把既有英文字符串接入 `t()`。
3. **zh-TW 随本次一起交付**：main 的 zh-TW 是完整独立目录，只补 zh-CN
   会给 zh-TW 用户留下同样缺口。值沿用该变体惯例并通过简体专用字形守卫。
4. **只在确有真实消费方时加 provider 外兜底**（StandaloneAuth 中的
   Spinner）。dialog/breadcrumb 的消费方都渲染于 provider 内。
5. **导出文档延后**，而不是悄悄做一半本地化。

## 约束

- `ru` 保持部分目录回退；不新增 ru 翻译。
- 不加新依赖；不改语言解析链。

## 验证计划

- 单测：`i18n.test.ts` 对两个变体的修复值做内容钉住，对每个新键做 parity
  （EN + zh-CN + zh-TW 均存在且互异、zh-TW 字形守卫、ru 回退 EN）；组件
  测试在 `I18nProvider language="zh-CN"` 下渲染被改界面并断言中文文案，
  已钉住的 EN 保持不变。
- `npm run build && npm run typecheck`，对每个改动的测试文件跑聚焦 vitest，
  跑 web-shell 全量套件，对 diff 跑 lint/format。
- 真实浏览器抽查：新 e2e 守卫在 mock daemon 下以 `en` 与 `zh-CN` 渲染产物
  详情面板。

## 验收标准

- 清单中所有界面在 `zh-CN` 与 `zh-TW` 下显示中文；EN 输出不变。
- 新钉住在中文值静默回退英文时失败。
- 构建、typecheck、聚焦测试、lint、format 通过。

## 开放问题 / 跟进项

- Managed 会话导出文档的本地化（需先定语言策略）。
- 语言检测缺口（`zh-HK`/`zh-MO` 浏览器标签）与 `ru` 部分目录仍是独立的
  改进方向。
- 评审跟进项（本 PR triage，非阻断）：按 Web Shell 原语约定把
  `Breadcrumb` 原语改为 `forwardRef`（既有状况，本次未动）；`Spinner` 的
  provider 外哨兵比较的是默认上下文回显的目录键，而非英文值，因此日后
  英文文案变化不会使回退误路由——保持现状。
