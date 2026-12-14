# Web Shell 超大 Transcript（413）恢复 UI

[English](web-shell-transcript-too-large-recovery.md) | [简体中文](web-shell-transcript-too-large-recovery.zh-CN.md)

- 状态：已实现（本 PR），待评审
- 日期：2026-12-14
- 范围：仅 `packages/web-shell/**`（外加本设计文档对）。不改后端。

## 问题

当某个 daemon 会话的持久化历史超过 daemon 的索引上限时，transcript 的
load/events 路由会返回 `HTTP 413`，且 `code: 'transcript_too_large'`。目前
`DaemonSessionProvider.tsx` 把它当作终态错误：停止重连，并把 daemon 的原始英文
报错直接展示给用户，例如

```
Transcript snapshot for session ... is too large to index (1358873327 bytes, max 1073741824 bytes)
```

用户——尤其是在手机尺寸的 Web Shell 上——看到的是一句未翻译的技术报错，页面上
没有任何恢复或重开会话的途径。该会话在 UI 上实际上被「变砖」了。

## 现状

- `DaemonSessionProvider.tsx` 对终态 413 停在 `status: 'disconnected'`、
  `error: <daemon 原始报错>`、`errorStatus: 413`，并清空 `sessionId`。可重试
  （内存压力）的 413 会在上限次数内自动重试。
- 报错字符串被聊天界面原样渲染；没有结构化元数据、没有字节格式化、也没有恢复动作。
- 后端 compact 路由与 `session_transcript_compact` capability 由兄弟 PR（PR 1）
  交付。本 PR 与其解耦，必须能独立编译并通过 CI。

## 目标

- 把终态 413 变成一张结构化、本地化的诊断卡片，提供一键恢复路径，在桌面与
  390px 移动宽度下都清晰易读。
- 当 daemon 声明 `session_transcript_compact` 时提供无损压缩 + 重开；对旧版
  daemon 优雅降级为升级提示 + 可复制的离线命令。
- 改动保持最小，并严守文件体积棘轮。

## 非目标 / 范围边界

- 不改 `packages/core/**`、`packages/cli/**`、`packages/acp-bridge/**`，也不改
  SDK capability 注册表。compact REST 契约按原样消费。
- 不新增逐会话轮询，也不额外打 GitHub API。
- 不改可重试 413 的重试策略；本 PR 只新增终态恢复界面。

## 共享契约（必须与 PR 1 逐字一致）

- Capability feature 标签：`session_transcript_compact`，通过
  `connection.capabilities?.features.includes('session_transcript_compact')` 判断。
- 413 载荷：
  `{ error: string, code: 'transcript_too_large', sessionId?: string, snapshotSize?: number, maxBytes?: number, dimension?: 'snapshot' | 'line' | 'index' | 'replay' | 'artifact_library', measuredBytes?: number, retryable?: boolean }`。
- Compact 路由：
  - workspace 作用域：
    `POST /workspaces/${encodeURIComponent(workspaceCwd)}/session/${encodeURIComponent(sessionId)}/compact`
    （现有 workspace-qualified 构造方式以 workspace cwd 作为选择器）；
  - primary/fallback：`POST /session/${encodeURIComponent(sessionId)}/compact`，
    body 可附带 `{ dryRun?: boolean, workspace?: string }`。
- `200 OK` 响应体：
  `{ v: 1, sessionId, status: 'compacted' | 'already_compact' | 'dry_run', beforeBytes, afterBytes, savedBytes, removedRecords: { attributionSnapshots, redundantReanchors }, rewiredParentUuids, migratedAttributionSidecar }`。
- `409 Conflict`：`{ error, code: 'session_busy', sessionId }`。
- `404 Not Found`：`{ error, code: 'session_not_found', sessionId }`。

## 方案

### 结构化错误状态 + 客户端 API（新模块）

`packages/web-shell/client/daemon/session/transcript-too-large.ts`：

- `parseTranscriptTooLargeError(error)` 从 status 为 413 且 body code 为
  `transcript_too_large` 的 `DaemonHttpError` 中提取结构化元数据
  （`sessionId`、`snapshotSize`、`maxBytes`、`measuredBytes`、`dimension`、
  `retryable`）；其它情况返回 `undefined`。
- `formatTranscriptBytes(bytes)` 以二进制单位渲染（`1.27 GiB`、`153.1 MiB`、
  `1.00 GiB`）。
- `requestSessionTranscriptCompact(opts)` 复用 `createDaemonRestRequest`
  （鉴权/可用性/base-path 守卫），在已知 workspace cwd 时构造 workspace-qualified
  路由，否则走 primary 路由，并返回类型化的判别结果：`success`（200 响应体）、
  `busy`（409 `session_busy`）、`not_found`（404）、`error`（其它 HTTP / 网络失败，
  带 message）。
- `compactAndReloadSession(opts)` 编排「先压缩后重开」：`compacted` 时调用传入的
  reload 回调；其它结果原样返回给调用方。

### Provider 接线（极简）

`DaemonConnectionState` 新增 `transcriptTooLarge?: TranscriptTooLargeInfo`。
`DaemonSessionProvider.tsx` 在既有的终态 413 `setConnection` 处设置它，并在与
`sessionArchived` 标志相同的位置清空（会话 load/切换开始、会话清空、可重试断连）。
Provider 保持在 `scripts/ts-file-size-ratchet.json` 上限（7647 行）之内。恢复动作
通过新模块 + notice 组件暴露给视图层，而不是在已逼近阈值的 `actions.ts` 上新增
方法，以遵守棘轮。

### 恢复组件

`packages/web-shell/client/components/TranscriptTooLargeNotice.tsx` 复用共享 `ui`
原语（`Alert`、`Button`、`Spinner`）与语义色 token，兼容 React 18/19，触摸目标

> = 44px。仅当 `connection.transcriptTooLarge` 存在时渲染。行为：

1. 标题 + 说明，展示当前体积 vs 上限（`1.27 GiB / 1.00 GiB`）。
2. 当 daemon 支持 `session_transcript_compact` 且错误非 `retryable`、维度非
   `replay` 时：
   - 主操作「无损压缩并重新打开」，压缩中带 spinner 与禁用态，防止重复点击。
   - `compacted`：展示 `压缩前 -> 压缩后` 反馈并自动重新加载会话。
   - `already_compact`：说明不存在可自动回收的冗余快照、会话仍超上限；不再诱导压缩。
   - `409 session_busy`：说明正被其他客户端写入；提供重试。
   - 其它错误：展示失败原因并保留重试按钮。
3. 当 daemon 不支持该 capability 时：升级提示 + 一键复制的离线命令
   `qwen sessions compact <sessionId>` + 「重新尝试打开」按钮。
4. 可重试 / `replay` 维度的情形提供重开而非压缩。

### i18n

所有新增用户可见文案（含参数化模板）放入模块化目录
`components/transcript-too-large-messages.ts`，含 EN / zh-CN / zh-TW / ru / ar
pack 与空的 `.transcript-stub.ts`，spread 进每个 locale 目录并在
`vite.lib.config.ts` 注册。逐 locale parity 测试断言每个 pack 直接定义全部键
（不依赖英文回退），组件测试渲染非英语（zh-CN）locale。

## 设计决策与理由

- **结构化状态放 connection，动作放模块。** `actions.ts` 距 5000 行 pin 阈值仅
  差几行，provider 的棘轮余量也只有几行，因此恢复动作在新模块/组件中组合，避免
  撑大这两个热点文件。
- **对齐 `sessionArchived`。** 它是生命周期相同的既有终态错误标志；在相同位置清空
  `transcriptTooLarge` 可保持状态机一致，无需新增清空逻辑。
- **前置声明 capability 常量。** 本基线下 `session_transcript_compact` 尚未进入
  SDK `SERVE_CAPABILITY_REGISTRY`，因此不能在穷举的 `DAEMON_CHAT_CAPABILITY_MAP`
  中新增条目而不破坏独立编译。改从 `chat-capabilities.ts` 导出命名常量 + helper；
  map 条目随后端注册表标签落地。

## 约束

- 文件体积棘轮：`DaemonSessionProvider.tsx` <= 7647 行；新生产模块低于 5000 行
  pin 阈值。
- diff-scoped 测试体积门禁：新测试放新 `.test.ts(x)` 文件，不塞进超大的既有套件。
- Web Shell UI 规范：共享 `ui` 原语、语义 token、React 18/19 ref 兼容、>= 44px
  触摸目标、390px 可读性。

## 风险

- compact 路由/capability 由 PR 1 交付；在那之前 notice 走无 capability 降级。
  契约在此钉住以保持逐字一致。
- 压缩成功后重开失败会再次浮现 notice；reload 路径仅在 load 真正开始时清空状态。

## 验证计划

- `npm run build && npm run typecheck`；定向 web-shell 单元/组件测试；文件体积
  棘轮、lint、format 检查。
- 真实浏览器（Playwright Chromium）在 1280px 与 390px、挂满生产主题根属性下做
  视觉验证：改前（原始英文 413）vs 改后（本地化诊断卡片、压缩中、压缩完成自动
  重开），以及无 capability、`already_compact`、`409 session_busy` 态。前后对比
  截图贴入 PR。

## 验收标准

- 终态 413 在桌面与移动端渲染本地化诊断卡片（体积 vs 上限），而非原始英文串。
- 有 capability 且非 retryable、非 replay 时，主操作压缩并重开；
  `already_compact`、`session_busy`、一般失败各自渲染独立文案且不循环。
- 无 capability 时渲染升级提示 + 可复制离线命令 + 重开动作。
- 所有新文案存在于每个 locale 目录，具备逐 locale parity 与非英语组件渲染用例；
  provider 保持在棘轮内。

## 开放问题

- 无阻塞项。`DAEMON_CHAT_CAPABILITY_MAP` 中 `session_transcript_compact` 的具体
  map 条目推迟到后端注册表落地（PR 1）。
