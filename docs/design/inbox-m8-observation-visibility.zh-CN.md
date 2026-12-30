# Inbox M8：观察记录持久化、受限只读查询、SDK 与 Web Shell 可视化

[English](inbox-m8-observation-visibility.md) | [简体中文](inbox-m8-observation-visibility.zh-CN.md)

## 问题与范围

[M6](inbox-m6-triage-usage.zh-CN.md) 实现了分诊三协议脱敏用量采集，[M7](inbox-m7-observation.zh-CN.md) 将 `observe` 模式建议接入了 `packages/serve/src/inbox/daemon-agent-learning.ts` 中的内存观察日志。由于 M7 观察记录仅保存在内存中，且缺少 HTTP 查询接口、SDK 方法和 Web Shell 展示，正在 Dogfood `observe` 模式的用户在 Daemon 重启后会丢失历史观察记录，也无法直观核对每天建议了哪些动作、Playbook、PR 信号、使用的模型和 Token 消耗。

M8 新增有界持久化观察存储、受限的进程全局只读查询路由、TypeScript SDK 严格校验与客户端方法，以及嵌入在既有 Inbox Learning 面板中的 Web Shell 观察视图。

### 非目标与硬边界

- 不改变非 observe（`assist` / `automatic`）模式的规划、执行、episode、回放、提案或策略晋级语义。观察记录仅作为只读观测数据，绝不作为 episode、人工反馈或权限授予依据。
- 绝不落盘或返回模型正文、`reason`、`expectedOutcome`、思考内容、价格估算、推理强度猜测、外部证据、会话 ID 或凭证。
- 不修改 `case-plan*`、`case-execution*`、`executor*`、`runtime-adapter*`、`session-lifecycle*`、`daemon-agent.ts`、`restricted-*`、`model-pool*` 与 `autonomy-optimizer*`。

## 持久化观察存储

新增 `packages/serve/src/inbox/observation-store.ts`，采用单写者私有文件存储，路径与 `episodes.json` 旁置派生（`resolveInboxObservationsFilePath(auditFilePath)` -> `*.observations.json`）。

### 落盘记录白名单

每条持久化的 `InboxObservationRecord` 均经过严格 Zod Schema 校验并拒绝未知字段：

- `id`：服务端生成的 UUID v4（用于确定性游标分页与前端列表键；供既有 M7 内部调用使用的 `handle.listObservations(workspaceId)` 会剥离 `id` 以保持原有 M7 单测契约不变）。
- `workspaceId`：不透明本地工作区 ID（1..512 字符、去空白非空、无控制字符）。
- `caseId`：案例 UUID。
- `caseRevision`：非负安全整数。
- `action`：`InboxAgentAction`。
- `playbookId?`：`InboxAgentPlaybook`，当且仅当 `action === 'dispatch_playbook'` 时允许且必须存在。
- `prSignals`：去重后的 `InboxAgentPrSignal` 数组。
- `usage?`：严格脱敏的 M6 `InboxDecisionUsageMetadata`（`configuredModel?`、`responseModel?`、`inputTokens?`、`outputTokens?`、`cacheReadTokens?`、`cacheCreationTokens?`），至少包含一个字段，拒绝 `inbox-http:` 路由与 URL，且在 `inputTokens` 存在时强制 `cacheReadTokens + cacheCreationTokens <= inputTokens`（无 `inputTokens` 时禁止出现缓存字段）。
- `recordedAt`：Unix 毫秒级非负安全整数。

### 文件安全、撤权复核与删除一致性

- **读写安全**：读取使用 `openSyncNoFollow(..., { nonBlocking: true })`，强制验证普通文件、`nlink === 1`、文件字节上限 `<= 8 MiB`、非空内容、严格 Schema 与 ID 唯一性，并在 POSIX 下校验归属当前 UID 与 `0600` 权限（`(mode & 0o077) === 0`）。写入使用 `atomicWriteFileSync(..., { mode: 0o600, forceMode: true, noFollow: true })` 与 `0700` 父目录，并在写入前按 FIFO 执行条数与字节上限驱逐。
- **离线撤权与作用域复核**：启动加载、写入（`record`）、查询（`query` / `listForWorkspace`）与 `reconcile` 均实时校验当前 effective settings（`mode !== 'off'`，含模型撤权导致的降级）、`learning.enabled`、本地 trusted 且非 internal/SSH/已关闭的已授权工作区、`retentionDays` 与全局 `maxEpisodes`。若有效模式为 `off`、学习关闭、或条目对应工作区已撤权/已过期/超容量，不仅过滤返回，还同步重写或安全删除持久化文件，防止离线撤权数据残留磁盘。删除空文件前同样通过 `openSyncNoFollow` + `fstatSync` 校验非符号链接与归属权限后再 `unlinkSync`，路径不安全或不可删时以 `503` fail-closed。
- **清理与重启**。所有有效查询在针对工作区返回 `403` 前都会复核完整作用域。撤权记录立即从内存移除。若快照无法重写或删除，存储层仅将受影响的去重记录 UUID 保存到非符号链接且权限 `0700` 的 `QWEN_HOME/inbox-observation-cleanup/` 下的私有 `0600` 文件中，以经 `realpath` 规范化父目录后的快照路径 SHA-256 摘要作为文件名。即使已恢复授权，启动时也会排除这些 ID，在快照清理成功后移除清单。若两个位置均不可写，存储恢复前只能在内存中重试。
- **采集隔离**。新增记录和显式删除先完成磁盘提交再更新内存状态。`recordObservation` 与 `reconcileScope` 隔离持久化异常，不影响 observe hold 与调度循环。HTTP 查询在清理持久化失败或配置不可读时返回 `503`。
- **与 Episode 删除的一致顺序**：`DELETE /daemon/inbox/agent/learning/episodes`（全量或按 `workspaceId`）继续坚持先删 episodes 成功后再清观察（即使 `deletedCount === 0` 也清理对应观察，且无 episodes 文件时不凭空创建 `episodes.json`）。若清理持久化观察文件失败，内存观察状态保持原样并由接口返回 `503`，绝不静默吞错。`deletedCount` 仍仅统计 episodes。

## 受限只读 HTTP API

新增 `packages/serve/src/routes/inbox-agent-learning-observations.ts`：

- **路由**：`GET /daemon/inbox/agent/learning/observations`
- **所有权分类**：`process-global`（与 `GET /daemon/inbox/agent/learning/episodes` 共用同一控制面门禁：`Cache-Control: no-store`、`strictGate`、`createPrimaryRuntimeCredentialGate`），绝不回退到 primary 工作区运行时。
- **查询参数**（严格对象，未知参数返回 `400`）：
  - `workspaceId?`：不透明工作区 ID；对未授权、不可信、internal、SSH、已关闭或未知工作区统一 fail-closed 返回 `403`。
  - `limit?`：`1..100` 的正整数字符串（默认 `25`）。
  - `cursor?`：不透明 keyset 游标 `v1:<base64url([recordedAt, id])>`（`<= 4096` 字符）；畸形游标返回 `400`。
- **响应体**（`200`）：
  - `items`：按最新优先 `(recordedAt desc, id desc)` 排序的当前页观察条目。
  - `snapshotId` 为当前筛选范围内全部记录 UUID 按上述顺序拼接后的小写 SHA-256 摘要。记录不变时，该值在不同分页及重启后保持一致。SDK 兼容缺少该字段的旧版响应。
  - `nextCursor?`：仍有后续匹配记录时返回的不透明游标。
  - `summary`：针对当前过滤范围全部匹配记录的结构化汇总（不仅限当前页）：
    - `totalCount`：匹配观察总条数。
    - `withUsageCount`：其中携带 `usage` 元数据的条数。
    - `byAction`：按 `InboxAgentAction` 统计的正整数计数（各项之和等于 `totalCount`）。
    - `byPrSignal`：按 `InboxAgentPrSignal` 统计的正整数计数（每项 `<= totalCount`）。
    - `byModel`：按 `(configuredModel, responseModel)` 确定性分组的调用次数与 Token 汇总（`callCount`、`inputTokens`、`outputTokens`、`cacheReadTokens`、`cacheCreationTokens`）。
    - `tokens`：范围总 Token 汇总 `{ inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens }`（`inputTokens` 已包含缓存读写，不猜测价格或 effort）。

## TypeScript SDK

扩展 `packages/sdk-typescript/src/daemon/inbox-learning.ts`、`inbox-learning-requests.ts` 与 `index.ts`，新增 `DaemonInboxObservation*` 类型、`DaemonInboxLearningClient.listInboxObservations(query?, signal?)` 与严格响应校验器，校验字段白名单、Token 预算不变量、`(configuredModel, responseModel)` 分组唯一性、汇总求和一致性以及按 `workspaceId` 查询时的作用域一致性。不影响既有 SDK 方法与旧版 Daemon 兼容。

## Web Shell 观察视图

新增 `packages/web-shell/client/components/event-inbox/InboxObservationsPanel.tsx` 并挂载到 `InboxLearningPanel.tsx`，同时在 `inbox-learning-messages.ts` 补齐全部六种语言（`en`、`zh-CN`、`zh-TW`、`ru`、`ar`、`ja`）文案。

- 复用 Learning 面板顶部的工作区筛选器，并在 `clearInboxEpisodes` 清空成功后以及 `refreshToken` 变更时自动刷新观察视图。
- 翻页时若筛选范围内的快照发生变化，丢弃已显示的旧记录并重新加载第一页。对于没有 `snapshotId` 的响应，总数减少也会触发重新加载。翻页遇到 `400`、`401`、`403` 或 `503` 时隐藏缓存记录，避免过期或未鉴权条目滞留，并在重试时从第一页开始。
- 完整覆盖学习关闭 / 有效模式 `off` 态、旧版 Daemon `404` 独立降级态（不影响 Learning 其他区块）、加载态、带可键盘聚焦重试按钮的错误态、空态与增量游标分页（加载更多）。
- 清晰展示汇总指标卡片（`tabular-nums` 对齐）、建议动作与 PR 信号分布、按模型调用与 Token 明细（明确提示输入 Token 含缓存读写且不估算费用或推理强度）以及最近观察条目（时间、工作区、动作、Playbook、PR 信号、案例版本、上报模型与 Token）。
- 仅通过 React 纯文本渲染（无原始 HTML 注入），在桌面端（`1360x900`）与移动端（`390x844`）保持 0 横向溢出，所有关键状态与操作不依赖 hover，键盘与触控均可达。

## 验证与验收

1. 补齐 `observation-store.ts`、`inbox-agent-learning-observations.ts`、`daemon-agent-learning.ts`（持久化/离线撤权/删除失败一致性）、SDK `listInboxObservations` 严格校验、Web Shell `InboxObservationsPanel` 与六语言 i18n 一致性单元测试。
2. 全仓 `npm run build && npm run typecheck`，以及变更文件 Prettier/Oxlint/ESLint 与文件大小门禁检查。
3. 使用隔离临时 `HOME`/`QWEN_HOME` 启动真实 Daemon 做端到端验证：观察记录落盘 -> 重启保留 -> 查询分页与汇总准确 -> 撤权/关闭学习同步清理持久化文件 -> 与 episode 删除一致；环境具备 Chromium 时补充真实桌面与移动端渲染验证。
