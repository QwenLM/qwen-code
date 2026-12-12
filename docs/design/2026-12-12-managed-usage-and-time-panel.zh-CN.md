# Managed Agent Web Shell：用量与耗时

[English](2026-12-12-managed-usage-and-time-panel.md) | [简体中文](2026-12-12-managed-usage-and-time-panel.zh-CN.md)

## 范围

本次改动让 Managed 用户能在对话旁查看用量与耗时，不必再从[编辑器摘要](2026-11-27-managed-usage-stats-and-context-parity.zh-CN.md)进入诊断弹窗的统计页。实现复用 [Web Shell 面板](2026-11-30-web-shell-usage-and-time-panel.zh-CN.md)与[执行耗时测量](2026-11-07-managed-execution-diagnostics.zh-CN.md)，不新增路由、不改 SQL 表结构，也不扩展 Daemon 的跨会话看板。

## 面板与兼容性

- 诊断可用时，聊天头部的仪表按钮和编辑器摘要都能开关 `ManagedUsageTimePanel`。它与任务面板互斥：容器宽度至少为 1100px 时占用右侧 420px 栏位，否则显示为对话框。关闭后尽可能恢复触发控件的焦点。会话诊断与上下文占用仍打开原有弹窗。
- `TokenUsagePanel` 支持 Daemon 的 `sessionActions.getStats` 或不依赖后端的 `loadStats`。Managed 并行请求模型统计和可选的活动统计，校验会话身份，根会话运行时轮询，根会话修订信号变化时刷新。为避免持续轮询空闲的会话树，根会话空闲时若只有后代数据变化，需手动刷新或重新打开面板。切换提供方、客户端或会话时关闭面板并中止在途读取。
- 既有公开 GET 路由 `/v1/agents/sessions/{sessionId}/stats` 与 `/v1/agents/sessions/{sessionId}/activity-stats` 从查询参数读取 `includeChildren`；Web Shell POST 路由 `/api/agent/web-shell/v1/session-stats/query` 与 `/api/agent/web-shell/v1/session-activity-stats/query` 从请求体读取。省略或传 false 时保留 `scope: "self"`，不遍历子会话。传 true 时在自身数据之外增加 `scope: "subtree"` 的 `rollup`。详情面板启用汇总，紧凑摘要不启用。
- 仅当 HTTP 400 明确拒绝 `includeChildren` 且请求未中止时，Java 客户端才改用 `{ sessionId }` 重试。哪一份响应没有汇总，面板就对该项使用自身数据并提示范围受限。提供方不支持活动统计时，仍可查看模型统计。其他请求错误向上传递。

## 后代会话的纳入条件

每次汇总从已授权的会话出发。`listUsageTasks` 在 SQL 中仅选取 `child_run` 中的 `child_agent` 和 `workflow`，按记录 ID 排序，最多返回剩余名额加一行以检测截断。按父会话内的任务 ID 去重，全局最多处理 64 个候选（含被拒绝者）和 8 层后代。深度到顶只探测一行；名额耗尽不再查询后代。发现超限或无法确认后代完整性时设置 `truncated` 并记录 `child_aggregation_truncated`。子树请求未全部报告输入和缓存数据时，隐藏各子代理的缓存命中率。

`findTaskTargetByRecord` 从任务记录定位子会话，域、种类和记录 ID 必须一致。`findChildLineage` 返回的父会话、`parentChildRunId`（记录 ID 而非任务 ID）、根会话与深度必须与任务及其记录正文相符。子会话必须尚未访问，且在相同租户与操作者身份下通过 `requireReadableSession`。关联无效、重复或不可读时，不纳入子会话数据或来源行，递增 `childSessionsOmitted` 并记录 `child_session_unavailable`；父会话自身的包装工具仍可能可见。

## 统计口径

- **Token、模型与速度。** 模型计数器在 `Number.MAX_SAFE_INTEGER` 饱和并记录 `counter_overflow`。汇总保留 16 个模型键与 `overflow`，样本按 `executionId` 去重后取最近 20 条。按 Agent 查看时，`rollup.sources` 是各可读后代自身的用量，不含其子树。主 Agent 直接取根会话自身统计，不靠相减推算。用量或缓存命中率未知不代表零消耗或零命中。
- **工具调用。** `toolTimingStart` 记录首次为新增或此前无测量的事实写入耗时时的 `sourceSequence`。更早的测量仅计入过全局统计，替换时跳过其分桶计时。`toolBuckets[*].metrics` 和 `otherTools` 的可选 `timing` 仅保存耗时总和与样本数，样本归零时移除。不假定历史数据已回填。普通工具计入实测执行时间，不含审批和排队等待。均值按有测量的调用计算。汇总最多保留 64 行具名工具，另有 `otherTools`，不重复添加投影已统计的任务调用。
- **耗时归因。** `agent` 和 `workflow` 用有效的 `wallMs = settledAt - startedAt` 表示经过时间。有子会话模型统计且能识别包装工具桶时，估算 `overlapMs = min(wallMs, childAccountedMs)`，并取 `attributedMs = wallMs - overlapMs`。子树耗时自底向上累加已观测的 API 延迟与已归因的工具耗时。这不是时间区间的精确交集，并发和数据缺口都可能影响估算。归因依据不足时，已知经过时间仅保留在原始时长中，不计入归因耗时。时间戳缺失或倒置时不计时长。面板按需提示计时不完整、覆盖不足、遗漏子会话和样本截断。

## 验收检查

1. 按 OpenAPI 比对默认与开启汇总时的响应，重新生成 Web Shell 客户端。检查嵌套 Agent 与工作流、权限拒绝或谱系不符、环路、遍历上限和溢出桶。
2. 检查新旧测量、替换和移除，按 64 KiB 上限核对投影序列化大小。对照上述归因规则检查有测量、缺失与重叠的包装工具耗时。
3. 在宽窄两种布局下检查两个入口、任务面板切换、焦点、刷新与取消。验证数据可用时的五块看板、仅自身数据的回退和数据不完整提示，再核对原有 Daemon 加载方式与诊断弹窗。
