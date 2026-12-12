# Web Shell 发送延迟 P1：启动配置合并与乐观渲染

[English](2026-12-12-web-shell-send-p1.md) | [简体中文](2026-12-12-web-shell-send-p1.zh-CN.md)

## 问题

Welcome 页首条消息需等待 1.5–6 秒会话创建完成后才显示用户反馈。模型、推理力度
和 Plan 模式通过串行 post-create RPC 应用。带附件消息和 Managed 模式在服务端确认
前不显示乐观气泡。

## 目标

1. 将非默认模型、推理力度和 Plan 模式合并进 `POST /session`，消除串行 post-create RPC。
2. Welcome 页提交时立即渲染乐观用户消息，无需等待会话创建完成。
3. 放开带附件消息和 Managed 模式的乐观渲染。

## 范围边界

- `sessionAdapter` 宿主保持既有非乐观路径：适配器事件流缺少 `originatorClientId`，
  无法安全去重。
- Slash 命令（`/`）和 Shell 命令（`!`）排除在 Welcome 乐观渲染之外。
- PR #19998 触屏 blur 契约不变：composer commit 时序、焦点到达计数、`readOnly`
  与 `disabled` 行为均保留。
- 不支持 `session_startup_config` 能力的旧 daemon 回退到 post-create setter。

## 方案

### 启动配置合并

`sessionPreparation.ts` 在 daemon 通告 `session_startup_config` 时解析统一的
`startupConfig`（含 `modelServiceId` 和 `reasoningEffort`）。Workspace 会话在创建
请求中随 `approvalMode` 一并发送 `planMode: true`。Bridge 通过
`validateStartupPlanMode` 校验组合并在成功时报告 `planModeApplied`。daemon 确认
应用后跳过 post-create setter。

### Welcome 乐观渲染

`PendingWelcomePrompt` 状态在 `messages.length === 0` 时于 `LiveMessageList` 中
渲染用户消息。基于 token 的清理确保过期 prompt 不会清除更新的状态。当真实消息到达、
source version 变化、workspace 变化或分配的 session 与当前连接不匹配时，pending
prompt 被丢弃。Composer commit 时序不变。

### 附件乐观渲染

`appendLocalPromptMessage` 在上传开始前插入带本地文件数据的用户块。上传完成后
`syncOptimisticPromptFiles` 通过 `updateLocalUserTranscriptMessage` 用服务端
`attachmentId` 引用修补该块。上传失败保留本地数据块；明确拒绝则剥离文件数据。

### Managed 乐观渲染

`OptimisticManagedMessage` 跟踪已提交的轮次。对账优先使用 `turnId`，回退到
`afterEventId` 比较。会话切换和丢弃操作清除乐观状态。

## 设计决策

- **Token 清理**：防止旧提交的晚期失败清除更新的 pending prompt 的竞态。
- **尾部比较获取 block ID**：处理 append 返回 undefined 的 mock store，避免错误
  捕获 block ID。
- **可选 store 方法**：`updateLocalUserMessage` 在 `DaemonTranscriptStore` 上为
  可选，避免破坏现有测试 mock。
- **Standalone best-effort 保留**：无推理力度的 standalone 会话保持既有
  `modelServiceId` 路径，避免纯模型选择时的 fail-closed 行为。

## 约束

- `App.tsx` 棘轮上限：31354 行（当前 31249，余量 105）。
- `session-control-plane.ts` 上限：18383 行。
- `actions.ts` 阈值：5000 行（已提取辅助函数到 `prompt-optimistic.ts`）。

## 验证计划

- 单测：sessionPreparation (34)、actions (482)、AppPromptAdmission (114)、
  ManagedSessionsPage (268)、use-managed-chat-controller (25)、transcript (50)、
  startup-config (40)、standalone-sessions (176)。
- 真实环境 E2E：Welcome 首条消息延迟、附件乐观渲染、触屏 blur 契约通过
  Playwright WebKit 验证。

## 验收标准

- Welcome 首条消息在提交后 1 帧内出现在 DOM（无会话创建等待）。
- 能力存在时模型 + 推理力度 + Plan 模式在单次 `POST /session` 中应用。
- 服务端确认后无重复用户气泡。
- 附件上传失败保留草稿和本地预览。
- 触屏 blur 契约通过 mobile-webkit E2E 无回归。
- 所有棘轮门通过。
