# Web Shell `/autofix-pr` 命令消息摘要

[English](2026-12-17-web-shell-autofix-pr-command-summary.md) | [简体中文](2026-12-17-web-shell-autofix-pr-command-summary.zh-CN.md)

## 状态

已实现（2026-12-17）。本改动属于 Watch and Fix 对话显示优化的切片 S1，已在 PR #21015 中与 S2、S3 集成。

## 问题背景

Watch and Fix 会话通过发送原始 `/autofix-pr` 命令来启动、恢复或停止监视。在 Web Shell 的对话记录中，这些用户消息会原样渲染，包含较长的 GitHub URL 与各类参数，在手机屏幕上会折成多行。当用户并行推进几十路监视时，这些命令文本占据了过多空间，而真正有语义的内容只是「对某个 PR 的一个动作」。

## 真实输入路径

已确认 transcript 中的用户消息文本就是原始 slash 命令：

1. Web Shell 输入框把非本地 slash 命令按普通 prompt 提交（`client/App.tsx`），并通过 `_meta['qwen.submittedPrompt']` 附带提交文本。
2. daemon 的 prompt admission 将其作为 `submittedPrompt` 透传，ACP 会话记录的 user turn 文本仍是原始 `promptText`（`/autofix-pr ...`）。技能展开只替换模型侧看到的 prompt，不会改写落盘的用户消息。
3. transcript block 会把该原始文本回放到 `UserMessage` 的 `content`。

自动轮次与之不同，必须保持原样：

- cron/loop 回显带有自动触发 `source`（`cron` 或 `loop`），scheduled task 运行使用计划任务包装头。
- 自动看守 tick 的 prompt 以 `Run /autofix-pr tick ...` 开头，而不是精确的 `/autofix-pr` 命令。

## 目标

1. 把已知精确的用户 `/autofix-pr` 启动、恢复、停止、状态命令渲染成紧凑的一行本地化动作 + PR。
2. 允许用户展开摘要查看原始命令文本。
3. 保留现有消息交互：复制仍复制原始命令，内联编辑仍从原始文本打开并提交原文，发送失败指示保持可见。
4. 不假称成功：摘要只陈述请求的动作（「监视并修复」「恢复监视」「停止监视」「查看监视状态」等中性表述），不带完成时态、对勾或成功状态。
5. 不误吞普通文本、未知命令形态或自动轮次。

## 范围边界

- **范围内**：
  - 纯命令解析器（`autofix-pr-command.ts`）。
  - 紧凑摘要组件与 CSS 模块（`AutofixPrCommandMessage.tsx` / `AutofixPrCommandMessage.module.css`）。
  - 五语组件专属文案（`autofix-pr-command-i18n.ts`）。
  - `UserMessage.tsx` 中的最小接线与门禁。
  - 定向单测/组件测试。
- **范围外**：
  - S2 工具结果摘要、S3 跨轮次无变化巡检聚合、S4 事件摘要、S5 需介入/结束突出。
  - 持久化或改写已存命令、模型上下文或对话历史。
  - 摘要 Web Shell 生成的状态更新或工具调用。
  - 修改 `MessageItem` 的复制/编辑行为或 transcript block 结构。

## 方案设计

### 1. 严格命令解析器

`parseAutofixPrCommand(content)` 只接受去掉首尾空白后的单行命令，且首个 token 严格为 `/autofix-pr`：

- `resume`、`stop`、`status` 子命令不带其他 token，或最多带一个 PR 目标。
- 启动命令接受可选 PR 目标，后面只能跟文档已知参数：`--once`、`--watch`、`--in-place`、`--auto-workspace`、`--autonomous`、`--audit`、`--audit-on-start`、`--no-reply`、`--no-resolve`、`--yes`，以及 `--every` 加允许的监视间隔之一（`1`、`2`、`5`、`10`、`15`、`30`、`60`）。
- PR 目标是裸数字（`42`、`#42`）或既有 `parseAutofixPrInput` 能识别的 GitHub PR URL。
- 任何自由指令文本、未知参数、重复 PR 目标、非法间隔、内部换行、句中提及或大小写变体都返回 `null`，消息保持原文本展示。

### 2. 适用性门禁

`UserMessage` 仅在以下条件全部满足时解析为命令摘要：

- 不是 scheduled task 运行，也不是自动触发来源（`cron`/`loop`）。
- 宿主未启用正文或 composer tag 自定义渲染（`renderUserMessageContent`、`parseUserMessageContent`、`renderComposerTag`、`renderComposerTagTooltip`）。
- 不是工作区代理发布的消息（无 `author`）。
- 没有附带输入标注（`inputAnnotations` 为空或未定义）。

这样可保证宿主脱敏/自定义渲染仍然优先，自动 tick 或叙述性文本沿用既有展示路径。

### 3. 单行摘要与原文展开

- 交互模式渲染紧凑头部按钮，包含本地化动作、存在 PR 目标时的 `PR #<n>` 徽标以及折叠箭头。按钮暴露 `aria-expanded`，点击展开或收起下方原始命令。
- 原文区域复用既有消息文本渲染器，保留 slash token 高亮、链接、换行与选择行为。
- 应用内文档模式渲染同样的摘要但不带操作按钮，并沿用现有文档展开开关，与自动触发卡片保持一致。
- 由 transcript 构建产物生成的独立静态 HTML 导出保留原始命令，以守住导出渲染器的 JS 体积预算。
- content 或编辑状态变化时，沿用现有展开 generation 机制将摘要重置为折叠。
- 摘要命令跳过高度溢出测量与 ResizeObserver，避免通用「显示更多」按钮与摘要折叠按钮叠加。

### 4. 复制、编辑与失败指示保留

- `MessageItem` 仍把原始 `message.content` 作为 `copyText`，因此摘要折叠时复制按钮复制的仍是精确命令原文。
- 内联编辑器的草稿仍从原始 `content` 初始化，并提交编辑后的原文。
- `sendFailed` 渲染与重试控件独立位于气泡旁，不随摘要消失，失败命令不会被显示成成功。

### 5. 五语组件专属文案

组件专属模块覆盖 `en`、`zh-CN`、`zh-TW`、`ru`、`ar`，通过 `satisfies Record<WebShellLanguage, ...>` 在编译期保证齐全，不向共享全局目录新增键。动作标签保持中性：`Watch and fix`、`Resume watch`、`Stop watch`、`Check watch status`，另有展开/收起原文的提示文案；`PR #<n>` 保持通用格式。

## 设计决策与权衡

- **解析器独立模块而非在组件里内联正则**：命令语法与拒绝规则可单独单测，`UserMessage` 接线保持很小。
- **严格拒绝自由指令文本**：`/autofix-pr 42 keep the API stable` 对技能本身是合法命令，但包含用户撰写的普通文本；退回原文本展示可避免做无法无损压缩成「动作 + PR」一行的摘要，而精确命令仍可一键展开原文。
- **中性动作措辞而非状态**：用户消息记录的是用户发送的动作，不代表 daemon 执行成功与否；成功或失败由后续消息和既有指示呈现。
- **文档模式对齐**：应用内文档 transcript 不应出现可交互按钮，并应遵循文档的展开/折叠偏好；独立静态 HTML 导出保留原始命令。

## 约束与风险

- 带自由指令文本、白名单外参数或无法解析为 PR URL/引用的目标仍按原文展示。这是为守住「已知精确命令」边界的故意取舍。
- 原文只存在于用户自己的气泡与展开内容中；摘要不会泄露当前监视或 PR 的额外状态。
- 组件专属文案会随 transcript 渲染入口进入打包产物，但体积增量极小，且不引入新的运行时依赖。

## 验证计划

1. 定向测试：
   - `autofix-pr-command.test.ts`：启动/恢复/停止/状态形态、URL、参数、空白的接受，以及普通文本、自动 tick prompt、非法间隔、未知参数、多余参数与换行的拒绝。
   - `autofix-pr-command-i18n.test.ts`：五语键一致、非英语翻译、英文中性动作标签、zh-TW 简体字门禁。
   - `AutofixPrCommandMessage.test.tsx`：单行动作 + PR 渲染、原文展开切换、slash 高亮、全部动作变体、全部五种语言、文档模式展开、自动/计划任务 prompt 排除、普通文本排除、自定义渲染/代理消息门禁、原文编辑提交、经 `MessageItem` 复制原文、跳过溢出测量。
2. 对所有改动文件运行 Prettier 检查。
3. 在 PR #21015 集成改动上运行全仓构建、类型检查、lint 与联合 Chromium E2E。

## 验收标准

- [x] 精确的用户 `/autofix-pr` 启动、恢复、停止、状态命令显示为一行本地化动作 + PR，不假称成功。
- [x] 展开后显示带既有 slash 高亮的原始命令，收起后隐藏。
- [x] 复制与内联编辑仍作用于原始命令文本。
- [x] 自动触发、scheduled task 运行、tick prompt、普通文本与非精确命令永不被摘要。
- [x] 五种语言均由组件专属文案覆盖并通过一致性测试。
