# Inbox Agent 第二阶段 S8：行为账本、实时采集钩子与显式历史回溯

[English](inbox-agent-phase2-s8.md) | [简体中文](inbox-agent-phase2-s8.zh-CN.md)

状态：已在本地分支 `pr/inbox-p2-1-episodes` 基于 `origin/main`（`883c8cf71429`）完成实现，并随第二阶段 S0 共享契约一同提交。守护进程接线与事件挂接按切片写边界留待 V2-P2 统一完成。

## 范围

实现[第二阶段共享契约](inbox-agent-phase2.zh-CN.md)中的 S8 切片：

1. **仅操作者可写的 `serve.inboxAgent.learning` 配置扩展**：
   - 变更 `packages/settings/src/config/serve-inbox-agent-schema.ts` 及同步生成的 `packages/vscode-ide-companion/schemas/settings.schema.json`。
   - 新增可选 `learning`（`z.strictObject`），通过 `DEFAULT_INBOX_AGENT_LEARNING` 与 `resolveInboxAgentLearningSettings(...)` 提供默认值 `{ enabled: false, maxEpisodes: 2000, retentionDays: 90, minPatternSupport: 5, minAgreementRate: 0.8 }`。
   - 强制边界校验：`maxEpisodes` 为 `1..10000` 整数、`retentionDays` 为 `1..365` 整数、`minPatternSupport` 为 `>= 3` 整数、`minAgreementRate` 为 `[0.5, 1.0]` 内有限小数，严格拒绝未知字段。
   - `DEFAULT_INBOX_AGENT_SETTINGS` 保持省略 `learning`，确保第一阶段既有配置与严格 SDK 校验器 100% 兼容。
2. **私有单写者 `InboxEpisode` 行为账本与实时采集记录器**：
   - `packages/serve/src/inbox/episode-store.ts`。
   - 通过 `resolveInboxEpisodesFilePath` 落盘于守护进程私有收件箱目录（项目目录外，与审计文件同级），以 `0700` 目录与 `0600` 无跟随原子写（`atomicWriteFileSync(..., { mode: 0o600, forceMode: true, noFollow: true })`）持久化 `{ version: 1, episodes }`。
   - 加载路径使用 `O_NOFOLLOW` 非阻塞打开，校验常规单链接文件、属主 UID、`mode & 0o077 === 0`、文件体积上限、Schema 合法性及 ID/去重键唯一性。
   - 严格遵循 S0 全部 19 个 `InboxEpisode` 字段。`sanitizeInboxEpisodeSummary` 先在凭据脱敏前移除 Unicode 格式字符（`\p{Cf}`），再将控制字符（`\p{Cc}`）替换为空格、规整为单行、脱敏常见凭据字面量，并按 Unicode 码点截断至 `<= 256`。
   - 支持按 `retentionDays` 与 `maxEpisodes` 自动淘汰，并使用统一全序：先按最老 `recordedAt`；时间戳相同时 backfill 记录先于 live 记录，live 并列按 FIFO `seq`，backfill 并列使用确定性 dedup-key 次序以保证重复请求保留同一份样本。原子替换前还按 16 MiB UTF-8 字节数限制：先逐条连同 JSON 外层结构检查上限，单条本身超限时在任何淘汰之前拒绝本次写入并保留此前可读文件；否则按同一全序继续移除最老记录直至可写入。只读查询自动隐藏过期记录而不写盘。
   - 按确定性 `(source, workspaceId, correlationKey, recordedAt)` 去重键保证写入幂等。
   - 工作区撤权立即不可见：每次读取实时复核 `visible(workspaceId)`，针对不可见工作区的定向查询返回 `403`。
   - 不透明键集游标分页（`v1:<base64url>`），按 `(recordedAt desc, id desc)` 稳定排序，默认 `25`、最大 `100`。
   - 支持按 `workspaceId` 或全局 `clear(workspaceId?)` 清空样本。
   - 无副作用实时采集记录器（`createInboxEpisodeRecorder`），导出 `recordLive`、`recordCaseDecision`、`recordExecutorAction` 与 `recordCaseOutcome`：`learning.enabled === false` 或工作区未授权时零落盘，写盘失败全部捕获并交由 `onError` 处理，绝不抛断核心执行主流程。
3. **显式触发的历史回溯**：
   - `packages/serve/src/inbox/episode-backfill.ts`。
   - 仅响应显式调用，严格校验非空去重 `workspaceIds`、`sinceDays`（`1..90`）、`maxSessions`（`1..200`），拒绝未知字段（`400`）。
   - `learning.enabled === false` 或任一目标工作区未授权、不可信、为内部运行时（`live-conversation`）或代际已关闭时直接 fail-closed 返回 `403`（零扫描零落盘）。每次异步解析工作区仓库之后及扫描会话元数据之前都会复核学习开关，解析期间关闭学习会在读取任何旁路元数据前返回 `403`。
   - 仅在可信运行时只读扫描三类白名单元数据：
     1. 既有会话 PR 旁路元数据（`active`/`archived` 下 `*.pr.json`，`O_NOFOLLOW`、仅提取白名单字段——绝不读取 `latestComment` 正文、`.jsonl` 聊天转录或 `.env` 文件；支持通过规范仓库 URL 匹配隔离跨项目 `chatsDir` 碰撞）。分类前与实时收件箱一致排除仅评审绑定（`source: 'review'`）。同一次回溯批次内，相同去重键的候选不受旁路文件修改时间顺序影响，优先保留明确的 `developer` 证据而非 `role=review`/`verify` 或缺少 source 的旧绑定，同时不改变 `maxSessions` 的扫描上限语义。应用 `maxSessions` 前，仅依据独立的 `.cwd.json` 元数据旁路文件与项目哈希核对工作区归属，绝不打开聊天转录判定归属。归属不符的条目跳过；缺少 `.cwd.json` 的条目只有在完整、可由接线提供的已注册工作区目录（`listWorkspaceDirectories`）证明时才导入：注册表中每个条目都必须带有可解析的显式 `sessionRuntimeBaseDir`，并解析其活动 chats 目录与已存在归档 chats 目录的文件系统身份（设备号/inode，无 inode 身份时回退到规范路径）；表内按候选文件实际所在目录的身份确认该目录仅属于单个已注册工作区、已登记在候选工作区名下，并且候选旁路文件在本次请求中的文件系统身份唯一。大小写不敏感或符号链接造成的目录别名（包括跨工作区互相指向的归档目录）视为共享，共享 chats 目录的归属不明条目在合并与拆分请求中都会跳过，未提供注册表、空注册表、条目缺少运行时目录或无法解析目录/文件系统身份时，无归属旁路条目均按 fail-closed 跳过。
     2. 既有私有收件箱审计日志（`auditFilePath`，`O_NOFOLLOW` + 属主/权限校验），读取上限复用 executor 计算出的真实审计快照上限（`DEFAULT_INBOX_AUDIT_FILE_BYTES`，默认上限下为 6,553,600 字节），而非更小的本地硬编码上限。审计条目本身不保存原始事件类型；回溯将 `archive_session` 映射为中性的 `turn_completed` 且不带 `merged` 信号（归档回执不能证明 PR 已合并），将 `dispatch_playbook` 映射为 `pr_attention`。人工或旧版归档成功映射为 `manual_archive`，自动归档成功映射为 `humanAction: 'none'` 且 `outcome: 'completed'`；人工或旧版 `dispatch_playbook` 成功映射为 `humanAction: 'accept'`，自动 dispatch 映射为 `none` 以避免将自动派发计为人工同意；显式撤销保持 `undo`/`reverted`。旁路元数据、审计日志与案例日志中晚于 `now + 5 分钟` 的未来时间戳记录都会被跳过，以约束时钟偏差。已确认撤销的 `suppressions` tombstone 优先于陈旧的 `entries` 副本，按 `(workspaceId, executionId)` 去重，并忽略 `pending` 撤销意图，避免把未确认的撤销当作成功导入。若案例日志中的归档撤销回执 ID 与同工作区审计 `archive_session` 撤销记录的 `executionId` 相同，则保留可归因的案例记录并跳过重复的审计撤销；仅存在于审计日志的撤销仍会导入。两种来源共用由 `(workspaceId, executionId)` 派生的同一确定性 episode ID；落盘时只允许带 `caseId` 的可归因案例撤销替换尚未归因的审计撤销，重复扫描时已有案例撤销保持保留。当案例撤销已入账、而后续扫描因案例日志超限、不可读或上下文覆盖而跳过案例时，审计归档撤销仍复用同一 ID 并被跳过，不会追加重复撤销；命中案例回执时还会先把该 `(workspaceId, executionId)` 键标记为已处理，避免同键陈旧的归档成功 `entries` 副本再次作为成功入账。
     3. 既有私有案例日志（`caseFilePath`，`O_NOFOLLOW` + 属主/权限校验），提取操作者反馈（`accept`/`reject`/`redirect`/`defer`/`cancel`/`undo`）与 `readonly_diagnosis_ready` 里程碑。仅导入 PR 相关的案例条目：案例日志不保存其他关联键对应的事件类型，因此非 PR 条目会被跳过，而不会错误归类为 `turn_errored`。仅当反馈的 `decisionId` 与当前决策快照一致时才导入；当 case store 因 `redirect` 或非终态 `undo` 重规划清空当前决策时，仍可通过历史中最后一个 `decisionId` 归因到该已清空决策的反馈，动作优先从 intents 解析，已清空的 `policyIds` 保持为空。无论当前决策仍存在还是已被清空，都会从归属决策 ID 首次出现的位置检查历史；若之后发生任意事件 ingest 覆盖案例上下文（`evidence`、`review_required`、`human_review`、`pr_ready_to_merge`、`pr_merged_cleanup`），则整行反馈与里程碑都会跳过，避免混入新的标题、摘要或信号。里程碑要求当前决策快照且上下文未被覆盖。操作者 `accept` 反馈与实时决策采集一致统一映射为 `completed`，不因案例尚未进入终态而变化。
   - 按 `(source, workspaceId, correlationKey, recordedAt)` 幂等去重，返回 `{ scannedSessions, addedEpisodes, skippedDuplicates }`。幂等性对时间戳稳定：开放 PR 候选将 `activity.observedAt` 记为 `recordedAt`，若守护进程的 PR 刷新在两次回溯之间推进了旁路元数据的观测时间戳，同一 PR 会产生新的样本（事件采样语义，受保留期与容量上限约束）；已合并 PR 的旁路元数据除稳定时间戳（缺失时回退到 `createdAt`）外还使用合并态相关标识，因此即使刷新保留了旧活动时间戳，合并事件仍与同一 PR 先前的开放态关注事件共存，并可跨重复回溯去重；审计条目与案例反馈使用稳定时间戳，可跨重复回溯去重。
4. **独立 HTTP 控制面路由模块**：
   - `packages/serve/src/routes/inbox-agent-learning-episodes.ts`。
   - 注册三个接口：
     - `GET /daemon/inbox/agent/learning/episodes`
     - `POST /daemon/inbox/agent/learning/backfill`
     - `DELETE /daemon/inbox/agent/learning/episodes`
   - 全量启用 `Cache-Control: no-store`、`strictGate` 与主守护进程凭证门禁，逐次复核参数（`400`）、工作区可见性与授权（`403`），并对存储/依赖故障返回脱敏 `503`。

## 范围外（留待 V2-P2 与其他并行切片）

- `server.ts`、`daemon-agent.ts`、`case-store.ts`、`executor.ts`、`case-execution.ts` 的生产接线（留待 V2-P2）。
- `knowledge.ts`、`policy.ts`、`packages/sdk-typescript/`、`packages/web-shell/`（归属 S9–S12 与 SDK/UI 切片）。

## 供 V2-P2 使用的导出接线接口

- `packages/settings/src/config/serve-inbox-agent-schema.ts`：
  - `DEFAULT_INBOX_AGENT_LEARNING`、`inboxAgentLearningSchema`、`resolveInboxAgentLearningSettings`、`InboxAgentLearningSettings`
- `packages/serve/src/inbox/episode-store.ts`：
  - `resolveInboxEpisodesFilePath(auditFilePath)`
  - `createInboxEpisodeStore({ file, visible, learning, now? })`
  - `createInboxEpisodeRecorder({ store, learning, visible, now?, onError? })`
  - `sanitizeInboxEpisodeSummary`、`computeInboxEpisodeDedupKey`、`inboxEpisodeSchema`、`InboxEpisodeError`
- `packages/serve/src/inbox/episode-backfill.ts`：
  - `createInboxEpisodeBackfill({ store, learning, isWorkspaceAuthorized, resolveTrustedRuntime, resolveWorkspaceRepoUrl?, listWorkspaceDirectories?, auditFilePath?, caseFilePath?, now? })` —— `resolveTrustedRuntime` 必须在多次 await 之间为同一工作区返回相同对象引用；扫描中途的撤权复核按对象同一性比较。`listWorkspaceDirectories()` 必须提供完整的已注册工作区目录，且每条都带显式 `sessionRuntimeBaseDir`；它既用于检测共享 chats 目录，也用于确认唯一匹配的工作区条目。注册表未提供、为空、不完整或无法解析运行时目录时，缺少 `.cwd.json` 的旁路条目按 fail-closed 跳过。
  - `inboxEpisodeBackfillRequestSchema`
- `packages/serve/src/routes/inbox-agent-learning-episodes.ts`：
  - `registerInboxAgentLearningEpisodeRoutes(app, { runtimeToken?, strictGate, store, backfill, isWorkspaceVisible })`

## 验证

已通过单元测试、Express 路由测试、全仓构建、`generate:settings-schema` 漂移校验、类型检查、Prettier/Oxlint/ESLint 及 `ts-file-size-ratchet` 检查。生产守护进程接线与真实端到端验证留待 V2-P2 执行。
