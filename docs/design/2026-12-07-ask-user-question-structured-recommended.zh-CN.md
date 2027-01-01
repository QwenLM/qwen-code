# AskUserQuestion 结构化 `recommended` 字段与 CLI 多语言补全（P0）

[English](2026-12-07-ask-user-question-structured-recommended.md) | [简体中文](2026-12-07-ask-user-question-structured-recommended.zh-CN.md)

状态：已合入（PR #19426，提交 67b04a5e515）

## 背景与现状

1. **工具声明硬编码英文 `"(Recommended)"`。**
   `packages/core/src/tools/askUserQuestion.ts`、
   `packages/cli/src/serve/hosted-user-question.ts` 与
   `packages/harness/core/src/tools/definitions/tool-prompts/ask-user.ts`
   均字面要求模型在推荐选项的 `label` 末尾拼接 `"(Recommended)"`。在中文等非英文环境下，即使问题与选项正文已本地化，模型仍会照抄英文 `(Recommended)`。
2. **CLI 底部快捷键提示缺失 3 条翻译键。**
   Ink（`AskUserQuestionDialog.tsx`）与 OpenTUI（`dialogs-confirm.tsx`）通过 `t(...)` 渲染 4 种模式的底部提示，但其中 3 个 key（多题多选、多题单选、单题多选）在全部 10 个 CLI 语言包（`en`、`zh`、`zh-TW`、`ja`、`de`、`fr`、`ru`、`ar`、`ca`、`pt`）中完全缺失，导致 3/4 场景在非英文环境下直接回退显示英文。

## 范围

### 本期范围（P0）

- 在工具 schema、校验器、传输投影与 UI 渲染层为选项新增可选布尔字段 `recommended?: boolean`。
- 更新 `core`、`hosted`、`harness` 工具提示词：引导模型设置 `recommended: true`（不再往 `label` 末尾拼接 `"(Recommended)"`），并使用用户语言撰写问题、标题、选项标签和说明。
- 在 CLI（Ink 与 OpenTUI，覆盖全部 10 个语言包）与 Web Shell（覆盖全部 5 个语言包：`en`、`zh-CN`、`zh-TW`、`ru`、`ar`）中渲染按语言本地化的推荐标记；在 Channels（飞书固定 `（推荐）`、钉钉固定 `(Recommended)`）、SDK Markdown 渲染器及 Harness CLI / ACP（回退权限文本与 elicitation）中渲染对应表面的固定推荐标记（渠道卡片与 Harness CLI 的全量 i18n 延后至 P1/P2）。
- 端到端透传 `recommended`：涵盖 `acp-bridge`、`ChannelBase`、`sdk-typescript`（含 `DaemonPendingUserQuestion`）、导出 transcript schema、`hosted-user-question.ts`、`ManagedUserQuestions.java`、`ManagedAcpFrames.java`、OpenAPI（`ActionOption`、`WebShellActionOption`，并将 `info.version` 推进至 `1.138.0`）以及重新生成的 Web Shell 托管 API 类型。
- 在全部 10 个 CLI 语言包中补齐 3 条缺失的 AskUserQuestion 快捷键提示及本地化推荐后缀。
- 在已有真实依赖的边界内共享旧标记剥离实现：飞书与钉钉经 `channel-base`（`recommended-label.ts`）共享，Web Shell 内部由 `client/utils/recommendedLabel.ts` 供 `AskUserQuestion.tsx` 与 `askUserPermission.ts` 共用。其余渲染端保留本地副本：Web Shell 浏览器 bundle 刻意不在运行时引用 `acp-bridge`/core，SDK 与 Harness 各包之间也没有可承载同一 helper 的既有依赖，强行共享需新增跨包依赖边。

### 非本期范围（留待 P1/P2）

- Core 工具执行描述与汇总文案（`Ask user N question(s)`、`User has provided the following answers:`、`User declined to answer the questions.`）的结构化本地化。
- IM 渠道交互卡片（飞书 / 钉钉 / `ChannelBase`）与 Harness CLI `AskUserDialog` 的全量 i18n 接入。
- 非中文工具显示名补齐（CLI `ja`/`de`/`fr`/`pt` 与 Web Shell `ru`/`ar`）。

## 设计决策与不变量

### 1. 协议契约与规范化

- 选项 schema 新增可选字段 `recommended?: boolean`（原有闭世界约束 `additionalProperties: false` 保持不变）。
- 校验器（`AskUserQuestionTool.validateToolParams`、`parseAskUserQuestionParams`、`hostedQuestions`、`ManagedUserQuestions`）在 `recommended` 存在且非布尔值时直接拒绝。
- **Hosted / Managed Action 规范化（TS 与 Java 严格一致）：**
  `hostedQuestions()` 与 `ManagedUserQuestions.questionsFromInput()` 均接受模型原始输入中的 `recommended: true`、`recommended: false` 或省略该字段（与 core 工具 schema 一致），仅在存在且非布尔值时拒绝，并在规范化输出中**仅当 `recommended === true` 时输出 `"recommended": true`**（缺省或 `false` 时省略该字段）。由于已规范化/持久化后的问题载荷永远不会包含 `recommended: false`，已保存载荷校验器（`assertHostedQuestions()` 与 `ManagedUserQuestions.validateQuestions()`）有意仅接受省略该字段或值为 `true`。由此保证模型在 core 与 hosted/managed 两条输入路径都可自由传入 `recommended: false`、历史持久化载荷逐字节不变，同时保证 TS continuation 深等值检查与 Java 日志校验完全一致。
- 回答决策摘要（`hostedQuestionDecisionBytes`、`ManagedUserQuestions.decisionDigest`）仅编码 `questionId`、`optionIds` 和 `text`，不涉及选项元数据，既有摘要零变化。

### 2. 答案值不变性

- 提交回模型与运行时的答案**始终使用原始 `option.label`（或 `option.id`）**，绝不掺入 UI 渲染的本地化推荐后缀或徽章。选中态比对、多选拼接、历史回答展示以及 Harness 埋点匹配（`describeAskUserSelection`）均不受当前 UI 语言影响。

### 3. 展示去重与向后兼容

- 当 `option.recommended === true` 时，UI 仅在渲染展示文本时剥离 `option.label` 末尾冗余的推荐括号标记（如 `(Recommended)`、`(推荐)`、`（推荐）`、`(推薦)`、`（推薦）`），再渲染本地化后缀或徽章；这样即使模型同时传了 `recommended: true` 与旧式后缀，也不会出现 `PostgreSQL (Recommended) (推荐)` 的双重后缀，且不改动底层提交值。
- 当 `option.recommended` 缺省或为 `false` 时，原样展示 `option.label`，不误改旧载荷或普通文本。
- Harness 埋点（`describeAskUserSelection`）优先采用布尔类型的
  `option.recommended`（显式 `false` 不触发标签正则），未提供时回退到扩展后的多语种正则以兼容旧调用。
- Web Shell 的“问细节”侧边任务快照（`formatAskUserQuestions`）为推荐项附加语言中性标记 `[recommended]`（与现有 `[multiSelect]` 风格一致），避免侧边任务丢失主会话的推荐语义。

### 4. 工具体积预算与语言包一致性

- `AskUserQuestionTool` 的工具声明必须满足 `packages/core/src/tools/tool-surface-budget.test.ts` 的 `3,100` 字节上限。
- 全部 10 个 CLI 语言包补充以下 4 个键：
  - `'(Recommended)'`（遵循各语言在既有 `"Generate with Qwen Code (Recommended)"` 中的词形与括号规范）
  - `'↑/↓: Navigate | ←/→: Switch tabs | Space: Toggle | Enter: Confirm | Esc: Cancel'`
  - `'↑/↓: Navigate | ←/→: Switch tabs | Enter: Select | Esc: Cancel'`
  - `'↑/↓: Navigate | Space: Toggle | Enter: Confirm | Esc: Cancel'`
- 全部 5 个 Web Shell 语言包（`en`、`zh-CN`、`zh-TW`、`ru`、`ar`）补充 `'askUser.recommended'`（确保 `zh-TW` 不含简体特有字形）。

## 验收标准

1. `ask_user_question`、`HOSTED_USER_QUESTION_TOOL` 以及 Harness `AskUserQuestion` / `AskUserQuestionAsync` 均声明 `recommended?: boolean`，引导模型使用该字段而非在 `label` 末尾拼接 `"(Recommended)"`。
2. 非布尔 `recommended` 在 Core、restore 解析器、Hosted TS 与 Managed Java 均校验失败；`recommended: true` 在 TS 与 Java 间规范化输出完全一致。
3. CLI Ink、OpenTUI、Web Shell（含直连 ACP 与托管模式）、飞书、钉钉、SDK 预览/渲染器及 Harness 对话框均能正确显示推荐项，不污染提交答案值，也不产生重复推荐后缀。
4. 全部 10 个 CLI 语言包完整翻译 4 种 AskUserQuestion 快捷键提示及推荐后缀；全部 5 个 Web Shell 语言包完整翻译 `askUser.recommended`。
5. `npm run build`、`npm run typecheck`、各受影响包的定向 Vitest 测试以及 Managed Agent Java 测试（`ManagedUserQuestionsTest`、`ManagedAgentApiContractTest`、`SurfaceRegistryGateTest`、checkstyle）全部通过。
