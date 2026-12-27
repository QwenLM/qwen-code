# Managed Agent：会话用量与耗时汇总

[English](2026-12-12-managed-usage-and-time-panel.md) | [简体中文](2026-12-12-managed-usage-and-time-panel.zh-CN.md)

状态：已实现——经 #20183 合入；4 条 P3 评审缺口由 #20317 关闭。

## 范围

扩展已持久化的会话诊断数据，按需汇总有权读取的后代会话用量和工具耗时。复用[执行耗时测量](2026-11-07-managed-execution-diagnostics.zh-CN.md)，不新增路由、不启动运行时、不迁移 SQL 表。Web Shell 仅更新自动生成的 API 类型。共享右栏、用量页签和客户端接线由其他改动负责，现有客户端仍只读取自身统计。

## API 与兼容性

公开 GET 路由 `/v1/agents/sessions/{sessionId}/stats` 和 `/v1/agents/sessions/{sessionId}/activity-stats` 从 snake_case 查询参数 `include_children` 读取。Web Shell POST 路由 `/api/agent/web-shell/v1/session-stats/query` 和 `/api/agent/web-shell/v1/session-activity-stats/query` 从 JSON 请求体的驼峰字段 `includeChildren` 读取。省略、传 false 或在 POST 中传 null 均保持 `scope: "self"`，不遍历后代。传 true 时另加 `scope: "subtree"` 的 `rollup`，不替换自身数据。两个 POST 请求拒绝未知字段。客户端不能假设旧服务端会返回汇总。

## 授权与限制

每次读取从已授权的根会话出发。SQL 仅选取 `child_run` 中的 `child_agent` 和 `workflow` 任务，按记录 ID 排序。每次查询最多返回剩余名额加一行，以检测截断。按父会话内的任务 ID 去重，遍历最多处理 64 个候选（含被拒绝者）和 8 层后代。深度到顶只探测一行，名额耗尽不再查询后代。发现超限或未检查的后代时设置 `truncated` 和 `child_aggregation_truncated`。

任务的域、种类、记录 ID 必须与目标一致。存储的谱系必须与父会话、`parentChildRunId`（记录 ID 而非任务 ID）、根会话及深度相符。每个未访问过的子会话必须在相同租户与操作者身份下独立通过 `requireReadableSession`。关联无效、重复或不可读时不纳入子会话数据和来源行，递增 `childSessionsOmitted` 并记录 `child_session_unavailable`。父会话自身的包装工具仍可能可见。

## 统计口径

- **模型。** 计数器在 `Number.MAX_SAFE_INTEGER` 饱和并记录 `counter_overflow`。保留 16 个模型键与 `overflow`，样本按 `executionId` 去重后取最近 20 条。第 17 个不同键并入 `overflow` 时置 `modelBreakdownOmitted` 并记 `model_breakdown_truncated`；即便合并后仍有具名模型，后代自身的省略标记同样保留。`rollup.sources` 每行只含单个后代自身用量，不含其子树。根会话用量取自身响应。缺少测量不代表零消耗。
- **工具。** `toolTimingStart` 以 `sourceSequence` 标记首个文本型耗时测量，无论它来自新事实还是对更早空时长证据的替换。替换时跳过更早仅计入全局的测量。具名桶及 `otherTools` 在 `timing` 中保存耗时与样本数，样本归零时移除。不假定历史数据已回填。由修复前的中间版本构建写入的 dev catalog 可能在 `otherTools.timing` 中保留溢出包装工具的时长（测量证据被冻结，后续替换不会将其排空），汇总会经由 `otherTools` 与包装工具墙钟重复计入；应重建这些 catalog——main 从未把溢出包装工具的时长写入 `otherTools.timing`，且适用有上限估算的口径。自身统计将实测时长作为 `attributedMs`，`overlapMs` 为零。汇总保留 64 个具名工具与 `otherTools`，不重复计算投影已记录的调用。状态未知或运行中的调用需要计时样本才算完整，明确未启动的调用则不需要。
- **重叠。** `agent` 与 `workflow` 的经过时间为 `wallMs = settledAt - startedAt`。有子会话模型统计且可识别包装工具时，估算 `overlapMs = min(wallMs, childAccountedMs)`，取 `attributedMs = wallMs - overlapMs`。子树耗时自底向上累加已观测的 API 延迟与已归因的工具耗时。这不是时间区间的精确交集，并发与数据缺口都可能影响估算。依据不足时，已知经过时间仅保留在原始时长中。时间戳缺失或倒置时不计时长。`agent`/`workflow` 包装工具的执行时长在其桶溢出时不计入 `otherTools.timing`，使汇总经由墙钟时长归因一次，而不是先当作普通溢出工具时长消费、再重复累加墙钟；无关的溢出样本不会抑制包装工具已知的墙钟时长。

## 验收检查

1. 对照 OpenAPI 验证默认、空值和开启汇总时的请求，检查公开接口与 Web Shell 响应一致性、自身耗时归因与生成类型。
2. 检查嵌套代理和工作流、拒绝访问或谱系不符、环路、候选和深度上限、相同时间戳、混合终态及溢出桶。
3. 验证旧测量替换、跨桶迁移、样本移除、64 KiB 投影序列化上限以及缺测或重叠耗时。
