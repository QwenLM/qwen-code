# 跨会话关闭与冷加载持久化 Follow-up Suggestions

[English](followup-persistence.md) | [简体中文](followup-persistence.zh-CN.md)

**状态：** 已实现（2026-12-17）

## 问题背景

此前，ACP `Session.#maybeEmitFollowupSuggestion` 生成的后续建议仅通过实时内存 SSE 事件（`qwen/notify/session/prompt-suggestion` → `followup_suggestion`）下发，并由当前浏览器标签页缓存到 `sessionStorage`（`qwen:followup:v1`，PR #20726）。

这在多会话并发场景下存在明显缺口：用户发起任务后切走会话或关闭页面，回合在后台完成时没有任何客户端收到实时事件；90 秒后 `last_client_detached` 关闭会话并销毁内存事件环，之后再打开会话（同标签页冷加载、新标签页、手机 PWA 或 daemon 重启后）将看不到任何 follow-up suggestion。

## 目标

- 将每会话最新生成的 follow-up suggestion（单条输入框灰字或 2–3 条建议芯片列表）持久化在 transcript 同目录的 `<chatsDir>/<sessionId>.followup.json` 侧车文件中。
- 在空闲会话的 `POST /session/:id/load` 响应中直接恢复该建议（覆盖冷加载、热附着、切会话返回、新标签页、跨设备与 daemon 重启），不触发额外模型调用。
- 在服务端与客户端双重校验新鲜度，确保过期、已回退、已取消或被新轮次覆盖的建议不会复活。
- 完整保留 `#20726` 的既有不变量：继续拒绝未核验的 SSE 回放帧，以及新标签页继承的 `sessionStorage` 副本。

## 非目标

- 不在浏览或冷加载无侧车的历史会话时自动发起 LLM 请求生成建议。
- 不新增独立 HTTP 路由，不修改 ACP 协议字段。

## 设计方案

### 1. 会话侧车存储（`packages/core/src/services/session-followup-sidecar.ts`）

- 原子写入（`atomicWriteFileSync`、`mode: 0o600`、`noFollow: true`）至 `<chatsDir>/<sessionId>.followup.json`，单文件上限 16 KiB，最多 3 条建议，每条上限 4096 字符。写入端与读取端执行同一个 16 KiB 序列化字节上限，读取端会拒绝的载荷（例如长多字节建议）不会被写入。
- 结构（`version: 1`）：`sessionId`、`promptId`、可选 `daemonPromptId`、`suggestion`、`suggestions`、`updatedAt`。
- 在 `ChatRecordingService` 暴露 `getActiveTranscriptPath()`（兼容带租约的 worktree 会话），保证侧车文件始终与 `<sessionId>.jsonl` 同目录。
- 在 `SessionService` 的删除、冲突调解与归档/反归档/移动路径同步清理或搬运 `.followup.json`。
- `persisted-session-list-cache.ts` 不把 `.followup.json` 列入目录相关侧车，因此零额外会话列表缓存失效开销。

### 2. ACP 写入与失效（`packages/cli/src/acp-integration/session/Session.ts`）

- 在 `#maybeEmitFollowupSuggestion` 生成非空建议后，尽力 `flush()` `ChatRecordingService`，再次确认 `!ac.signal.aborted && !this.closing`，先原子写入 `<sessionId>.followup.json` 再发出 `qwen/notify/session/prompt-suggestion`。侧车 `sessionId` 使用录音会话 id（`Config.getSessionId()`），因此 `/clear` 等录音 id 轮换后仍与 transcript 对齐；实时通知仍保留 ACP transport 的 `sessionId`。
- 新增 `#cancelAndClearFollowupSuggestion()`，在以下时机同时中止在途 `followupAbort` 并删除 `.followup.json`：
  - 每次新 `prompt()` 开始时；
  - `rewindToTurn()` 时；
  - `deleteMessageGroups()` 时。

### 3. 服务端新鲜度核验与 `/load` 注入（`packages/cli/src/serve/server/session-followup-restore.ts`、`session-restore.ts`）

- 在 `restoreSessionCore` 的 `action === 'load'` 且 `!session.hasActivePrompt` 路径上：
  1. 读取并校验 `<storageSessionId>.followup.json` 形状及会话 ID 归属；没有侧车时加载路径不做任何配置 I/O。
  2. 通过 `readSettingsSnapshot` 读取工作区实时配置，若 `ui.enableFollowupSuggestions === false` 则省略字段（不删侧车）。
  3. 该读取与恢复后的其他 transcript 读取并发执行，随后倒序扫描 `<storageSessionId>.jsonl` 尾部 256 KiB（`isFollowupSidecarFresh`）：
     - 判为过期：transcript 缺失/为空、存在 `system/rewind` 或 `system/session_clear`、存在尚未匹配 `turn_result` 的更新前台 `user` 记录、`turn_result.promptId` 不匹配、或 `turn_result` 非 `completed` + `end_turn`。
     - 不带 `daemonPromptId` 的侧车（daemon 之外写入）仅当最新前台 `user` 记录携带侧车自己的 `promptId`、且其后有 `completed` + `end_turn` 的 `turn_result` 或非 sidechain 的 `assistant` 记录时才算新鲜；否则判为过期，同一 transcript 上的带外轮次无法让它复活。
     - 跳过尾部元数据记录（`custom_title`、`ui_telemetry`、`branch_checkpoint`、`session_source`）及非前台用户记录：`subtype` 非空、`backgroundTurn !== undefined` 或 `isSidechain === true`。
     - 只有确认过期才删除侧车。transcript 暂时不可读（如瞬时 `EMFILE`/`EACCES`）或尾部扫描未覆盖到侧车所属轮次时，本次响应省略字段但保留侧车。
  4. 通过 `withFollowupSuggestion` 将 `followupSuggestion` 挂到 `/load` 响应上（无有效建议时省略字段，保持向后兼容）。

### 4. SDK 与 Web Shell 恢复（`packages/sdk-typescript`、`packages/web-shell`）

- `DaemonRestoredSession.followupSuggestion` 透传至 `DaemonSessionClient.restoredFollowupSuggestion`。
- `DaemonSessionProvider` 用 `WeakSet` 保证每个 `DaemonSessionClient` 实例在 `!restoredActivePrompt` 时仅发布一次 `restoredFollowupSuggestion`；在 `restoredActivePrompt && !activeSession.backgroundTurn` 时清理已恢复状态。
- `followupSidechannel.ts` 通过 `restoredByOwner` 保存服务端恢复的多条建议列表、通过 `suggestionsBySession` 恢复单条输入框灰字；若权威新轮次到达则淘汰旧 `sessionStorage` 组，并在 `invalidateFollowupOnPrompt` 与 `clearSidechannelFollowupSuggestion` 时一并清理。
- `useDaemonFollowupSuggestion` 在展示恢复的多条建议芯片前仍执行客户端 `answerDigest(messages, restored.daemonPromptId, /* history */ true)` 核验。

## 约束与风险

- 本改动前已结束的历史会话（或未落盘侧车的会话）没有 `.followup.json`，加载时不展示建议，也不会在浏览时触发非预期模型调用。
- Web Shell 中本地忽略（Dismiss）不写回磁盘，在发起下一轮之前于其他标签页或 daemon 重启后重新打开该空闲会话可能再次恢复该建议；同一标签页内，显式忽略的轮次摘要同样会拒绝 `/load` 恢复载荷。

## 验证计划与验收标准

- 覆盖 `packages/core`（`session-followup-sidecar.test.ts`）、`packages/cli`（`session-followup-restore.test.ts`、`session-restore.test.ts`）与 `packages/web-shell`（`followup-server-restore.test.ts`、`followup-restore.test.ts`）的单元测试。
- 完成全仓 `npm run build`、`npm run typecheck` 及 Prettier 格式校验。
- 真实打包 daemon 端到端验证：客户端断开状态下完成轮次 → 会话关闭/冷加载 `POST /session/:id/load` → 确认返回 `followupSuggestion`，且发起新轮次或回退后不再返回。
