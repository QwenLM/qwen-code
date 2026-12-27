# 云端 Managed Agent 原生 JSONL 会话导入设计方案（支持 1 GiB 级大会话）

[English](2026-12-19-managed-cloud-jsonl-session-import.md) | [简体中文](2026-12-19-managed-cloud-jsonl-session-import.zh-CN.md)

## 状态

提案中（深度调研与详细设计规格 — 2026-12-19；跟踪 Issue：[#21529](https://github.com/QwenLM/qwen-code/issues/21529)）。本文档不修改生产代码、数据库迁移或 API 路由。

## 1. 问题陈述与背景

在传统 `qwen serve`（Local Daemon）中，每个会话直接以原生 `ChatRecord` JSONL 文件形式持久化在 `~/.qwen/projects/<sanitized-cwd>/chats/<sessionId>.jsonl`。来自 CLI、TUI、无头模式 `qwen -p` 或其他机器的任意合规原生 JSONL 文件，只要放入该目录即可被直接发现、读取，并通过 `POST /session/:id/load` 或 `POST /session/:id/resume` 续聊。

而在云端多租户 `managed-agent-server` 中，本地 JSONL 从设计上不再作为权威存储（[Managed Session Durable Authority Store](2026-09-21-managed-session-durable-store.zh-CN.md)）。会话状态由 MySQL 与阿里云 OSS 支撑的两层持久化存储分别承载：

1. **私有会话权威日志（Private Session Authority Journal）**（`ma_session_head`、`ma_session_journal_tx`、`ma_resource`、`ma_resource_ref`）：语义上由 TypeScript Hosted Harness（`LocalManagedSessionAuthority` / `ManagedSessionRecordSink`）独占写入，保存带 SHA-256 哈希链的事务与不可变记录资源，用于冷加载与每轮 Turn 重建 LLM 模型上下文。
2. **公开会话与转录展示层（Public Session & Transcript Layer）**（`ma_session`、`ma_turn`、`ma_event_stream`、`ma_public_event`、`ma_message`）：由 Java 控制面负责，向 Public API、WebShell 历史分页、会话导出与工具详情查询提供服务。

当前 `managed-agent-server` **不支持原生 JSONL 会话导入**：

- `LocalManagedSessionAuthority.open()`（`packages/core/src/managed-runtime/managed-session-authority.ts`）显式拒绝没有 Managed header 的历史 JSONL（`history import is not supported yet`）。
- Public API（`PublicAgentController`）、WebShell API（`WebShellAgentController`）及 `SurfaceRegistry` 均无会话导入端点。
- 现有唯一相近能力（`POST /managed/local/fork-to-managed`，[按需本地到托管会话上下文分叉](2026-12-15-managed-session-fork-from-local.zh-CN.md)）仅存在于本地双轨 daemon，属于有损文本摘要分叉（16–32 KiB 注入新会话首轮输入），无法用于独立云端部署，也无法还原结构化多轮历史。

此外，基于对现网代码路径的逐行审计，如果按朴素方式把一个大型原生 JSONL（最高 **1 GiB**）“原样全量导入”，会在 5 个环节直接触发硬限制或崩溃：

1. **每轮续聊 V8 OOM 与缓存击穿**：`turn.ts` 每轮都会调用 `sink.projectTurnRecords()`，其底层的 `scanManagedModelEvents()`（`packages/core/src/managed-runtime/managed-session-message-projection.ts`）会从 sequence 1 遍历到末尾，拉取并 `JSON.parse` 每一条 `message.committed` 正文——即使它早已被后续 `context.compacted` 覆盖。由于进程级 `ManagedMessageBodyCache` 默认上限仅 256 MiB，1 GiB 会话每发一轮消息都会击穿缓存重拉数百 MiB，并把 1 GiB JSON 解析成约 3–5 GiB 的 V8 对象图导致 OOM。
2. **MySQL 写放大与“绕过 OSS”陷阱**：`publishManagedMessageBody()`（`packages/core/src/managed-runtime/managed-message-chunks.ts`）会在调用 `resources.publish()` 前把超过 64 KiB 的 `ChatRecord` 预先切成 60 KiB 的 `managed-message-part` 碎片，导致每一片都低于 64 KiB 阈值而落入 `MYSQL_INLINE`，完全绕过 `OSS_OBJECT`。公开层的 `ProjectedMessageParts`（`packages/managed-agent-server/persistence/.../ProjectedMessageParts.java`）同样将 >64 KiB 的 `ma_message` 正文硬编码写入 `MYSQL_INLINE`。导入 1 GiB JSONL 会使 MySQL 膨胀 2–4 GiB，且单条记录超过 ~17–18 MiB 时分片 manifest 自身会超 64 KiB 而提交失败。
3. **冷加载超时与常驻堆膨胀**：`LocalManagedSessionAuthority` 永久常驻全部非 delta 语义事件（[Managed Session Authority 常驻内存优化](2026-12-02-managed-session-authority-memory.zh-CN.md)），`replayJournal()` 冷加载时需顺序重放并校验整条事务链，原生快照校验还存在 128 MiB / 4,096 条事务的硬上限（`http-managed-session-store.ts`）。
4. **公开物化队列饿死与 8 MiB 分页上限**：写入数万条 `ma_public_event` 交给单线程 `MessageMaterializer`（每次 200 条）会长时间阻塞同实例其他租户；任意单条 `ma_message` 超过 `MESSAGE_PAGE_BYTES`（8 MiB，`AgentMessageProjection.java`）会让 WebShell 直接报 `413 message_page_too_large`；`JdbcManagedToolDetailsStore` 查工具详情最多倒扫 512 个事务 / 8 MiB 的 `ma_session_journal_tx`，早期轮次工具详情将不可用。
5. **云端网关与上传超时**：同步通过网关/SLB 与 Spring Boot/Tomcat 传输 1 GiB 请求体会触发网关体积限制、超时或 JVM 内存暴涨。

本文档提出面向云端部署的**原生结构化 JSONL 会话导入方案（方案 B）**：实现**完整多轮 WebShell 历史还原 + O(1) 工具调用详情查看 + 无损活跃模型上下文续聊**，并从普通会话平滑扩展至 **1 GiB** 级大会话。

## 2. 目标与非目标

### 目标

1. **云端 `managed-agent-server` 支持原生 Qwen `ChatRecord` JSONL 导入**：
   - 接收 Qwen 原生持久化 JSONL（`~/.qwen/projects/<hash>/chats/<sessionId>.jsonl` 格式的 `ChatRecord` 序列），在已鉴权的租户、Actor、Workspace（或允许的非绑定 Agent）与固定 `AgentDefinition` 下创建**全新的 Managed Session**。
2. **完整 UI 保真度 + 无缝模型续聊**：
   - 在 WebShell 公开层完整还原活跃主干链（`ma_turn`、`ma_message` 含用户输入、助手 `output_text` 与 `reasoning`、`tool_call` 卡片），支持既有倒序游标分页。
   - 支持冷/热所有历史轮次工具调用的 **O(1)** 详情查询（`tool-details/get`）。
   - 写入合规且带哈希链的私有 Managed Session Journal，使用户发出下一轮消息时，通过既有 `QwenHostedHarnessConnector.loadSession` 自动冷加载恢复完整模型上下文（含历史 `chat_compression` 快照与规范化的 `settledPrompts`：`turn.settled` + `daemonPromptId`）。
3. **稳扛 1 GiB 级大会话（无 OOM、无 MySQL 膨胀、无跨租户饿死）**：
   - 客户端直传 OSS 暂存（≤ 64 MiB 单次预签名 `PUT`；> 64 MiB 至 1 GiB 走可断点续传的 OSS 分片上传），Java 与网关零大包缓冲。
   - **冷热分离**：公开层保留完整活跃主干历史（大块正文与工具详情落 OSS，按页按需读取）；私有 Journal 仅承载有界热上下文（自最后一次 `chat_compression` 起，受 `hotJournalMaxBytes` 约束）。
   - 导入 Worker 严格流式低内存（单任务 RSS 增量 ≤ 64 MiB），公开层批量直写 `ma_turn`/`ma_message` 绕过 `MessageMaterializer`，并在完成、失败或超时后自动 GC 清理 OSS 暂存与孤儿对象。
4. **严格守住 Managed Agent 架构不变量**：
   - TypeScript（`packages/core` / Hosted Harness）保持 `ChatRecord` 语义解析与私有日志写入的唯一权威；Java 不拼装私有 `ChatRecord` 正文。
   - 保持纯拉模式（pull-only）`HarnessWorkPoll` 调度（零 push-launch）、SQL 持久 `ma_operation` 租约围栏（`claim_generation` + `claim_until`）、严格 `Idempotency-Key` 回执、租户/Actor/Workspace 隔离，且绝不读取任意宿主机路径。
   - 导入期间不拉起任何 Runtime 容器。

### 非目标

- **非原生格式**：`/export jsonl` 扁平导出格式（`ExportMessage`）、Claude Code JSONL、Codex JSONL 等第三方格式不在 v1 范围内。
- **向已有 Managed Session 追加**或**客户端指定 Session ID**：每次导入均创建服务端新分配的 Managed Session ID。
- **敏感信息脱敏与媒体转码策略**：按当前范围暂不纳入（超大 `inlineData` 按通用展示体积上限裁剪/外置，不引入定制脱敏策略）。
- **宿主机耦合 sidecar 迁移**：`file_history_snapshot` 文件历史备份（rewind 前镜像）、子 Agent `agent-*.jsonl`、本地 `attachments/` 目录与 `.ledger.jsonl` 不作为可执行状态迁移。
- **1 GiB 会话在私有 Journal 中全量保留压缩前历史**：默认情况下，已被有效 `chat_compression` 覆盖的冷轮次保存在公开展示层与 O(1) 工具详情中，不写入 `ma_session_journal_tx`（热/冷边界见第 5.4 节）。

## 3. 已验证的现有代码基线

| 组件                                                                                                                        | 现状                                                                                                                                                                                                                                                                               | 设计含义                                                                                                                                                                                             |
| --------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ToolPublicationObjectStore` 与 `AliyunToolPublicationObjectStore`（`packages/managed-agent-server/contracts`、`adapters`） | 私有且关闭版本控制的 OSS Bucket；已支持 `putIfAbsent`、`presign(key, GET\|PUT, exp)`、`open`、`openRange`、`deleteIfPresent`                                                                                                                                                       | 扩展带默认抛异常实现的分片方法（`initiateMultipartUpload`、`presignPart`、`completeMultipartUpload`、`abortMultipartUpload`、`objectSize`），仅在 `adapters` 中实现（满足 `ModuleArchitectureTest`） |
| `ma_operation` 与 `ma_request_receipt`（`V1__managed_schema.sql`..`V7__add_phase_timings.sql`、`ManagedSchemaContract`）    | 已有带 `claim_owner`、`claim_generation`、`claim_until`、`attempt_count`、`deadline`、`request_json`、`result_json` 的持久化异步操作表；闭合 CHECK 约束 `ck_ma_operation_kind` 与 `ck_ma_request_namespace`                                                                        | 直接复用 `ma_operation` 承载 `SESSION_IMPORT`，不新建第二套编排表；新增增量 Flyway 迁移 `V8__session_import.sql` 更新 CHECK 约束并同步 `ManagedSchemaContract`                                       |
| `HarnessWorkPoll` 与 `hosted-harness-work-poll.ts`                                                                          | 纯拉调度（`POST /internal/managed-harness-work/v1/poll`、`:reply`），已支持无会话 `WorkRequest`（`sessionId = null`），`REPLY_TIMEOUT_MS = 10s`                                                                                                                                    | 下发短平快的 `POST /internal/hosted-session-imports/start` 拉取请求并立即返回 `202 Accepted`；拉取上报独立 `importSlots`，避免 1 GiB 导入占满 `turnSlots` 或 `coldOpenLimit`                         |
| `ManagedSessionRecordSink` 与 `LocalManagedSessionAuthority`（`packages/core/src/managed-runtime/`）                        | 已能将 `ChatRecord`（`user`、`assistant`、`tool_result`、`custom_title`、`turn_result`、`chat_compression` 等）写入私有日志；强制校验 `record.sessionId === sessionKey.sessionId`，且 `context.compacted` 要求 `activation` 主体与 `fromSequence >= 1, toSequence >= fromSequence` | 导入期间安装临时 `activation`（`epoch = 1`、`sequence = 1`），使 `context.compacted`（`fromSequence = 1, toSequence = 1`）、`message.committed`、`turn.settled` 零修改通过全部权威校验               |
| `hosted-harness-session/turn.ts`（`#L812-L836`）                                                                            | 绑定 Workspace（有 `session.toolProfile`）时，仅保留 `type === 'system'` 或 `settledPrompts.has(entry.daemonPromptId)` 的历史记录                                                                                                                                                  | 导入必须按轮次分配确定性 `turnId`/`promptId`（写入 `daemonPromptId`），并为每个热轮次提交 `turn.settled`                                                                                             |
| `managed-message-chunks.ts` 与 `http-managed-session-store.ts`（`#L1076-L1095`）                                            | >64 KiB `ChatRecord` 被预切为 60 KiB inline 分片，绕过了 `OSS_OBJECT` 外置路径                                                                                                                                                                                                     | 在 `publishManagedMessageBody` 中增加云端 OSS 直写分支：当 `resources` 声明支持 OSS 外置时，>64 KiB `managed-message` 直接写单个 `OSS_OBJECT`                                                        |
| `ProjectedMessageParts.java`、`AgentMessageProjection.java`（`#L756-L786`）与 `ChildMessageBodyText.java`                   | >64 KiB 的 `ma_message` 正文硬编码落 `ma_resource` 的 `MYSQL_INLINE`；`AgentMessageProjection.readParts` 与 `ChildMessageBodyText.read` 均仅读 `inline_bytes`                                                                                                                      | 扩展 `ProjectedMessageParts` 在对象存储开启时以 `OSS_OBJECT` 写入 `managed-message-parts`，并由 `AgentMessageProjection.readParts` 与 `ChildMessageBodyText.read` 共享统一的 `OSS_OBJECT` 读取逻辑   |
| `JdbcManagedToolDetailsStore.java`                                                                                          | 关联 `ma_message` 与 `ma_turn` 后，倒扫最多 512 个事务 / 8 MiB 的 `ma_session_journal_tx`                                                                                                                                                                                          | 增加 O(1) 快速路径：若 `ma_message.attributes_json` 含 `importedToolDetailsRef`，直接从 `ma_resource`（`OSS_OBJECT` 或 `MYSQL_INLINE`）读取有界 `WebShellToolDetails`                                |
| `SessionResourceCollectionCollector` 与 `ManagedProjectionResourceCollector`                                                | 当前仅回收 `MYSQL_INLINE` 资源与 deliverable OSS 对象，未回收通用 `OSS_OBJECT` 会话/投影资源                                                                                                                                                                                       | 扩展 GC 回收器删除无引用的 `OSS_OBJECT`（涵盖已删除会话、失败导入与过期暂存文件）                                                                                                                    |

## 4. 总体架构与端到端数据流

```mermaid
flowchart TD
  Client["客户端 / WebShell / SDK"]
  JavaAPI["Java 控制面 API (Public & WebShell)"]
  DB[("MySQL (ma_operation, ma_session, ma_turn, ma_message, ma_session_journal_tx, ma_resource)")]
  OSS[("阿里云 OSS (私有 Bucket)")]
  Coord["SessionImportCoordinator (Java)"]
  Poll["HarnessWorkPoll (纯拉模式)"]
  Worker["Hosted Harness 导入 Worker (TS / Core)"]

  Client -->|"1. 发起导入 (Idempotency-Key)"| JavaAPI
  JavaAPI -->|"创建 ma_operation (AWAITING_UPLOAD) + 分配暂存 Key"| DB
  JavaAPI -->|"初始化分片上传 / 签发预签名 PUT"| OSS
  JavaAPI -->|"返回 importId + 上传计划"| Client

  Client -->|"2. 直传 OSS 单次 PUT / 分片上传 (最高 1 GiB)"| OSS

  Client -->|"3. 完成上传并启动导入"| JavaAPI
  JavaAPI -->|"合并分片 + HEAD 校验文件大小"| OSS
  JavaAPI -->|"创建 ma_session (IMPORTING) + ma_operation (QUEUED)"| DB
  JavaAPI -->|"202 Accepted (importId, sessionId)"| Client

  Coord -->|"4. 认领 ma_operation 租约"| DB
  Coord -->|"入队 SESSION_IMPORT_START 任务"| Poll
  Poll -->|"Worker 拉取任务 (importSlots)"| Worker
  Worker -->|"202 Accepted (异步任务已启动)"| Poll

  Worker -->|"5a. 两遍流式读取 (预签名 GET / Range 代理)"| OSS
  Worker -->|"5b. 批量提交公开转录 (ma_turn, ma_message, OSS 工具详情)"| JavaAPI
  JavaAPI -->|"单事务幂等落库 + 推进断点"| DB
  JavaAPI -->|"外置 >64 KiB 消息正文与工具详情"| OSS

  Worker -->|"5c. 热上下文写入私有 Journal (HttpManagedSessionStore)"| JavaAPI
  JavaAPI -->|"提交 genesis、压缩锚点、热轮次并 seal"| DB
  JavaAPI -->|"外置 >64 KiB 热记录正文"| OSS

  Worker -->|"6. import:complete (ImportReport)"| JavaAPI
  JavaAPI -->|"原子翻转: ma_session IMPORTING -> ACTIVE, ma_operation SUCCEEDED"| DB
  JavaAPI -->|"异步删除 OSS 暂存 JSONL"| OSS
```

### 职责与所有权边界

| 层级                                        | 负责                                                                                                                                                                                                                                                        | 严禁负责                                                                |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| **客户端 / WebShell / SDK**                 | 选择本地 `.jsonl` 文件、直传 OSS 单次/分片 PUT、轮询 `importId` 状态、展示诊断报告                                                                                                                                                                          | 通过 Java HTTP 请求体上传 1 GiB 文件，或自行构造私有 Managed 记录       |
| **Java 控制面**                             | 租户/Actor/Workspace 准入校验、`Idempotency-Key` 幂等回执、OSS 暂存生命周期与预签名、`ma_operation` 租约围栏与崩溃重试、公开批次原子落库（`ma_turn`/`ma_message`/`ma_resource`）、会话原子激活（`IMPORTING -> ACTIVE`）、暂存与退场会话 GC                  | 解析 `ChatRecord` 语义、重建 `parentUuid` 图，或合成私有 Journal 事务   |
| **Hosted Harness 导入 Worker（TS / Core）** | 流式 JSONL 断行（`parseLineTolerant`）、`validateTranscriptRecord`、活跃主链提取、Turn 归组与 `daemonPromptId` 规范化、冷热切分、构造公开批次与有界 `WebShellToolDetails`、通过 `LocalManagedSessionAuthority` + `HttpManagedSessionStore` 写入私有 Journal | 持有数据库凭据或长期 OSS AK/SK、读取宿主机任意路径，或拉起 Runtime 容器 |
| **阿里云 OSS（私有）**                      | 短期暂存 1 GiB 原始 JSONL、>64 KiB 热消息正文（`managed-message`）、>64 KiB 公开消息正文（`managed-message-parts`）、`managed-imported-tool-details` 工具详情包                                                                                             | 充当排序权威、写入围栏或幂等状态机                                      |

## 5. 详细子系统设计

### 5.1 两阶段上传与异步操作状态机

为兼顾几 KiB 小文件与 1 GiB 超大文件，导入采用**三步公开生命周期**，底层统一由单条持久化 `ma_operation` 记录驱动（`operation_kind = 'SESSION_IMPORT'`、`scope_kind = 'TENANT'`）：

```mermaid
stateDiagram-v2
  [*] --> AWAITING_UPLOAD: POST /session-imports (发起导入)
  AWAITING_UPLOAD --> EXPIRED: 上传超时 (默认 1h)
  AWAITING_UPLOAD --> CANCELLED: POST .../cancel
  AWAITING_UPLOAD --> QUEUED: POST .../start (合并分片 + 校验大小)
  QUEUED --> INDEXING: Harness Worker 认领并启动
  INDEXING --> INGESTING_PUBLIC: 主链与冷热计划构建完成
  INGESTING_PUBLIC --> INGESTING_JOURNAL: 全部公开批次提交完成
  INGESTING_JOURNAL --> FINALIZING: 热日志提交并 seal 完成
  FINALIZING --> SUCCEEDED: ma_session IMPORTING -> ACTIVE
  INDEXING --> FAILED: 非法 JSONL / 不可重试拒绝
  INGESTING_PUBLIC --> FAILED: 超出限额 / 重试耗尽
  INGESTING_JOURNAL --> FAILED: 日志提交拒绝 / 重试耗尽
  FINALIZING --> FAILED: 完整性校验不匹配
  QUEUED --> CANCELLED: POST .../cancel
  INDEXING --> CANCELLED: POST .../cancel
  INGESTING_PUBLIC --> CANCELLED: POST .../cancel
  INGESTING_JOURNAL --> CANCELLED: POST .../cancel
  SUCCEEDED --> [*]
  FAILED --> [*]
  CANCELLED --> [*]
  EXPIRED --> [*]
```

#### 为何在 `start`（而非 `initiate`）时以 `status = 'IMPORTING'` 创建 `ma_session`

1. **`start` 之前（`AWAITING_UPLOAD`）**：不创建 `ma_session` 行。用户中途关掉浏览器标签页不会留下任何孤儿会话，仅在 1 小时上传 TTL 到期后中止 OSS 分片上传/删除暂存对象。
2. **`start` 时刻（`QUEUED`）**：Java 原子创建 `ma_session`（`status = 'IMPORTING'`、`session_kind = 'PUBLIC'`，固化 Workspace / AgentDefinition / model / approval 绑定）及 `ma_event_stream`（`last_sequence = 0, covered_sequence = 0, replay_floor_sequence = 0`）。
   - 所有既有会话读写与变更路径（`listSessions`、`getSession`、`submitTurn`、`rename`、`archive`、`close`、`delete`、`transcript`、`events/stream`、`acp`）必须过滤或拒绝 `status = 'IMPORTING'`（当前仅过滤 `status <> 'DELETED'` 的 `AgentSessionQueries.listSessions` 需改为 `status NOT IN ('DELETED', 'IMPORTING')`；直接按普通公开/WebShell 会话路由访问统一返回 `404 session_not_found`，防止未完成导入的半成品被暴露或接收新 Turn）。
   - 由于 `INGESTING_PUBLIC` 与 `INGESTING_JOURNAL` 阶段 `(tenant_id, session_id)` 已真实存在，所有 `ma_turn`、`ma_message`、`ma_session_head`、`ma_session_journal_tx`、`ma_resource` 与 `ma_resource_ref` 均直接挂在目标 `session_id` 名下。
   - 若导入失败或被取消，Java 将 `ma_session` 置为 `status = 'DELETED', deleted_at = now, retired_at = now`，删除 OSS 暂存文件，并复用既有 `SESSION_RESOURCE_GC` 彻底回收已写入的 SQL 行与 OSS 对象。

### 5.2 Public 与 WebShell HTTP API 契约

所有路由均遵循标准租户/Actor 鉴权（`SignatureAuthFilter` / `TrustedActorHeaderFilter`），并同步纳入 `managed-agent-public-api.openapi.json` 与 `SurfaceRegistry`。新增 `SurfaceRegistry.Capability` 枚举值：`SESSION_IMPORT_CREATE`、`SESSION_IMPORT_GET`、`SESSION_IMPORT_CANCEL`。

#### Public API（`/v1/agents/session-imports`）

| 方法与路径                                               | Capability              | 用途                                                                                                                                                                                                                                                                                                                                                  |
| -------------------------------------------------------- | ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /v1/agents/session-imports`                        | `SESSION_IMPORT_CREATE` | 发起导入（必填 `Idempotency-Key`）。校验 Workspace（`canCreateSession`）、AgentDefinition、模型/审批策略及 `expectedBytes`（`1 <= expectedBytes <= maxImportBytes`，默认 1 GiB）。分配 `importId`、`sessionId` 与 OSS 暂存 Key，返回上传计划（≤ 64 MiB 为 `single_put`，> 64 MiB 为 `multipart`，分片 `partSizeBytes = 16 MiB` 并附首批预签名 URL）。 |
| `POST /v1/agents/session-imports/{importId}/upload-urls` | `SESSION_IMPORT_CREATE` | 在 `AWAITING_UPLOAD` 状态下为指定 `partNumbers`（1..64）按需续签短期（15 分钟）预签名 `PUT` URL，支持大文件断点续传与 URL 过期刷新。                                                                                                                                                                                                                  |
| `POST /v1/agents/session-imports/{importId}/start`       | `SESSION_IMPORT_CREATE` | 结束 OSS 上传（分片模式传入 `parts: [{ partNumber, etag }]`，可选 `sha256`），通过 OSS `HEAD` 校验实际文件字节数，创建 `ma_session (IMPORTING)` 并入队异步导入（返回 `202 Accepted`）。同摘要重复调用幂等。                                                                                                                                           |
| `GET /v1/agents/session-imports/{importId}`              | `SESSION_IMPORT_GET`    | 查询导入状态、`phase`、进度计数（`processedBytes`、`totalBytes`、`importedTurns`、`totalTurns`）、目标 `sessionId`（`SUCCEEDED` 后可用）、`ImportReport`（`diagnostics`）与 `failureCode`。严格按 `(tenantId, actorId)` 隔离。                                                                                                                        |
| `POST /v1/agents/session-imports/{importId}/cancel`      | `SESSION_IMPORT_CANCEL` | 幂等取消等待上传或执行中的导入，中止 OSS 分片/删除暂存对象，并退场任何 `IMPORTING` 会话。                                                                                                                                                                                                                                                             |

#### WebShell 镜像路由（`/api/agent/web-shell/v1/session-imports/*`）

遵循 WebShell 统一 POST RPC 约定：

- `POST /api/agent/web-shell/v1/session-imports/create`
- `POST /api/agent/web-shell/v1/session-imports/upload-urls`
- `POST /api/agent/web-shell/v1/session-imports/start`
- `POST /api/agent/web-shell/v1/session-imports/get`
- `POST /api/agent/web-shell/v1/session-imports/cancel`

#### 核心请求与响应结构

`POST /v1/agents/session-imports` 请求体：

```json
{
  "agentId": "qwen-code",
  "agentRevision": "1",
  "title": "Optional override title",
  "workspace": { "workspaceId": "ws_123", "cwdRelative": "." },
  "modelId": "optional-catalog-model-id",
  "approvalMode": "default",
  "sourceFormat": "qwen-chat-record-jsonl/1",
  "expectedBytes": 104857600,
  "expectedSha256": "optional-64-hex",
  "hotContextMode": "auto_compaction_cutoff"
}
```

- `sourceFormat`：闭合枚举，首期仅支持 `"qwen-chat-record-jsonl/1"`。
- `hotContextMode`：默认 `"auto_compaction_cutoff"`（私有日志从最后一次有效 `chat_compression` 或有界尾部热窗口起始）。
- `initiate` 响应示例：

```json
{
  "importId": "imp_019...",
  "state": "pending",
  "phase": "awaiting_upload",
  "expiresAt": 1797691200000,
  "upload": {
    "mode": "multipart",
    "partSizeBytes": 16777216,
    "partCount": 7,
    "urls": [
      {
        "partNumber": 1,
        "url": "https://...",
        "method": "PUT",
        "headers": { "Content-Type": "application/octet-stream" },
        "expiresAt": 1797688500000
      }
    ]
  }
}
```

- `GET /v1/agents/session-imports/{importId}` 在 `SUCCEEDED` 时的响应示例：

```json
{
  "importId": "imp_019...",
  "state": "succeeded",
  "phase": "completed",
  "sessionId": "550e8400-e29b-41d4-a716-446655440000",
  "progress": {
    "processedBytes": 1073741824,
    "totalBytes": 1073741824,
    "importedTurns": 3842,
    "totalTurns": 3842
  },
  "report": {
    "sourceSessionId": "orig-uuid-from-jsonl",
    "activeRecords": 18420,
    "droppedBranchRecords": 612,
    "skippedMalformedLines": 1,
    "skippedOversizedLines": 0,
    "skippedUnsupportedRecords": 438,
    "hotTurns": 46,
    "coldTurns": 3796,
    "hotBoundaryKind": "source_chat_compression",
    "truncatedDisplayItems": 14,
    "closedDanglingToolCalls": 0,
    "diagnostics": [
      {
        "code": "unsupported_subtype_skipped",
        "subtype": "file_history_snapshot",
        "count": 412
      },
      { "code": "cold_turns_excluded_from_private_journal", "count": 3796 }
    ]
  }
}
```

### 5.3 控制面 ↔ Hosted Harness 内部纯拉协作协议

为保持纯拉调度（`HarnessWorkPoll`）且避免 1 GiB 长耗时任务卡死 `REPLY_TIMEOUT_MS = 10s` 或挤占在线对话槽位：

1. **独立的 Harness 导入槽位（`importSlots`）**：
   - 在 `HarnessWorkPoll` 轮询请求中扩展可选字段 `freeImportSlots: number`（单 Harness 实例默认 `2`，与 `freeTurnSlots` 及 `coldOpenLimit` 严格隔离）。
   - `SessionImportCoordinator` 按数据库时间租约（`claim_until = now + 60s`，每 15 秒续约）认领到期的 `SESSION_IMPORT` 操作（`phase IN ('QUEUED', 'INDEXING', 'INGESTING_PUBLIC', 'INGESTING_JOURNAL', 'FINALIZING')`），并入队一条无会话 `WorkRequest`：
     - `method = "POST"`、`path = "/internal/hosted-session-imports/start"`
     - 请求体：`{ importId, tenantId, workspaceId, sessionId, claimGeneration, source: { url?, internalSourcePath, byteLength, expectedSha256? }, sessionConfig: { agentDefinition, toolProfile, approvalMode, modelConfigDigest, cwd, ... }, store: ManagedSessionStoreConnection, checkpoint: { phase, nextPublicBatchIndex, lastPublicSequence, nextHotRecordIndex, journalRevision }, limits: { maxLineBytes, maxRecords, hotJournalMaxBytes, hotJournalMaxTurns } }`。
2. **立即 `202 Accepted` + Worker 主动回调内部存储接口**：
   - Harness 收到请求后校验并提交到有界导入执行器（`importSlots`），毫秒级返回 `202 Accepted`。
   - 后续所有进度与写入均通过 `/internal/managed-session-store/v1/session-imports/{importId}/*` 内部鉴权路由完成（校验操作级签名/令牌与 `claimGeneration`，绝不对外暴露）：
     - `GET  .../source`（当 Harness 无法直连 OSS 预签名 GET 时的回退流式 `Range: bytes=start-end` 代理，底层带租约守卫调用 `ToolPublicationObjectStore.openRange`）
     - `POST .../heartbeat`（续约 `ma_operation.claim_until`，上报 `phase` 与 `processedBytes`，并返回 `{ cancelled: boolean }` 供 Worker 及时中止）
     - `POST .../public-batches`（单 MySQL 事务幂等提交一批 `ma_turn` + `ma_message` + `managed-imported-tool-details` 并推进 `ma_operation` 断点）
     - 复用既有 `/internal/managed-session-store/v1/sessions/{sessionId}/writers:acquire`、`/resources:allocate`、`/resources/{id}:upload`、`/resources/{id}:finalize`、`/transactions:commit`、`/writers:seal`（写入有界热上下文私有日志）
     - `POST ...:complete`（校验已 seal 的私有日志头与公开轮次数，原子将 `ma_session` 从 `IMPORTING` 翻转为 `ACTIVE`，置 `ma_operation` 为 `SUCCEEDED`，触发删除 OSS 暂存文件）
     - `POST ...:fail`（落盘终态 `failure_code` 与 `diagnostics`，退场 `IMPORTING` 会话并触发 GC）
3. **崩溃恢复与租约围栏**：
   - 每次内部回调校验 `claim_owner` + `claim_generation` + `claim_until > SQL_NOW`。租约过期后的僵尸 Worker 会收到 `409 import_claim_superseded` 并主动退出。
   - 替代 Harness Worker 认领操作后（`claim_generation + 1`），读取持久化 `checkpoint`（`nextPublicBatchIndex`、`lastPublicSequence`、`journalRevision`）幂等续跑，不产生重复轮次、重复消息或重复日志修订。

### 5.4 流式 JSONL 规范化与冷热切分算法（Core / TS）

所有 JSONL 解析与规范化逻辑集中在 `packages/core/src/managed-runtime/managed-session-jsonl-import.ts`，复用现有 `parseLineTolerant`（`utils/jsonl-utils.ts`）与 `validateTranscriptRecord`（`utils/transcript-records.ts`）。

#### Pass 1：流式轻量索引与活跃主干链提取

1. **流式按行扫描**：按 `256 KiB` 块流式读取 OSS 源文件，使用 `StringDecoder('utf8')`。
   - 记录每个物理行的精确字节偏移（`byteOffset`、`byteLength`）。
   - **单行字节硬限**：`MAX_IMPORT_LINE_BYTES = 16 MiB`（可配置）。超过该上限的行直接流式跳过而不分配 JS 字符串，递增 `skippedOversizedLines` 并写入诊断。
   - **记录总数硬限**：`MAX_IMPORT_RECORDS = 500_000`。超限直接失败返回 `400 import_record_limit_exceeded`。
   - **增量 SHA-256 校验**：Pass 1 顺带计算全文件 SHA-256；若调用方声明了 `expectedSha256` 且不匹配，在任何数据库写入前直接以 `400 source_digest_mismatch` 拒绝。
2. **紧凑索引（严格控内存）**：
   - 每条合法记录仅记录最小图元数据：`(lineIndex, byteOffset, byteLength, uuid, parentUuid, type, subtype, timestampMs, hasCompressedHistory, daemonPromptId)`。
   - ≤ `100,000` 条记录使用紧凑数组驻留内存（约 12 MiB）；超过 `100,000` 条溢出到 Worker 本地临时索引文件（`finally` 中删除），确保即使面对 500,000 行的 1 GiB 文件，单任务 **RSS 增量 ≤ 64 MiB**。
   - 同时提取活跃链上最新的 `custom_title` 以及原始 `sourceSessionId`（首条合法记录的 `sessionId`）。
3. **活跃主干链提取**：
   - 从最后一条合法非孤立对话记录沿 `parentUuid` 反向回溯（带环检测，遇到 `session_clear` 按语义截断），得到有序活跃主链 `A[0..N-1]`。
   - 非主链记录（rewind 废弃分支、重复分支）计入 `droppedBranchRecords` 并跳过。
   - 若 `A` 中没有任何 `user` 或 `assistant` 记录，以 `400 empty_import_transcript` 拒绝。

#### 记录分类与清洗矩阵

| 源 `ChatRecord` `type` / `subtype`                                                                                                                                                                                                                                                      | 公开层（`ma_turn` / `ma_message`）                                                                              | 私有热 Journal                                                                                                                          | 处理规则                                                                                                                               |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `user`（普通或 `mid_turn_user_message`）                                                                                                                                                                                                                                                | 普通 `user` 开启新 `ma_turn`，并生成 `ma_message`（`role='user'`、`input_text`）                                | `message.committed`（重写 `sessionId`、写入 `daemonPromptId`）                                                                          | 完整保留；展示文本 > 2 MiB 时正文预览截断、原文存 OSS；二进制 `inlineData` 从 `ma_message` 剥离为附件提示                              |
| `assistant`（普通）                                                                                                                                                                                                                                                                     | 生成 `ma_message`（`role='assistant'`、`output_text` + `reasoning`），每个 `functionCall` 生成 `tool_call` item | `message.committed`                                                                                                                     | 完整保留；`thought: true` 映射到 `reasoning`，普通文本映射到 `output_text`                                                             |
| `tool_result`（普通或 `code_mode_tool_result`）                                                                                                                                                                                                                                         | 更新配对 `tool_call` 状态（`completed`/`failed`）并填充 O(1) `WebShellToolDetails`                              | `message.committed`                                                                                                                     | 按 `functionResponse.id === functionCall.id` 配对；文末悬空无配对的 `functionCall` 自动补齐取消/中断 `tool_result` 以满足 LLM 协议约束 |
| `system` / `chat_compression`（含合法 `compressedHistory`）                                                                                                                                                                                                                             | 按既有 Managed 行为处理（不生成普通消息气泡）                                                                   | `context.compacted`（锚定**热上下文起点**）                                                                                             | 最后一个有效 `chat_compression` 作为私有日志起点                                                                                       |
| `system` / `custom_title`                                                                                                                                                                                                                                                               | 更新最终 `ma_session.title`（若调用方未显式覆写）                                                               | `domain.committed`（`session_metadata`）                                                                                                | 以活跃链最后一条标题为准                                                                                                               |
| `system` / `turn_result`                                                                                                                                                                                                                                                                | 更新 `ma_turn.status`（`COMPLETED` / `CANCELLED` / `FAILED`）                                                   | `turn.settled`                                                                                                                          | 若某轮缺失 `turn_result`，导入器合成已结算记录（`state: 'completed'`），保证 `turn.ts` 的 `settledPrompts` 放行                        |
| `system` / `microcompaction`、`slash_command`、`at_command`、`input_rejected`、`turn_attempt`（不含 `memory_catalog_snapshot` / `permission_context_snapshot`）                                                                                                                         | 不生成普通公开气泡                                                                                              | 热窗口内且 `ManagedSessionRecordSink.canCarry()` 接受的予以保留；显式跳过源端 `memory_catalog_snapshot` / `permission_context_snapshot` | 防止旧本地宿主权限/记忆快照污染云端新 Workspace 上下文                                                                                 |
| `system` / `file_history_snapshot`、`ui_telemetry`、`attribution_snapshot`、`session_source`、`goal_state`、`branch_checkpoint`、`rewind`、`session_sources_snapshot`、`generated_ui_state`、`agent_mention`、`agent_message`、`notification`、`cron`、`realtime_message`、未知 subtype | 跳过并记录到 `report.diagnostics`                                                                               | 跳过并记录到 `report.diagnostics`                                                                                                       | 不因单条不兼容记录中断整文件导入；不引入宿主机强耦合状态                                                                               |

#### 确定性 Turn 归组与 `settledPrompts` 对齐

将活跃主链 `A` 划分为确定性轮次 `T[0..M-1]`：

- 每条普通 `user` 记录开启新轮次 `T[i]`：
  - `turnId = "turn_imp_" + String(i + 1).padStart(6, '0')`
  - `promptId = "imp_" + sha256(targetSessionId).slice(0, 24) + "_" + String(i + 1).padStart(6, '0')`（恒定 35 字符 ≤ `ma_turn.prompt_id VARCHAR(64)`，崩溃续跑完全确定性，且跨会话/重复导入全局唯一，严格满足 `uk_ma_turn_prompt_id`；绝不复用源文件中的原始 `daemonPromptId`）
- 直至下一条普通 `user` 记录前的全部 `assistant`、`tool_result`、`mid_turn_user_message` 与尾随 `turn_result` 均归属 `T[i]`，统一写入 `record.daemonPromptId = T[i].promptId` 与 `record.sessionId = targetSessionId`。
- 若截断/异常文件开头存在无归属的孤立 `assistant`/`tool_result`，记入诊断并跳过或归入首个合成轮次。
- **悬空工具调用闭合**：若末轮以无配对 `functionResponse` 的 `assistant` `functionCall` 结束，导入器在热日志补写一条合成 `tool_result`（`{ error: "Tool call did not complete before session import." }`）并将公开 `tool_call` 状态标为 `cancelled`，确保下轮调用 Gemini/OpenAI/Anthropic API 协议合法。
- 每个热轮次 `T[i]` 末尾提交 `turn.settled` 事件（`payload.turnId = T[i].promptId`、`outcome = 'completed' | 'cancelled' | 'failed'`），完全满足 `hosted-harness-session/turn.ts#L826-L836`。

#### 冷热切分策略（1 GiB 性能保障核心）

设 `H_max_bytes = 16 MiB`（通过 `qwen.managed-agent.session-import.hot-journal-max-bytes` 配置，硬上限 `32 MiB`）、`H_max_turns = 200`（可配置）。

1. **情况 1 — 普通中小会话（无 `chat_compression`，且活跃热记录总量 ≤ `H_max_bytes` 且 ≤ `H_max_turns`）**：
   - `hotBoundaryKind = "full_history"`。
   - `hotStartTurnIndex = 0`：**100% 轮次同时进入公开层与私有日志**，零信息损失。
2. **情况 2 — 源文件包含一个或多个有效 `chat_compression` 记录**：
   - 取活跃主链 `A` 中**最后一个**有效 `chat_compression` 记录 `C`（含非空 `compressedHistory`）。
   - `C` 之前的全部轮次作为**冷轮次**（完整写入公开层 `ma_turn` + `ma_message` + O(1) 工具详情，不写入 `ma_session_journal_tx`）。
   - 若 `C` 及其后的尾部轮次满足 `H_max_bytes` 与 `H_max_turns`：
     - `hotBoundaryKind = "source_chat_compression"`。
     - 私有日志在临时 `activation.changed`（sequence = 1）之后，直接提交携带 `C` 的 `context.compacted`（`fromSequence = 1, toSequence = 1, replacedMessageIds = []`），再依次写入 `C` 之后的每个热轮次。
     - 由于 `buildSessionHistoryFromConversation()` 本身就从最后一次 `chat_compression.compressedHistory` 起重建模型输入，**恢复后的模型上下文与原本地 daemon 发给模型的输入 100% 等价**。
3. **情况 3 — 无 `chat_compression`（或 `C` 之后尾部仍超出 `H_max_bytes` / `H_max_turns`）**：
   - `hotBoundaryKind = "bounded_tail_window"`。
   - 从最新轮次 `T[M-1]` 向前按**完整轮次**选取可装入预算的最长后缀 `T[k..M-1]`（若单条尾部 `tool_result` 自身超过 `4 MiB`，仅在热日志副本中截断其工具输出文本并加注 `[truncated on import; full output in public transcript]`，同时保留合法 JSON 结构）。
   - 在私有日志起始处提交一条合成 `context.compacted` 记录，其 `compressedHistory` 包含结构化的前序冷轮次省略说明（`T[0..k-1]`，共 `k` 轮），随后完整写入热轮次 `T[k..M-1]`。
   - 在 `ImportReport.diagnostics` 中显式报告 `hotBoundaryKind = "bounded_tail_window"` 与 `coldTurns = k`。

### 5.5 公开层批量直写与 O(1) 工具详情查询

#### 导入期绕过 `MessageMaterializer`

为避免向单线程 `MessageMaterializer`（200 事件/轮）倾倒数十万条 `ma_public_event` 造成 MySQL 双倍写放大与跨租户饿死，`SessionImportPublicBatchWriter` 按批原子提交：

1. `FOR UPDATE` 锁定 `ma_operation`，校验 `claim_owner`、`claim_generation`、`claim_until > SQL_NOW`、`state = 'RUNNING'`，并检查 `nextBatchIndex == batchIndex`（`<` 幂等回放，`>` 返回 `409`）。
2. 从 `checkpoint.lastPublicSequence + 1` 起分配单调公开 `sequence`，同步推进 `ma_event_stream.last_sequence`、`covered_sequence` 与 `replay_floor_sequence`（使生成列 `is_projection_pending = 0` 与 `is_replay_floor_pending = 0` 同时保持为 0，`MessageMaterializer` 与 replay-floor 后台任务均零负载，且低于导入区间的 SSE 重连游标会自动回退到 `transcript/query`）。
3. 批量写入 `ma_turn`（`status = 'COMPLETED'`、`input_json` 限制 ≤ 64 KiB、`payload_digest`、`gmt_create`、`completed_at`）。
4. 对批内每条 `ma_message`：
   - 限制单条展示文本序列化后不超过 `MAX_IMPORTED_MESSAGE_BYTES = 2 MiB`（远低于 `AgentMessageProjection.MESSAGE_PAGE_BYTES = 8 MiB`，杜绝 `413 message_page_too_large`）。
   - `parts_json <= 64 KiB`：直接内联存在 `ma_message.parts_json`。
   - `parts_json > 64 KiB`（最高 `2 MiB`）：在 SQL 事务前先通过 `ToolPublicationObjectStore.putIfAbsent` 写 OSS，事务内写入 `ma_resource(kind = 'managed-message-parts', storage_kind = 'OSS_OBJECT')` 并关联 `ma_resource_ref(owner_kind = 'MESSAGE')` 与 `ma_message.body_resource_ref`。
5. 对批内所有 `tool_call`：
   - 将该批所有有界 `WebShellToolDetails`（输入 ≤ 4 KiB，输出/错误经 `ManagedToolResultProjector.boundPreview` 限幅，含可选 `shellResult`）打包为一个不可变 JSON 资源（`kind = 'managed-imported-tool-details'`，schema version 1，`{ "entries": { "<itemId>": { input, inputStatus, output, error, truncated, resultStatus, media, shellResult } } }`）。
   - > 64 KiB 写 `OSS_OBJECT`，否则写 `MYSQL_INLINE`，通过 `ma_resource_ref(owner_kind = 'MESSAGE')` 关联。
   - 在每条 `tool_call` 的 `ma_message.attributes_json` 中写入 `"importedToolDetailsRef": { "resourceId": "<rid>", "entryKey": "<itemId>" }`。
6. 同事务更新 `ma_operation.result_json` 断点（`nextBatchIndex`、`lastPublicSequence`、`importedTurns`、`importedMessages`）。

#### O(1) 工具详情读取路径（`JdbcManagedToolDetailsStore`）

在 `JdbcManagedToolDetailsStore.read(tenant, workspace, session, itemId)` 中：

1. 照常读取 `ma_message.attributes_json`。
2. **新增 O(1) 快速路径**：若 `attributes` 包含 `importedToolDetailsRef`（`resourceId`、`entryKey`）：
   - 校验该 `resourceId` 归属 `(tenant, session)`，且 `kind = 'managed-imported-tool-details'`、`state = 'REFERENCED'`、`deletion_operation_ref IS NULL`（同时支持 `MYSQL_INLINE` 与经 `ToolPublicationObjectStore.open` + SHA-256 校验的 `OSS_OBJECT`）。
   - 取出 `entries[entryKey]` 并直接返回 `WebShellToolDetails`，**无需扫描 `ma_session_journal_tx`**。
3. 否则保持既有倒扫私有日志路径不变，完全兼容在线生成的工具调用。

### 5.6 云端运行时存储与投影底座补齐（共享优化）

三项向后兼容的小范围底座改造，可让导入会话与普通长期云端会话一并免受大消息退化影响：

1. **`publishManagedMessageBody` 在 OSS 开启时直写 `OSS_OBJECT`**（`packages/core/src/managed-runtime/managed-message-chunks.ts` + `http-managed-session-store.ts`）：
   - 在 `ManagedSessionResourceStore` 接口增加可选只读属性 `supportsExternalObjects?: boolean`（当服务端声明 `sessionResources.enabled = true` 时在 `HttpManagedSessionResourceStore` 置为 `true`）。
   - 当 `supportsExternalObjects === true` 且 `body.byteLength > 64 KiB` 时，直接发布单个 `managed-message` 资源（自动走既有 `resources:allocate` → `:upload` → `:finalize` 落 `OSS_OBJECT`），不再预先切成 60 KiB 碎片塞入 MySQL，也消除读取时的串行分片 RTT。
   - 未开启 OSS 时（本地 H2 / 纯 MySQL 部署）保留原有 60 KiB 分片路径，且读取侧完整兼容历史分片数据。
2. **模型历史投影跳过压缩点前正文**（`packages/core/src/managed-runtime/managed-session-message-projection.ts`）：
   - `scanManagedModelEvents` 在 `options.includeCompactions === true`（即 `projectModelRecords` / `turn.ts` 构建模型上下文）时，先在内存中扫描事件元数据定位**最后一个 `context.compacted` 序列号 `lastCompactionSeq`**，并确认其后不存在 `branch.switched` 事件。
   - 满足该条件时，跳过所有 `event.sequence < lastCompactionSeq` 的 `message.committed` 及更早 `context.compacted` 正文拉取与反序列化（`buildSessionHistoryFromConversation()` 本来就会丢弃压缩点前的历史）。
   - 普通全量只读投影 `project()` 及含分支回退的历史行为不变。
   - 收益：即使会话后续经历多轮压缩，每轮发消息都只读压缩点之后的热正文——复杂度从 O(全生命周期历史) 降至 O(活跃窗口)。
3. **`ProjectedMessageParts`、`AgentMessageProjection`、`ChildMessageBodyText` 与 GC 回收器支持 `OSS_OBJECT`**：
   - `ProjectedMessageParts`：对象存储启用且 `parts_json > 64 KiB` 时，通过 `putIfAbsent` 写 OSS 并写入 `ma_resource(storage_kind = 'OSS_OBJECT', object_key = ...)`；否则回退 `MYSQL_INLINE`。
   - `AgentMessageProjection.readParts()` 与 `ChildMessageBodyText.read()`：共享 `ProjectedMessageParts` 读取辅助方法，根据 `storage_kind` 分支，为 `'OSS_OBJECT'` 时调用 `ToolPublicationObjectStore.open()` 并校验长度与 SHA-256。
   - `SessionResourceCollectionCollector` 与 `ManagedProjectionResourceCollector`：扩展回收逻辑，对无引用的 `OSS_OBJECT` 先调用 `objects.deleteIfPresent(objectKey)` 再标 `COLLECTED`（与既有 deliverable 对象删除模式一致，`SessionResourceCollectionCollector.java#L634`）。新增 `SessionImportStagingGc` 定时任务（每 5 分钟），中止过期分片上传（超过 `deadline` 的 `AWAITING_UPLOAD`）并清理 `FAILED`/`CANCELLED`/`SUCCEEDED` 遗留的 OSS 暂存文件。

### 5.7 数据库迁移（`V8__session_import.sql`）与配置契约

沿用 `packages/managed-agent-server/persistence/src/main/resources/db/managed-schema/` 既有 `V2`–`V7` 迁移机制：

- **`V8__session_import.sql`**：
  1. 重建 `ma_operation` 上的 `ck_ma_operation_kind`，增加 `WHEN 'SESSION_IMPORT' THEN 14`。
  2. 重建 `ma_request_receipt` 上的 `ck_ma_request_namespace`，增加 `WHEN 'SESSION_IMPORT' THEN 14`。
  - 无需新增表：`ma_operation` 承载状态、租约、断点与 `ImportReport`，`ma_resource` + `ma_resource_ref` 承载全部暂存、消息正文与工具详情 OSS 引用。
- **同步 Java 契约**：
  - `ManagedSchemaContract.OperationKind` 新增 `SESSION_IMPORT`
  - `ManagedSchemaContract.ReceiptNamespace` 新增 `SESSION_IMPORT`
  - `StoreModels.OperationKind` 新增 `SESSION_IMPORT`
  - 同步更新 `ManagedSchemaDdlAlterFolder` 及 Schema 契约测试，确保 H2 与 MySQL 8.4 校验一致。
- **新增配置项（`qwen.managed-agent.session-import.*`）**（同步 `ManagedAgentProperties`、`application.yml`、`configuration-descriptions.json` 及自动生成的中英文配置参考文档）：
  - `enabled`（boolean，默认 `false` — 需同时启用 `object-storage.enabled=true` 与 `session-store.enabled=true`）
  - `max-import-bytes`（long，默认 `1073741824` = 1 GiB）
  - `upload-ttl`（Duration，默认 `PT1H`）
  - `presign-ttl`（Duration，默认 `PT15M`）
  - `part-size-bytes`（int，默认 `16777216` = 16 MiB）
  - `hot-journal-max-bytes`（int，默认 `16777216` = 16 MiB）
  - `hot-journal-max-turns`（int，默认 `200`）
  - `max-records`（int，默认 `500000`）
  - `max-line-bytes`（int，默认 `16777216` = 16 MiB）
  - `max-concurrent-per-tenant`（int，默认 `2`）
  - `max-attempts`（int，默认 `3`）

### 5.8 WebShell 与 SDK 集成

1. **OpenAPI 与类型生成**：
   - 在 `packages/managed-agent-server/contracts/src/main/resources/openapi/managed-agent-public-api.openapi.json` 中补充 Public 与 WebShell 导入端点及 Schema。
   - 通过 `npm run generate:managed-agent-api --workspace=packages/web-shell` 重新生成前端类型，禁止手改。
   - 更新 `SurfaceRegistry.java` 并重新捕获 `verification/src/test/resources/capability-parity/managed-surface.txt`。
2. **WebShell 交互界面（`ImportJsonlSessionDialog.tsx`）**：
   - 在 Managed 工作区头部/会话列表操作栏提供入口（受服务端能力门控）。
   - 复用 WebShell 共享 shadcn 原语（`Dialog` + `useWebShellPortalRoot()`、`Button`、`Progress`、`Badge`、`Alert`、`Select`），保持 React 18/19 `React.forwardRef` 兼容。
   - 前端流程：
     1. 用户选择本地 `.jsonl` 文件（使用 `File.slice()` 按片读取，浏览器绝不将 1 GiB 读入 JS 字符串）。
     2. 调用 `session-imports/create` 传入 `expectedBytes = file.size`、目标 Workspace、可选标题/模型/审批模式及新的 `Idempotency-Key`。
     3. 按片直传 OSS 预签名 URL（并发 `3` 路，展示上传进度条与取消按钮，分片失败可通过 `upload-urls` 续签重试）。
     4. 调用 `session-imports/start`，随后轮询 `session-imports/get` 展示阶段进度（解析索引 → 导入历史 → 构建上下文 → 完成激活）。
     5. 成功后展示紧凑的 `ImportReport` 摘要（导入轮次数、冷热切分说明、跳过记录诊断）并跳转至新创建的 Managed Session。
   - 提供完整 5 语种文案（`en`、`zh-CN`、`zh-TW`、`ru`、`ar`），并通过 transcript stub 隔离在只读导出包之外。

## 6. 性能与容量预算（1 GiB 原生 JSONL 基准）

以典型 **1 GiB 原生 JSONL** 为基准（4,000 轮、40,000 行、最后一次 `chat_compression` 前约 3,950 冷轮次 + 压缩后 50 热轮次 ≈ 4 MiB，夹杂多条数 MB 工具输出）：

| 指标                                          | 朴素全量导入（现有底座）                                              | 本方案（云端冷热分离 + OSS 外置）                                                                                                       |
| --------------------------------------------- | --------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| **经过 Java / 网关的上传流量**                | 1 GiB 过 SLB + Spring Boot → 超时 / OOM                               | **0 字节**经过 Java（直传 OSS 分片 `16 MiB × 64`，3–4 并发，约 15–40 秒）                                                               |
| **导入 Worker 峰值堆内存增量**                | ~3–5 GiB（全量解析）→ V8 OOM                                          | **≤ 64 MiB**（256 KiB 流式扫描 + 有界索引 + 50 轮批次）                                                                                 |
| **MySQL 持久化占用**                          | **2–4 GiB**（私有 `MYSQL_INLINE` + `ma_public_event` + `ma_message`） | **~15–40 MiB**（4,000 行 `ma_turn` + 轻量 `ma_message` 元数据/短文本 + ~50 轮热事务元数据）                                             |
| **OSS 持久化占用**                            | 0 B（被 60 KiB 分片绕过）                                             | **~300–800 MiB**（仅 >64 KiB `managed-message-parts`、`managed-imported-tool-details` 与 >64 KiB 热正文；1 GiB 暂存文件完成后立即删除） |
| **对跨租户 `MessageMaterializer` 影响**       | 写入约 20 万条事件，饿死同集群租户数分钟                              | **零影响**（`ma_message` 直写，`covered_sequence = replay_floor_sequence = last_sequence`）                                             |
| **1 GiB 端到端导入耗时**                      | 失败 / OOM                                                            | **约 45–120 秒**（OSS 上传 + 两遍流式扫描 + ~80 批公开落库 + ~5–20 批热日志提交）                                                       |
| **首次续聊冷加载耗时**                        | > 60 秒 / `loadTimeout` / 触发 128 MiB 快照拒绝                       | **< 1 秒**（私有日志仅约 4 MiB / 50 热轮次）                                                                                            |
| **每轮续聊上下文重建开销**                    | 每轮回源 ~750 MiB + 全量解析 1 GiB → OOM                              | **< 50 ms 且堆占用 < 16 MiB**（热窗口完全命中 `ManagedMessageBodyCache`）                                                               |
| **WebShell 首屏打开耗时**                     | 单条 >8 MiB 触发 `413 message_page_too_large`                         | **< 100 ms**（`ma_message` 倒序游标分页，单条上限 ≤ 2 MiB）                                                                             |
| **工具详情点击耗时（第 1 轮 / 共 4,000 轮）** | `404` / `413`（超过 512 事务 / 8 MiB 倒扫上限）                       | **< 50 ms**（通过 `importedToolDetailsRef` O(1) 直查）                                                                                  |

## 7. 安全、隔离与运维不变量

1. **租户与 Actor 隔离**：
   - `initiate` 与 `start` 均执行完整的 `(tenantId, actorId)` 与 Workspace `canCreateSession` 校验（杜绝上传期间权限被撤销导致的 TOCTOU 越权）。
   - `GET /session-imports/{importId}` 与 `cancel` 严格绑定 `(tenantId, actorId)`；不存在或非本人/跨租户 `importId` 统一返回 `404 session_import_not_found`，不泄露存在性。
2. **OSS 信任边界**：
   - 暂存 Key 严格由服务端生成 UUID（`<prefix>/session-imports/<tenantId>/<importId>/<uuid>.jsonl`），调用方绝不能指定 Key、Bucket 或宿主机文件路径。
   - Bucket 保持私有 ACL 且关闭版本控制（`AliyunToolPublicationObjectStore.validateConfiguration()`）。预签名 URL 严格短时效（上传 15 分钟、Harness 读取 5 分钟）并绑定精确方法。
   - Harness 绝不接触数据库凭据或长期 OSS 凭据。
3. **防滥用与资源限额**：
   - 单租户并发导入上限（`max-concurrent-per-tenant = 2`，基于租户级活跃 `ma_operation` 计数，超限返回 `429 session_import_concurrency_limit`）。
   - 严格执行文件总字节（1 GiB）、单行字节（16 MiB）、总记录数（500,000）与单条展示大小（2 MiB）硬上限。
   - WebShell 浏览器直传 OSS 分片需要 Bucket 配置对应 CORS（允许来自已配置 WebShell 源站的 `PUT` 并在 `Access-Control-Expose-Headers` 暴露 `ETag`；写入部署指南，针对禁止浏览器直连 OSS `PUT` 的内网/隔离环境的服务端分片代理延后至后续迭代）。
4. **失败、崩溃与垃圾回收保障**：
   - 任何失败、取消或过期导入均会物理清理 OSS 暂存对象，并通过 `SESSION_RESOURCE_GC` 回收已创建的 `IMPORTING` 会话及全部部分写入的 SQL/OSS 资源，防止 1 GiB 孤儿文件泄漏。
   - `ma_session` 在 `status = 'IMPORTING'` 期间对列表不可见，且拒绝一切 `TURN_SUBMIT` 与变更命令。
   - `INGESTING_PUBLIC` 或 `INGESTING_JOURNAL` 中途 Worker 崩溃，均可通过 `ma_operation` 租约过期重认领及确定性 `batchIndex` / `commandId` 实现断点幂等续跑。

## 8. 分阶段实施路线图

| 阶段                                            | 涉及模块                                                                                                                  | 核心交付物                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Phase 1：云端 OSS 与大正文底座改造**          | `managed-agent-server`（`contracts`、`adapters`、`persistence`）、`packages/core`                                         | 拆分为 4 个独立可评审小 PR：<br>1A. `scanManagedModelEvents`（`projectModelRecords`）跳过最后一个 `context.compacted` 之前的正文读取。<br>1B. `publishManagedMessageBody` 在 OSS 开启时直写单个 `OSS_OBJECT`。<br>1C. `ProjectedMessageParts`、`AgentMessageProjection.readParts`、`ChildMessageBodyText`、`SessionResourceCollectionCollector` 与 `ManagedProjectionResourceCollector` 支持 `OSS_OBJECT` 读写与回收。<br>1D. `ToolPublicationObjectStore` 与 `AliyunToolPublicationObjectStore` 增加分片上传与 `objectSize` 接口。 |
| **Phase 2：流式 JSONL 导入引擎与私有日志写入**  | `packages/core/src/managed-runtime/`、`packages/cli/src/serve/`                                                           | 1. `managed-session-jsonl-import.ts`：两遍流式解析器、`parentUuid` 活跃主链提取、Turn 归组、悬空 `tool_call` 闭合、冷热切分。<br>2. Hosted Harness 纯拉入口 `/internal/hosted-session-imports/start`、`hosted-harness-work-poll.ts` 上报 `importSlots` 与崩溃可续跑批处理驱动。                                                                                                                                                                                                                                                     |
| **Phase 3：控制面 API、协调器与 O(1) 工具详情** | `managed-agent-server`（`V8__session_import.sql`、`persistence`、`control-plane`、`server`、`contracts`、`verification`） | 1. `V8__session_import.sql` 与 `ManagedSchemaContract` 更新。<br>2. `JdbcSessionImportStore`、`SessionImportPublicBatchWriter`、`SessionImportCoordinator`、`SessionImportStagingGc`。<br>3. Public / WebShell / Internal 控制器与 `JdbcManagedToolDetailsStore` 的 O(1) `importedToolDetailsRef` 快速路径。<br>4. OpenAPI、`SurfaceRegistry`、`managed-surface.txt`、`configuration-descriptions.json` 同步。                                                                                                                      |
| **Phase 4：WebShell UI 与 1 GiB 压测验收**      | `packages/web-shell/`、`verification/`                                                                                    | 1. 重新生成前端 API 类型并实现 `ImportJsonlSessionDialog.tsx`（`File.slice()` 分片直传、进度、取消、`ImportReport` 与 5 语种文案）。<br>2. 真实 MySQL 8.4 + OSS 集成测试、Harness 中途强杀故障恢复测试与 **1 GiB 合成 JSONL** 性能/内存基准验证。                                                                                                                                                                                                                                                                                   |

## 9. 验证计划与验收标准

### 单元与契约测试

- **Core / TS（`packages/core`、`packages/cli`）**：
  - `managed-session-jsonl-import.test.ts`：标准多轮 JSONL、`}{` 粘连行、坏尾、rewind/废弃分支剔除、缺失 `daemonPromptId` / `turn_result` 自动补齐、文末悬空 `functionCall` 闭合、`chat_compression` 冷热切分、无压缩点 `bounded_tail_window` 降级、超 16 MiB 单行跳过无 OOM、不支持 subtype 诊断输出与 `sessionId` 重写校验。
  - `managed-session-message-projection.test.ts`：验证 `projectModelRecords` 跳过压缩点之前的 `message.committed` 正文读取（断言 `readBody` 调用次数仅等于压缩点之后条数）。
  - `http-managed-session-store.test.ts`：验证开启 OSS 时 >64 KiB `managed-message` 走 `OSS_OBJECT`，关闭 OSS 时回退 60 KiB 分片。
  - `hosted-harness-work-poll.test.ts`：验证 `importSlots` 与 `turnSlots` 隔离及 `202` 异步交接。
- **Java（`packages/managed-agent-server/verification`）**：
  - `ModuleArchitectureTest`、`ClassSizeRatchetTest`、`ManagedAgentApiContractTest`、`SurfaceRegistryGateTest`、`ManagedSurfaceCaptureTest`。
  - Checkstyle（`checkstyle:check` 与 `checkstyle:check@runtime-broker-checkstyle`）及 SpotBugs（`compile spotbugs:check`）。
  - `SessionImportServiceTest` / `SessionImportMySqlIT`（真实 MySQL 8.4 + OSS 测试夹具）：覆盖三步上传启动完成全链路、幂等回放与 `409` 冲突、跨租户 `404` 隔离、上传期撤销 Workspace 权限拦截、`IMPORTING` 状态不可见性、失败/取消退场与 OSS 暂存/资源 GC。
  - `ManagedToolDetailsMySqlIT`：验证冷/热导入工具调用均通过 `importedToolDetailsRef` 实现 O(1) 读取。

### 故障注入与 1 GiB 规模验收门禁

1. **崩溃续跑证明（真实 MySQL 8.4 + 真实 Harness 进程）**：分别在 `INGESTING_PUBLIC`（如第 3/10 批）与 `INGESTING_JOURNAL` 中途强杀 Harness Worker；验证替代 Worker 在租约过期后以 `claim_generation + 1` 接管续跑，最终无重复 `ma_turn`、`ma_message` 与 `ma_session_journal_tx`，完整收敛至 `SUCCEEDED`。
2. **端到端续聊证明**：导入包含工具调用与 `chat_compression` 的多轮 JSONL 后，向新会话提交一轮追问历史摘要与最近工具输出的新 Turn；验证 `QwenHostedHarnessConnector` 冷加载已 seal 的私有日志，模型请求包含精确的压缩后上下文并正常完成。
3. **1 GiB 规模基准验收**：生成确定性 1 GiB 原生 `ChatRecord` JSONL（如 4,000 轮、含多处 `chat_compression` 与多条数 MB 工具输出），验证：
   - 导入全程无 OOM，Harness Worker RSS 增量 ≤ 128 MiB（目标 ≤ 64 MiB）；
   - 导入会话在 MySQL 中的持久化数据总量 ≤ 64 MiB（大正文全部在 OSS）；
   - 导入完成后 OSS 暂存文件被物理删除；
   - 首屏 `transcript/query` 正常返回（< 200 ms，零 `413` 错误）；
   - 第 1 轮（冷轮次）与第 4,000 轮（热轮次）的 `tool-details/get` 均正常返回；
   - 后续用户新发 Turn 冷加载耗时 < 2 秒且正常完成。

## 10. v1 范围决策

启动 Phase 1 实现前确认的 4 项设计决策（同步跟踪于 [#21529](https://github.com/QwenLM/qwen-code/issues/21529)）：

1. **保持 1 GiB 首期目标并拆分为独立小 PR**：首期保留 **1 GiB** 规模目标（OSS 分片直传、溢出临时索引与租约围栏崩溃续跑），并将 Phase 1–4 拆分为独立可评审的小 PR 依次合入（先落地可独立惠及现网云端长会话的正交底座 PR `1A`–`1D`）。
2. **以 Bucket CORS 作为浏览器直传前提**：首期 WebShell 浏览器上传要求 OSS Bucket 配置 CORS（允许 `PUT` 且暴露 `ETag`）；面向内网/隔离环境的可选服务端流式分片代理留作后续扩展。
3. **无 `chat_compression` 超大文件采用确定性尾部窗口**：对于极少数超过 16 MiB 且历史上从未触发 `chat_compression` 的原生 JSONL，情况 3 首期采用确定性、零模型成本的尾部轮次窗口截断（`bounded_tail_window`）；导入期可选 LLM 摘要留作后续扩展。
4. **延后只读归档开关（方案 C）**：首期聚焦方案 B 完整结构化导入（完成后 `status = 'ACTIVE'`）；可选 `initialStatus: "archived"` / `readOnlyArchive` 合规只读模式留作后续迭代。
