# Managed Agent 多租户运行状态架构设计（双表面 A + B）

[English](2026-12-19-managed-multi-tenant-status.md) | [简体中文](2026-12-19-managed-multi-tenant-status.zh-CN.md)

状态：已实现（S1–S6 全部落地；S5 独占挂载于内部端口 `/internal/managed-ops/v1/ui`）
日期：2026-12-19（更新：2026-12-20）

## 问题陈述与现状

在单机 `qwen serve` 中，`DaemonStatusDialog`（`packages/web-shell/client/components/dialogs/DaemonStatusDialog.tsx`）通过单个弹窗同时服务终端用户与宿主机运维，包含四个页签（`overview`、`usage`、`metrics`、`diagnostics`），本地融合模式（`qwen serve --managed`）还在概览区挂载了 `ManagedLocalOpsCard`。这套页面建立在“单主、单进程、单宿主机”的隐含假设之上：

- 它直接暴露物理进程与宿主机细节（`PID`、`uptime`、宿主机绝对路径 `workspaceCwd`、Node 进程 `RSS`/`heapUsed`、`eventLoopLagP99Ms`、`loadRatio`、宿主机磁盘挂载点、全局 SSE/ACP 连接上限、HTTP 慢路由、进程内全量活跃会话以及脱敏后的本地日志尾部）。
- 在多租户 Managed Agent（`packages/managed-agent-server`）下，这种拓扑已不存在。执行链路被拆分为无状态 Java 控制面多副本、共享 Hosted Harness 池（`ma_harness_boot`、`ma_harness_contract`、`ma_harness_request`）、Runtime Broker 绑定（`ma_runtime_binding`、`ma_storage`、`ma_storage_owner`）以及租户/工作区资源（`ma_workspace`、`ma_workspace_access`、`ma_session`、`ma_turn`、`ma_channel_instance`、`ma_delivery`、`ma_schedule`、`ma_output_capture`）。
- 将单机物理指标暴露给租户会破坏 Managed Agent 已确立的隔离不变量（`ManagedChannelController` 明文禁止公共接口泄露 Runtime 身份、凭证、路径或 PID；`ManagedLocalOpsCard` 仅当 `/managed/boot` 声明 `localOpsAvailable` 时挂载，外部 `--managed-web-config` 部署从不设置该标志）。
- 现状中，独立入口 `ManagedAgentWebShell`（`ManagedStandaloneSidebar.tsx`）**尚无**工作区/服务运行状态入口，缺少租户侧配额与跨工作区活跃会话分诊视图、缺少多会话预聚合用量看板，也缺少聚合 `ma_harness_boot`、`ma_runtime_binding`、`ma_operation` 与 Noisy Neighbor 租户的内部平台运维 API。现有 `ManagedDiagnosticsController` 路由全部为单会话粒度。

## 目标

1. **将单机 Daemon Status 拆分为两套物理隔离的表面**，归属清晰：
   - **表面 A（租户侧运行状态 / Service Status）**：位于 `ManagedAgentWebShell` 内（对外不再使用 “Daemon Status” 命名，改称 “Service Status / 运行状态”），严格受 `TenantContext(tenantId, actorId)` 与现有 `ma_workspace_access` 角色（`READER`、`OPERATOR`、`OWNER`）约束。
   - **表面 B（平台集群运维台 / Platform Fleet Ops）**：挂载在内部监听端口（`/internal/managed-ops/v1/*`），由 `PublicSurface.internal(...)` 与 `OperatorCredential` 保护，向平台 SRE 提供跨租户集群、Harness 池、Runtime 恢复收件箱、异步队列、Noisy Neighbor 排行及受审计止血动作。
2. **在表面 A 守住零 Daemon 耦合与零物理泄漏两条红线**：`managed-host` 产物零 `DaemonClient` 依赖；任何公共响应与支持诊断包中严禁出现 PID、宿主机路径、容器/Pod IP、内网 endpoint、`harness_boot_id`、原始异常栈或跨租户总量。
3. **通过中立数据适配器复用现有 Web Shell 展示原语**（沿用 `managed-usage-time-panel-reuse.zh-CN.md` 中 S4 `TokenUsagePanel` 的范式），且状态读取严禁全表扫描或唤醒休眠 Runtime。
4. **给出可并行的 S1–S6 切片路线图**，使后端存储/API 与前端页面能够增量或并行交付验证。

## 非目标与范围边界

- **本期不引入全局 Tenant Admin 角色。** 鉴权严格沿用 `TenantContext(tenantId, actorId)` 与 `ma_workspace_access` 的工作区级角色（`READER`、`OPERATOR`、`OWNER`）。跨工作区全局租户管理与按成员 Top-N 用量归因延后至 `AuthenticatedTenantActor` 显式引入租户管理员范围之后。
- **不在 `packages/managed-agent-server` 内耦合产品专属集成。** 外部宿主平台集成（如 DataWorks 控制台嵌入或外部调度器钩子）遵循 `packages/managed-agent-server/AGENTS.md` 保持在模块之外。
- **不改变本地融合模式（`qwen serve --managed`）。** 本地融合模式继续在原 `DaemonStatusDialog` 内保留 `ManagedLocalOpsCard`。
- **不做计费定价引擎。** 用量页诚实展示 Token、请求数与缓存指标，在无单价配置时不造假金额。
- **不替代单会话诊断面。** `ManagedRightPanel`（`ManagedUsageTab`、`ManagedContextUsagePanel`、`ManagedTrajectoryView`）与 `ManagedDiagnosticsPanel` 仍负责单会话钻取。

## 总体架构：双表面拆分

### 表面归属与安全边界

| 维度         | 表面 A：租户侧运行状态（Service Status）                                                                            | 表面 B：平台集群运维台（Platform Fleet Ops）                                   |
| ------------ | ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| 面向角色     | 租户成员及工作区 `READER` / `OPERATOR` / `OWNER`                                                                    | 平台 SRE / Managed Agent 运维人员                                              |
| 部署位置     | 位于 `ManagedAgentWebShell` 内（公网租户域）                                                                        | 独立内网运维台 / 内部监听端口（绝不打入公网租户 Web Shell）                    |
| 路由前缀     | `/api/agent/web-shell/v1/status/*`（命中 `PublicSurface.covers`）                                                   | `/internal/managed-ops/v1/*`（命中 `PublicSurface.internal`）                  |
| 鉴权与隔离   | `TenantContextFilter`（`X-Qwen-Tenant-Id` + `AuthenticatedTenantActor`）+ `ma_workspace_access` + `owner_only` 校验 | 内部监听路由过滤器 + `OperatorCredential.require(...)`（或内网 SRE RBAC 网关） |
| 响应缓存策略 | `Cache-Control: no-store`                                                                                           | `Cache-Control: no-store`                                                      |
| 硬脱敏红线   | 零物理拓扑（无 PID、宿主机路径、IP、`runtime_endpoint`、`binding_id`、`boot_id`、原始异常栈及其他租户数据）         | 全量基础设施拓扑；仍严禁暴露租户 prompt 正文、会话记录或明文密钥               |

### 工作区角色权限矩阵（表面 A）

表面 A **仅**聚合已认证 `(tenantId, actorId)` 在 `ma_workspace_access` 中存在授权记录的工作区（以及归属该 `actorId` 的 `owner_only` 会话）。缺失、外租户或无权访问的工作区在单一抛错点 fail-closed，不泄露存在性。

| 能力                                               | `READER`               | `OPERATOR` | `OWNER` |
| -------------------------------------------------- | ---------------------- | ---------- | ------- |
| 查看工作区逻辑 Runtime / 存储状态与计数            | 支持（仅已授权工作区） | 支持       | 支持    |
| 查看租户/工作区配额水位与限流计数                  | 支持（已授权范围只读） | 支持       | 支持    |
| 查看工作区渠道、定时调度与 PR Watch 状态           | 支持（只读，零凭证）   | 支持       | 支持    |
| 查看预聚合用量统计看板                             | 支持（仅已授权工作区） | 支持       | 支持    |
| 触发恢复重检（`/session-recovery/recheck`）        | 禁止                   | 支持       | 支持    |
| 重试失败的渠道投递                                 | 禁止                   | 支持       | 支持    |
| 取消工作区会话的 Turn / 暂停恢复队列（含本人会话） | 禁止                   | 支持       | 支持    |
| 访问他人的 `owner_only` 会话                       | 禁止                   | 禁止       | 禁止    |
| 导出脱敏 Support Bundle JSON                       | 支持（仅已授权范围）   | 支持       | 支持    |

### 单机 Daemon Status 到多租户能力映射

| 原单机 `DaemonStatusDialog` 模块                                  | 表面 A（租户侧运行状态）                                                                                                                                            | 表面 B（平台集群运维台）                                                                                           |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `PID`、`mode`、`uptime`、Node 版本                                | 替换为控制面连通状态、服务版本、契约代际、当前 Actor 的活跃 SSE/ACP 流数与 Client Files 绑定数                                                                      | 控制面副本表（版本、运行时长、JVM 堆内存、活跃流、HTTP P99）+ `ma_harness_boot` 表                                 |
| `workspaceCwd` 宿主机绝对路径                                     | 严禁展示；替换为工作区显示名与逻辑节点名（`SshWorkspaceController`）                                                                                                | 物理存储注册与挂载围栏（`ma_storage`、`ma_storage_owner`）                                                         |
| 进程 `RSS`/`heapUsed`、`eventLoopLagP99Ms`、`loadRatio`、磁盘空间 | 替换为租户/工作区配额与容量（活跃 Turn、Runtime 槽位、`ma_output_capture` 字节、扩展包字节、活跃 Worktree、限流拒收）                                               | JVM/DB/OSS 健康度、`ma_harness_request` 队列深度、`MicrometerManagedMetrics` 直方图                                |
| 全局 SSE/ACP 连接占用与上限                                       | 仅展示当前 Actor/已授权工作区的活跃流数                                                                                                                             | 全集群 SSE/ACP 占用 + 按租户 Top-N                                                                                 |
| `WorkspacesCard` 与 `ChannelWorkersCard`                          | 已授权工作区列表，展示逻辑 Runtime 状态（`READY`/`PROVISIONING`/`DRAINING`/`RECOVERY_BLOCKED`/`IDLE`）、存储围栏态、渠道、调度与 PR Watch                           | 全局 Runtime Broker 状态分布、人工恢复收件箱、渠道死信积压                                                         |
| `UsageDashboardTab`（扫描本地 JSONL）                             | 服务端预聚合账本（`ma_usage_rollup_*`），按模型/工作区/来源汇总，保持缓存未知诚实性                                                                                 | 跨租户用量汇总与容量治理                                                                                           |
| `Metrics` 页签（CPU/RSS/慢路由）                                  | 租户视角性能与队列 SLO（冷启动 provision vs. 排队 claim wait vs. 模型 TTFT、有效 tok/s、退避重试分类）                                                              | 集群慢路由、`managed.turn.claim.wait`、`managed.harness.exchange.queue.wait`、`managed.runtime.provision.duration` |
| `Diagnostics` 活跃会话 + 本地日志尾部                             | 跨工作区活跃会话分诊（风险芯片、跳转、内联确认取消、队列暂停/恢复、批量取消）+ 24h 受控异常事件流（`error_code`、`request_id`、`traceparent`）+ Support Bundle 导出 | 跨租户会话钻取、Harness Drain、单租户临时限流、`WorkspaceRecoveryCommand` 受控恢复流                               |

## 表面 A：租户侧运行状态（Web Shell 内）

### 入口、轮询纪律与移动端布局

- **侧栏入口（`ManagedStandaloneSidebar.tsx`）**：在底栏新增一行紧凑状态触发器，仅显示整体状态点、本地化标签（`Service Status` / `运行状态`）和简洁活跃 Turn 水位。聊天主区不常驻辅助大卡片。
- **异常态单行告警条**：仅当存在降级/阻塞/待介入项（控制面不可达、`RECOVERY_BLOCKED`/`LOST` Runtime、配额或限流受压、挂起审批 `ACTION`、渠道投递失败、定时任务 gate 连续失败）时，在侧栏（及手机端顶栏）浮出单行可点击条，点击直达对应页签。
- **轮询纪律（绝不唤醒休眠资源）**：
  - 弹窗关闭时：每 **20 秒** 拉取轻量摘要（`document.hidden` 时暂停、在途去重、弹窗打开期间挂起外层轮询），或由 SSE 关键状态跃迁触发刷新。
  - 弹窗打开时：仅刷新当前激活页签（`overview` / `diagnostics` 15s 节流，`usage` / `performance` 按需加载 + 手动刷新）。
  - 后端状态查询**只读持久化 SQL 行与有界预聚合表**——绝不对 `IDLE` 绑定发起探活或冷启动，也绝不将持久化的 `READY` 行当作进程存活证明（如实展示 `lastHealthAt`）。
- **移动端适配（`<= 760px` / 390px 视口）**：卡片单列堆叠、页签栏单行横向滚动（`flex: 0 0 auto`）、顶部工作区选择器紧凑排列、内联确认按钮满足粗指针触控热区下限。

### 四页签信息架构

1. **概览（`overview`）**：
   - 可操作告警条（仅异常时出现），提供直达跳转或受角色门控的原地处置按钮。
   - **服务与连接卡**：控制面健康态、`tenantId`（可一键复制）、Actor 身份、服务版本与契约代际、活跃 SSE/ACP 流数、活跃 `ma_client_files_binding` 数量与最近到期时间。
   - **配额与容量卡**：活跃 Turn / 上限、活跃 Runtime 槽位 / 上限、`ma_output_capture` `used_bytes`/`held_bytes` / 上限、扩展包占用字节、活跃 `ma_session_worktree` 数、近 1h 限流/配额拒收数。未配置上限的字段明确渲染为「无上限 / 未配置」，绝不伪造数字。
   - **工作区与执行环境卡**：逐行列出已授权工作区、`role` 徽标、逻辑 Runtime 状态（`READY`、`PROVISIONING`、`DRAINING`、`RECOVERY_BLOCKED`、`LOST`、`IDLE`）、存储状态（`REGISTERED`、`FENCE_ONLY`、`RETIRING`）、可读隔离级别、逻辑节点名（SSH 节点场景）、活跃会话 / 运行中 Turn / 排队消息（`ma_user_message`）、`lastHealthAt`，以及 `OPERATOR`/`OWNER` 可用的恢复重检动作。
   - **渠道、定时调度与 PR Watch 卡**：已接入渠道连通态、待发/失败 `ma_delivery` 数及 `OPERATOR`/`OWNER` 重试入口；`ma_schedule` 启用/阻塞概览、近 24h `ma_schedule_occurrence` 结果与 `gate_failures`；`ma_pr_watch_binding` 活跃数。
2. **统计（`usage`）**：
   - 复用 `UsageDashboardTab` 的视觉骨架（`今日` / `7D` / `30D`、Hero KPI、活跃热力图、带缓存覆层的占比条、每日趋势图、CSV 导出）。
   - 维度切换：`按模型` / `按工作区`（仅已授权工作区）/ `按来源`（`main`、`child_agent`、`schedule_channel`、`side_query_compression`）。
   - 保持 S4 缓存诚实不变量：`usageKnown.cached === 0` 的桶显示「缓存：不可用」并排除出总缓存命中率分母，绝不造假 `0%`。
3. **性能与队列（`performance`）**：
   - 四张核心 KPI 卡：Turn 排队 + 冷启动均值、模型 TTFT 均值、有效输出速度（`tok/s`，对齐 Daemon/V4 有效速度口径）、模型退避重试率；无样本时保持不可用状态而非展示 `0 ms`。
   - 纯内联 SVG 趋势图（零外部图表库），拆分展示 `runtime_provision`、`claim_wait` 与 `ttft`，让租户一眼区分“沙箱冷启动/排队慢”还是“模型慢”；附带失败分类（`429`、`5xx`、`timeout`、`transport`）与后台异步负载计数（`ma_side_query`、`ma_session_worktree`、`ma_output_capture`）。
4. **活跃会话与排障（`diagnostics`）**：
   - 复用 `daemon-ops/*` 交互范式的跨工作区活跃会话分诊台：快捷筛选芯片（`全部活跃`、`等待审批`、`恢复阻塞`、`重试退避`、`有排队输入`）、多选批量取消、内联二次确认取消 Turn（`/turns/cancel` 带 `idempotencyKey`）、队列暂停/恢复（`ma_user_message_queue`）、恢复重检（`/session-recovery/recheck`）与跳转会话。工作区会话仅 `OPERATOR`/`OWNER` 可操作（与服务端鉴权一致）；`READER` 的工作区会话为只读，即使为本人会话。
   - 近 24h 受控异常事件流：汇总失败 Turn、失败 `ma_delivery`、失败/错过 `ma_schedule_occurrence`、阻塞 `ma_session_worktree` 与失败 `ma_extension_operation`，仅输出安全 `error_code`、可读处置建议、`request_id` 与 `traceparent`（绝不吐原始堆栈）。
   - 一键复制脱敏 **Support Bundle**（JSON）：包含 `schema`、`capturedAt`、`tenantId`、`serverVersion`、`workspaceScope`、汇总计数与安全错误引用，并明确声明剥离范围。

### 公共 API 契约（`/api/agent/web-shell/v1/status/*`）

所有接口遵循现有 `WebShellAgentController` 的 `POST` JSON 惯例，经过 `TenantContextFilter`，响应头固定 `Cache-Control: no-store`，封闭领域 record 一律经显式 wire map 投影输出。Java 侧直接序列化封闭的后端领域 record（`controlPlane`、`quota`、`attention`、`workspaces`、`channels`、`automations`、`clientFiles`、`totals`/`models`/`dailySeries`、`summary`/`hourlySeries`），由 Web Shell 的 `managed-status-wire-adapter` 归一化为下表展示字段。后端未暴露的指标（例如 usage rollup 中的 session 计数、按 actor 的 SSE/ACP 活跃流、扩展包/worktree 配额、PR watch 绑定数或 24h 调度成功/错过数）统一渲染为 `—`，不再伪造为 `0`。

| 端点                                                           | 用途                                     | 核心请求字段                                                                                                                   | 核心响应字段                                                                                                                                                                                                                  |
| -------------------------------------------------------------- | ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /api/agent/web-shell/v1/status/summary`                  | 侧栏轻量状态 + 概览页签快照              | `{ workspaceId?: string }`                                                                                                     | `overallLevel`、`serverVersion`、`contractGeneration`、`capturedAt`、`connectivity`、`quotas`、`workspaces[]`（仅逻辑态，不含 `bindingId`/`endpoint`）、`channels[]`、`schedulesSummary`、`prWatchSummary`、`attentionCounts` |
| `POST /api/agent/web-shell/v1/status/usage/query`              | 统计页签预聚合看板                       | `{ range: 'today' \| 'week' \| 'month', workspaceId?: string, utcOffsetMinutes?: number, heatmapDays?: number }`               | `totals`、`cacheCoverage`、`heatmap[]`、`byModel[]`、`byWorkspace[]`、`bySource[]`、`dailySeries[]`                                                                                                                           |
| `POST /api/agent/web-shell/v1/status/performance/query`        | 性能与队列页签 SLO 快照                  | `{ window: '1h' \| '6h' \| '24h', workspaceId?: string }`                                                                      | `kpis`（`queueAndProvisionAvgMs`、`ttftAvgMs`、`effectiveOutputTokPerSec`、`retryRate`）、`latencySeries[]`、`failureBreakdown`、`asyncWorkloadCounts`、`primaryAttributionCode`                                              |
| `POST /api/agent/web-shell/v1/status/sessions/query`           | 跨工作区活跃/异常会话分诊                | `{ workspaceId?: string, filter?: 'all' \| 'approval' \| 'recovery' \| 'retry' \| 'queued', cursor?: string, limit?: number }` | `items[]`（会话摘要、`workspaceId`、`role`、`canMutate`、`phase`、`startedAt`、`queuedCount`、`pendingApprovalCount`、`retryCount`、`subSessionCount`、`hasActiveTerminal`）、`nextCursor`                                    |
| `POST /api/agent/web-shell/v1/status/incidents/query`          | 近 24h 受控租户异常事件流                | `{ workspaceId?: string, cursor?: string, limit?: number }`                                                                    | `items[]`（`kind`、`workspaceId`、`errorCode`、`remediationKey`、`requestId`、`traceparent`、`occurredAt`）、`nextCursor`                                                                                                     |
| `POST /api/agent/web-shell/v1/status/channel-deliveries/retry` | 受 `OPERATOR`/`OWNER` 门控的幂等渠道重试 | `{ channelId, deliveryIds?: string[], idempotencyKey }`                                                                        | `{ acceptedCount, skippedCount, replayed }`                                                                                                                                                                                   |

`/status/usage/query` 支持可选 `utcOffsetMinutes`（调用方本地时区偏移，默认 `0`）与 `heatmapDays`（1–366）；`heatmap[]` 按该时区以调用方本地“今天”为终点回溯 `heatmapDays` 个自然日独立于所选 `range` 计算，`dailySeries[]` 仍只覆盖所选 `range`。小时桶按其中点对应的本地日期归档，使半小时/刻钟时区下 `totals`、`dailySeries[]` 与 `heatmap[]` 使用同一自然日边界。渠道投递重试端到端幂等：Web Shell 在结果未确定时把原请求载荷与幂等键保存在跨页签、跨弹窗开合的上层，并按 client、tenant、actor、channel 分键；侧栏缓存的 `initialSummary` 仅用于展示，绝不参与清理；只有当前所选工作区作用域新查询返回的摘要才允许清理，且仅在完整（未筛选）摘要缺失渠道时按移除处理，因此切换工作区或切回「全部」时即使新查询尚未返回也保留待处理键。已加载成功的工作区后续若返回 `workspace_not_found`，轮询会清除陈旧摘要与作用域（隐藏旧工作区、渠道与操作按钮），保留错误与轮询并显示切换工作区/重试提示，待后续成功查询恢复摘要显示。后续若返回不支持的响应（普通 404 或 405），同样清除陈旧摘要与作用域，标记端点不支持并停止轮询，显示不可用状态而非陈旧操作。批次计划与回执原子落库；旧版无计划 PENDING 回执通过带 `state='PENDING'`、`result_json IS NULL`、绑定 actor 与请求摘要的条件更新补齐计划，并发恢复沿用先写入的计划；失去执行者或因不确定 5xx/Harness 断连停在 PENDING 的回执可被安全接管，接管时先复用稳定的本地计划投递或 Harness `resend_delivery` 链，不再产生重复投递。

直接复用、不重复建设的既有端点：

- `POST /api/agent/web-shell/v1/turns/cancel`
- `POST /api/agent/web-shell/v1/session-recovery/recheck`
- `POST /api/agent/web-shell/v1/runtime-nodes/query`
- `GET /v1/agent-channels`（及 `/deliveries`）

### 持久化 Schema 增量（V13 增量迁移）

已发布的 `V1__managed_schema.sql` 至 `V12__runtime_mount_leases.sql` 保持字节不变（冻结的 V1 校验值不变）。新增 `V13__managed_ops_status.sql` 迁移创建五张有界表、配套索引，并扩展 `ManagedSchemaContract.TABLES`（不修改 V1 基线表契约）；既有 V12 H2/MySQL 库可通过 Flyway 平滑升级并保留历史数据，全新库直接以 V13 基线初始化。

1. **`ma_tenant_quota`**：租户级配额上限（`tenant_id`、`max_active_sessions`、`max_concurrent_turns`、`max_workspaces`、`max_storage_bytes`、`gmt_create`、`gmt_modified`），无显式租户行时采用服务端默认值。
2. **`ma_usage_rollup_hourly`**：按 `(tenant_id, bucket_hour_ms, workspace_id, source_kind, model_key, owner_actor_key)` 预聚合的小时用量与延迟账本，记录 `model_display_name`、`requests_total`、`requests_success`、`requests_error`、`prompt_tokens`、`output_tokens`、`cached_tokens`、`cache_known_prompt_tokens`、`cache_known_requests`、`total_ttft_ms`、`ttft_count`、`total_generation_ms`、`generation_count`、`throughput_output_tokens`、`throughput_ttft_ms`、`throughput_generation_ms`、`backoff_retries`、`failures_429`、`failures_5xx`、`failures_timeout`、`failures_other`、`runtime_provision_ms_sum`、`runtime_provision_count`、`claim_wait_ms_sum`、`claim_wait_count`。`owner_actor_key` 为空表示共享工作区用量，仅自己可见的会话按所有者 actor key 单独落行；用量、性能与异步负载读取统一过滤 `(owner_actor_key = '' OR owner_actor_key = actor)`，其他用户的私密会话不会计入共享聚合。由原生模型统计快照落盘时增量更新，使 `status/usage/query` 与 `status/performance/query` 永不扫描 `ma_message` 或 `ma_session_journal_tx`。
3. **`ma_ops_audit_log`、`ma_ops_harness_drain` 与 `ma_ops_tenant_throttle`**（供表面 B 写动作与控制面执行消费）：不可变运维审计日志（`audit_id`、`operator_principal`、`action_kind`、`target_scope`、`target_id`、`idempotency_key`、`request_digest`、`reason`、`outcome`、`result_json`、`gmt_create`）以及专用状态表，分别由 `HarnessWorkPoll`（排空实例停止认领新 Session）和 `ManagedAgentService` / `ManagedStatusService`（准入拦截超限 Turn 并返回 `429 tenant_throttled`）消费。
4. **读路径索引**：补齐 `ma_turn (tenant_id, status, gmt_modified)`、`ma_runtime_binding (tenant_id, workspace_id, last_active_at)` 与 `ma_usage_rollup_hourly (tenant_id, [workspace_id,] bucket_hour_ms)` 索引，保证状态接口走有界索引扫描。

### 前端架构与中立展示原语

- **零 `DaemonClient` 耦合**：表面 A 全部组件置于 `packages/web-shell/client/components/managed/status/`：
  - `ManagedStatusDialog.tsx`（弹窗壳 + 4 页签 + Support Bundle 导出）
  - `ManagedStatusOverviewTab.tsx`
  - `ManagedStatusUsageTab.tsx`
  - `ManagedStatusPerformanceTab.tsx`
  - `ManagedStatusDiagnosticsTab.tsx`
  - `use-managed-status.ts`（可见性门控、在途去重的摘要/页签读取 hook）
  - `managed-status-messages.ts`（5 语言词典：`en`、`zh-CN`、`zh-TW`、`ru`、`ar`）
- **中立 UI 复用**：
  - 从 `UsageDashboardTab.tsx` 抽出后端中立的 `UsageDashboardView` 与 `UsageDashboardSnapshot` 类型，让 `UsageDashboardTab`（Daemon SDK 适配器）与 `ManagedStatusUsageTab`（Managed status 适配器）渲染同一套热力图、占比条与折线图，零样式复制。
  - 通过不依赖 `DaemonClient` 的中立小模块复用 `components/dialogs/daemon-ops/` 的风险徽标与内联确认交互约定。
- **Provider 扩展**：在 `ManagedAgentProvider`（`managed-agent-provider.ts`）新增可选属性 `status?: ManagedStatusProvider`，并在 `java-managed-agent-provider.ts` 实现。当 `provider.status` 缺席（老版本服务端或自定义宿主）时，`ManagedStandaloneSidebar` 优雅隐藏入口而不渲染坏态。
- **文件体积棘轮纪律**：通过将弹窗与 hook 全部外提至独立兄弟文件，把 `ManagedStandaloneSidebar.tsx`、`ManagedSessionsPage.tsx` 与 `App.tsx` 的净增行数控制在 `<= 30` 行以内。

## 表面 B：平台集群运维台（仅限内部面）

### 五个运维观测域

表面 B 是独立于公网租户 Web Shell 的内部运维台（独立部署或仅在内部管理监听端口提供），按 5 个运维域组织：

1. **集群与控制面总览**：无状态 Java 副本存活/版本/JVM 堆/活跃 SSE&ACP 流/HTTP P99，MySQL 连接池/死锁/慢查询健康度，OSS 可用性与 GC 积压，Event Transport（`producerRetryBufferCapacity`）水位，以及 `MicrometerManagedMetrics` P95 汇总（`managed.turn.claim.wait`、`managed.harness.exchange.queue.wait`、`managed.harness.exchange.execution`、`managed.runtime.provision.duration`、`managed.turn.dispatch.retries`、`managed.turn.recovery`）。
2. **Hosted Harness 池（`ma_harness_boot`、`ma_harness_contract`、`ma_harness_request`）**：逐实例展示 `instance_id`、`boot_id`、`lease_until` 剩余秒数、契约收敛态（`contract_hash` / `generation`）、持有 Session 数、剩余 Turn 槽位、中继请求队列 `PENDING`/`DELIVERED`/`EXPIRED` 深度，并提供受审计的 **Drain / 恢复接单** 切换（排空态不再认领新 Session/Turn，允许在途任务自然结算）。
3. **Runtime Broker 与物理存储恢复收件箱（`ma_runtime_binding`、`ma_storage_owner`、`ma_hosted_cleanup_retry`）**：按 `provisioner_kind` 展示绑定状态分布，并汇总 `RECOVERY_BLOCKED`、`LOST`、`OPERATOR_RECOVERY`、滞留物理存储围栏及多次失败的 `ma_hosted_cleanup_retry`。直接衔接既有受控恢复工作流（`WorkspaceRecoveryCommand`：`inspect → prepare → attest → complete`），绝不绕过围栏直接清库。
4. **Noisy Neighbor 排行榜**：跨租户 Top-N 榜单，支持按活跃 Turn、活跃 Runtime、活跃 SSE/ACP 流、`ma_output_capture` 字节、15m 重试风暴排序，提供受审计的 **临时限流 / 解除限流** 动作（写入 `ma_tenant_quota` / 准入守卫）。
5. **调度、异步操作与投递队列（`ma_operation`、`ma_schedule`、`ma_delivery`）**：待处理/租约过期待接管 `ma_operation` 计数、Session Journal 压缩与打包滞后、调度器槽位吞吐与 `maxSlotsPerTick` 水位，以及跨租户渠道死信积压。

### 内部运维 API 契约（`/internal/managed-ops/v1/*`）

全部路由置于 `/internal/managed-ops/v1/*` 下，由 `PublicSurface.internal(request)` 锁定在内部监听端口。所有数据与变更 Controller 方法在读写前均调用 `OperatorCredential.require(request, properties, server)`；三个静态运维台壳资源（`ui`、`ui/styles.css`、`ui/app.js`）仅要求命中内部 loopback 监听（`OperatorCredential.requireLoopback`），使浏览器能先加载令牌输入页，且这些静态资源不含任何租户或集群数据。

| 端点                                                        | 用途                                                                                    | 读写与审计              |
| ----------------------------------------------------------- | --------------------------------------------------------------------------------------- | ----------------------- |
| `GET /internal/managed-ops/v1/cluster/summary`              | 控制面、底层依赖与 Micrometer 低基数指标快照                                            | 只读                    |
| `GET /internal/managed-ops/v1/harness/fleet`                | `ma_harness_boot` 租约、`ma_harness_contract` 收敛态、`ma_harness_request` 队列深度     | 只读                    |
| `POST /internal/managed-ops/v1/harness/{instanceId}:drain`  | 设置或解除 Harness 实例 Drain（`{ draining: boolean, reason, idempotencyKey }`）        | 写 + `ma_ops_audit_log` |
| `GET /internal/managed-ops/v1/recovery/inbox`               | 分页返回 `RECOVERY_BLOCKED`/`LOST`/`OPERATOR_RECOVERY` 绑定、围栏存储与清理重试         | 只读                    |
| `GET /internal/managed-ops/v1/runtime/work`                 | 某个 Worker 上仍在运行的工作（`?provisionRequestId=`），供平台删除容器前查询            | 只读                    |
| `GET /internal/managed-ops/v1/tenants/top`                  | 跨租户 Top-N 排行（`?sortBy=turns\|runtimes\|streams\|storage\|retries&limit=20`）      | 只读                    |
| `POST /internal/managed-ops/v1/tenants/{tenantId}/throttle` | 下发或解除单租户临时并发保护（`{ maxActiveTurns, expiresAt, reason, idempotencyKey }`） | 写 + `ma_ops_audit_log` |
| `GET /internal/managed-ops/v1/queues/summary`               | `ma_operation`、`ma_schedule`、`ma_delivery` 与 journal 滞后聚合                        | 只读                    |

## 设计决策与理由

1. **双表面物理分离，而非同页按角色开关。** 在公网 Web Shell 里用前端开关藏 SRE 页签极易带来产物泄露与越权（IDOR）风险。将 `/api/agent/web-shell/v1/status/*` 与 `/internal/managed-ops/v1/*` 分离，直接复用 `PublicSurface.internal(...)` + `OperatorCredential`，在监听端口与路由过滤层实现硬隔离。
2. **现阶段沿用 `ma_workspace_access`（`READER`/`OPERATOR`/`OWNER`），暂不新建全局 Tenant Admin。** 工作区级鉴权已在 `WebShellAgentController`、`ManagedChannelController`、`WorkspaceDiscoveryController` 经过完整验证；未来若新增全局租户管理员角色，属于纯增量扩展，不破坏本期契约。
3. **采用预聚合表 `ma_usage_rollup_hourly`，禁止在线扫明细。** 单机 `UsageDashboardTab` 在大规模本地日志上曾出现 26–30s 延迟（见 `usage-dashboard-latency-and-compact-cache.md`）。在多租户 SQL 库中在线扫描 `ma_message` 或 `ma_session_journal_tx` 会直接争抢 Turn 准入资源；按小时预聚合将查询复杂度锁定在 `O(天数 × 工作区 × 模型)`。
4. **状态查询严禁探活或唤醒休眠 Runtime。** 状态轮询属于被动观测。结合 `last_health_at` 如实投影持久化状态既符合 `packages/managed-agent-server/AGENTS.md` 不变量，也避免多用户打开 Web Shell 引发冷启动惊群。
5. **租户侧命名去 “Daemon” 化。** 多租用户面前不存在单机 Daemon 进程，改称「运行状态 / Service Status」可避免与本地 `qwen serve` 混淆；本地融合模式保持 `DaemonStatusDialog` + `ManagedLocalOpsCard` 原样不动。

## 约束与风险

- **Java 模块架构与类体积棘轮**：`persistence` store 类须严格满足 `ClassSizeRatchetTest`（单类 `< 800` 行）；`control-plane` 不碰 SQL；`contracts` 不碰 Spring/SQL。拆分为三个聚焦 store（`ManagedStatusQueryStore`、`ManagedUsageRollupStore`、`ManagedOpsQueryStore`）。
- **前端产物隔离与文件体积棘轮**：`build-artifact.test.ts` 强制校验 `managed-host` 零 Daemon 运行时。严禁在 `components/managed/status/` 或中立原语中引入 `@qwen-code/web-shell/daemon-react-sdk` 或 `DaemonClient`。
- **React 18/19 与 Portal 隔离**：`ManagedStatusDialog` 内所有 Radix 弹窗/菜单/页签在 ref 敏感路径保持 `React.forwardRef`，Portal 挂载到 `useWebShellPortalRoot()`。
- **预聚合写放大风险**：若在 Turn 落定事务内同步更新 `ma_usage_rollup_hourly`，高频 `(tenant_id, bucket_hour_ms, workspace_id, model_key)` 行可能产生行锁热点。通过落定后异步批量合并 upsert（带重试）缓解，统计页接受数秒最终一致性。
- **表面 B Top-N 跨租户聚合开销**：`GET /internal/managed-ops/v1/tenants/top` 涉及跨租户分组查询，须配索引分组与 10–15s 服务端短缓存，防止运维端轮询打压主库。

## 可并行实施切片计划（S1–S6）

切片按文件边界解耦，支持多分支/子会话并行推进：

| 切片   | 层级与模块                                                     | 交付范围                                                                                                                                                                                                                                | 依赖                                               |
| ------ | -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| **S1** | Java（`persistence`、`control-plane`、`server`）               | `ma_tenant_quota` 表 + `ManagedStatusQueryStore` + `ManagedStatusController`（`status/summary`、`status/sessions/query`、`status/incidents/query`、`channel-deliveries/retry`），含严格 `ma_workspace_access` 与零物理泄漏单测          | 无（基础片）                                       |
| **S2** | Java（`persistence`、`control-plane`、`server`）               | `ma_usage_rollup_hourly` 表 + 落定后异步预聚合写入器 + `status/usage/query` 与 `status/performance/query` 端点 + 缓存覆盖诚实性单测                                                                                                     | 无（可与 S1 并行）                                 |
| **S3** | Web Shell（`components/dialogs`、`components/managed/status`） | 抽离中立 `UsageDashboardView` + 扩展 `ManagedStatusProvider` 及 `JavaManagedAgentProvider` 绑定 + `ManagedStatusDialog`（4 页签、角色门控、Support Bundle 导出、5 语言词典、移动端布局）+ `ManagedStandaloneSidebar` 状态触发器与告警条 | 消费 S1/S2 wire 契约（可基于类型化 mock 并行开发） |
| **S4** | Java（`persistence`、`control-plane`、`server`）               | `ma_ops_audit_log` 表 + `ManagedOpsQueryStore` + `ManagedOpsController`（`/internal/managed-ops/v1/*`：集群总览、Harness 池与 Drain、恢复收件箱、Noisy Neighbor Top-N 与临时限流、队列总览），全部受 `OperatorCredential` 门控          | 无（可与 S1–S3 并行）                              |
| **S5** | 内部运维前端（独立内部包或内部路由）                           | 消费 `/internal/managed-ops/v1/*` 的平台集群运维台 UI（5 个运维域、带二次确认的 Drain/限流、审计日志视图），严格排除出公网 `managed-host` 产物                                                                                          | S4                                                 |
| **S6** | 跨端集成与 E2E 验收                                            | 重新生成 `managed-agent-api.ts`、搭建隔离真实 Java + Playwright Chromium 桌面/移动端 E2E（覆盖 `OWNER`/`OPERATOR`/`READER`）、负向安全测试（跨租户隔离、`READER` 越权拒收、零物理字段泄漏、`managed-host` 零 daemon 门禁）              | S1 + S2 + S3（含 Ops 验收时依赖 S4/S5）            |

## 验证计划

1. **Java 单测、架构门禁与 MySQL 集成测试**（`packages/managed-agent-server`）：
   - `ModuleArchitectureTest` 与 `ClassSizeRatchetTest` 全部通过。
   - 双 Checkstyle 执行（`mvn checkstyle:check checkstyle:check@runtime-broker-checkstyle`）全部通过。
   - 定向用例覆盖：
     - 跨租户隔离与 `ma_workspace_access` 角色门控（`READER` 拒绝写操作、`owner_only` 隔离、未知/外租户工作区统一 fail-closed）。
     - 表面 A 全部 JSON 载荷的负向脱敏断言（不得含 `pid`、`runtime_endpoint`、`binding_id`、`boot_id`、绝对路径、堆栈）。
     - `/internal/managed-ops/v1/*` 数据与变更端点对非 loopback 或无效 `OperatorCredential` 拒绝返回 `403 operator_credential_required`；静态运维台壳资源仅要求 loopback，以便浏览器先加载令牌输入页。
     - `ma_usage_rollup_hourly` 保留 `cache_known_prompt_tokens`，对未上报缓存模型绝不伪造 `0%`。
     - 状态查询对 `IDLE` 绑定零 provision / 探活调用。
2. **Web Shell 单测、产物与类型检查门禁**：
   - 仓库根 `npm run build && npm run typecheck`。
   - Vitest 套件覆盖 `ManagedStatusDialog`（4 页签、角色门控、批量取消确认、Support Bundle 脱敏、5 语言）、`UsageDashboardView` 对 Daemon 的回归一致性，以及 `build-artifact.test.ts`（确保 `managed-host` 零 Daemon 运行时）。
3. **真实浏览器 E2E（Playwright headless Chromium）**：
   - 桌面（`1280×800`）与移动（`390×844`）双视口实测健康态、异常告警态（`RECOVERY_BLOCKED` + 渠道投递失败 + 挂起审批）、角色切换（`OWNER`/`OPERATOR`/`READER`）及深浅主题，留存前后对比截图。

## 验收标准

- 独立 `ManagedAgentWebShell` 在 `ManagedStandaloneSidebar` 呈现紧凑的「运行状态」入口：健康态极简零打扰，异常态浮出单行可点击告警条直达对应页签。
- 表面 A 准确展示工作区作用域下的概览、预聚合统计、性能与队列 SLO、以及带角色门控（`OWNER`/`OPERATOR` vs. `READER`）的活跃会话分诊，并通过自动化零物理泄漏断言。
- 单机 `DaemonStatusDialog`（含 `UsageDashboardTab` 与本地融合 `ManagedLocalOpsCard`）零功能与视觉回归。
- 表面 B（`/internal/managed-ops/v1/*`）在公网监听不可达、强制 `OperatorCredential`、所有 Drain/限流动作写入 `ma_ops_audit_log`，准确展示 Harness 池、恢复收件箱、队列健康与 Noisy Neighbor Top-N。
- 随着 S1–S6 从「提案中」推进至「已实现」，中英文两份设计文档保持同步更新。

## 开放问题

1. **外部宿主嵌入（后续演进）**：当嵌入宿主平台（如 DataWorks）时，租户配额上限与外部调度器状态是通过内部运维同步接口写入 `ma_tenant_quota`，还是通过 `<ManagedAgentWebShell />` 的可选宿主回调透传？
2. **表面 B 前端落盘形态**：表面 B 的前端是作为独立内部包（如 `packages/managed-ops-ui`）维护，还是作为静态资源仅由 `managed-agent-server` 内部监听端口挂载？
3. **Tenant Admin 扩展路径**：若后续阶段引入跨工作区租户管理员，可在 `AuthenticatedTenantActor` 增量扩展 `Set<String> tenantRoles()`，无需破坏 S1–S3 的任何线上传输契约（仅解锁「全租户汇总」与「按成员用量拆分」）。
