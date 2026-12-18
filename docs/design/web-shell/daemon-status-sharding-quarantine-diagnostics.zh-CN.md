# Daemon 状态分片与隔离诊断

[English](daemon-status-sharding-quarantine-diagnostics.md) | [简体中文](daemon-status-sharding-quarantine-diagnostics.zh-CN.md)

## 状态

已在 Web Shell 的 Daemon 状态界面实现，仅提供只读诊断。

## 问题

Daemon 状态响应已经包含 ACP 通道隔离记录、分片子进程数量、ACP 挂载摘要、在途准入计数、预附着帧缓冲以及内存压力下的子进程承诺数，但 Web Shell 只展示了其中一小部分。排查高并发退化时，运维人员无法看到哪些工作区通道被隔离、ACP 子进程与连接如何分布在各工作区挂载上，也无法判断预附着缓冲是否保护失败。工作区全量诊断也只能描述主工作区，没有办法查看其他已信任工作区的 MCP、技能、工具、提供方、环境、预检、Hooks 与扩展诊断。

## 目标

- 在 Overview 与 Diagnostics 页呈现既有高并发与隔离字段，并兼容缺少这些字段的旧版 Daemon。
- 支持 `GET /daemon/status?detail=full&workspace=<id|path>` 从所选工作区运行时采集 8 项工作区诊断。
- 保持 Web Shell 对不理解 `workspace` 查询参数或缺少新增字段的旧版 Daemon 的兼容性。

## 非目标

- 不新增停止工作区运行时等写操作。
- 不修改清理、磁盘空间、日志与启动、SSE 准入文案或指标图表；这些属于并行切片。

## 后端设计

### 路由所有权分类

`GET /daemon/status?detail=full&workspace=<selector>` 的 8 项 `full.workspace`
诊断属于**所选运行时作用域**；聚合的运行时传输、隔离、`full.sessions` 与 ACP
挂载摘要仍描述整个 Daemon，属于**进程全局作用域**。未携带 `workspace` 的默认请求保持**旧主工作区作用域**，与既有行为逐字节兼容。

### 选择与 fail-closed 语义

选择器为工作区 id 或绝对路径，按工作区注册表解析并排除内部工作区。解析严格
fail-closed，绝不回退到主工作区运行时：

- 非 `full` 的 `detail` 携带 `workspace` → `400`
  `workspace_requires_full_detail`。
- 空字符串、纯空白或重复非字符串选择器 → `400` `invalid_workspace`。
- 未知、已移除或内部工作区 → `404` `workspace_not_found`。
- 未信任工作区 → `403` `untrusted_workspace`。
- 非活跃工作区（`draining`、`transitioning`、`blocked` 或残留的已移除条目）→
  `409` `workspace_not_active`，并返回当前状态；已从注册表移除的工作区 → `404`
  `workspace_not_found`。
- 活跃且已信任的工作区 → `200`，并在 `full.workspaceTarget` 中返回所选工作区
  （`id`、`cwd`、可选的 `displayName`、`primary`）。

解析成功后，8 项工作区诊断全部读取目标运行时的工作区服务、bridge、
`workspaceCwd` 以及用于 Hooks 评估的运行时环境元数据，不会把主工作区的 bridge
或工作区服务混入非主工作区结果。冷启动期 bootstrap 状态路由尚无工作区注册表，
因此收到 `workspace` 时返回 `503` `workspace_runtime_unavailable` 并带
`Retry-After`，而不会返回主工作区诊断。

### 传输与 SDK

状态路由通过 `parseDaemonStatusQuery` 透传可选的 `workspace` 查询参数。TypeScript
SDK 在 `DaemonStatusRequestOptions` 中新增 `workspace`，仅在 `detail=full` 时附加到查询串，并在类型中增加 `workspaceTarget` 与 `runtime.sessions.admissionInFlight`。未选择工作区时不发送 `workspace` 参数，兼容旧版 Daemon。

## Web Shell 设计

### Overview

- 运行时卡片在 `quarantinedCount > 0` 或 `quarantined` 非空时展示隔离区块，列出每个通道的工作区尾部路径（悬停显示全路径）、原因、排空截止时间、退出未确认标识与执行引擎。
- 运行时卡片在已上报且大于 0 时展示在途准入数。
- 内存卡片在存在时展示 `committedAcpChildren`。
- Limits 卡片在字段存在时展示 `maxSessionsPerChild`。
- Transport 卡片展示紧凑的预附着缓冲汇总（已用/峰值帧数与字节数），保护失败数非零时以警告高亮。

### Diagnostics

- 独立的 ACP 挂载与分片卡片列出每个挂载的工作区、主工作区徽章、活跃 ACP 子进程数、连接数、WS 流数与保护失败数，并汇总存在缓冲积压帧的连接。旧版 Daemon 缺少 `acpMounts` 时降级为连接数与积压连接列表。
- 当报告包含多个工作区时，Workspace Diagnostics 卡片头部展示工作区选择器。默认选中主工作区且不传 `workspace` 参数；已信任的次要工作区发送 `detail=full&workspace=<id>`；未信任工作区禁用并注明原因。切换时展示加载态、目标工作区路径，以及旧版 Daemon 拒绝或忽略参数时的友好提示。若响应缺少与所选工作区匹配的 `workspaceTarget`，不会把它当作目标工作区诊断展示。请求在途期间，保留的 full 响应若属于其他选择，其目标元数据不会用于目标标签，也不会进入诊断导出。若摘要请求不可用，显式选择仍会发起请求，并在拿到工作区列表后立即校验；若所选工作区已变为未信任或已移除，则清空选择。

### 诊断导出

剪贴板导出新增隔离详情、在途准入数、子进程承诺数、`maxSessionsPerChild`、预附着高水位与保护失败计数、ACP 挂载、积压连接以及所选工作区目标，工作区 id 与路径沿用既有诊断脱敏逻辑。

## 风险与缓解

- **跨工作区数据泄露**：目标诊断只从所选运行时读取；测试对主工作区的 bridge/服务方法设置 spy，证明副工作区请求不会调用它们。
- **静默回退主工作区**：所有被拒绝的选择器状态都返回明确 4xx，bootstrap 路由返回 503。
- **旧 Daemon 不匹配**：默认路径不发送新查询参数；选择器通过缺失 `workspaceTarget` 或 HTTP 400 识别不支持按工作区诊断并给出说明。

## 验证

- 后端单测覆盖查询解析、目标运行时诊断、所有 fail-closed 工作区状态、bootstrap fail-closed 行为以及默认兼容性。
- 前端单测覆盖隔离详情、预附着汇总、内存与 Limits 新增项、包含与缺少 `acpMounts` 的 ACP 挂载卡片、工作区选择器行为、加载/错误/不支持状态以及导出新增内容。
- 语言包一致性测试覆盖 `en`、`zh-CN`、`zh-TW`、`ru`、`ar`。
- 浏览器截图覆盖桌面端与移动端诊断界面。
