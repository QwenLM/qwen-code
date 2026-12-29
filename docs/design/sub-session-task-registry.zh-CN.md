# 持久化子会话任务注册表

[English](sub-session-task-registry.md) | [简体中文](sub-session-task-registry.zh-CN.md)

## 问题与范围

Daemon 的子会话任务目前只保存在内存中：launcher 的 `outgoing`、`results`、
`waiters` 集合在重启后全部丢失。父会话会丢失任务列表与等待查询结果，崩溃前
已经构造好的完成通知也无法送达父会话。

本改动增加一个轻量的持久化任务注册表，以及一个有界的完成通知 outbox，用来
保存“已完成但尚未被父会话接受”的完成通知；重启后等待查询也能依据恢复的任务
状态正常结束。

明确不在范围内：

- 不修改 sent 模式 30 分钟 drain 超时机制（S1）。
- 不修改既有子会话追派逻辑（S4）。
- 结果正文与 deliverable 由 S3 基于同一复合身份回收。本注册表不保存结果正文、
  摘要或完整转录；重启后恢复的已完成任务由 S3 结果存储提供回读前返回
  `resultUnavailable: true`。唯一的例外是 outbox 中保留“已经构造完成、等待父
  会话持久化接受”的完成通知信封，父会话接受后立即删除。S1、S2、S3 随 PR A
  一起交付，上述切片名只表示职责边界，不是独立发布。
- 注册表不保存原始 prompt，也不会自动重跑恢复出来的任务。由 prompt 派生的
  标题在持久化任务行和持久化 outbox 通知的标题槽位（`label`、`displayText`
  中的链接标签和 `modelText` 的 `<summary>` 标题）中脱敏为 8 位短会话 id。
  本地 outbox 按**完成时**的标题来源判定脱敏：手动标题（含 turn 中途改名为
  手动）和未变的显式 `name` 标签原样保留，而 auto 或无来源标记的标题及 prompt
  派生的兜底标签会被脱敏。linked 信封没有 `remote.label` 的来源字段，因此非
  person 的 linked outbox 只要远端给了非空 `label` 或本地未传 `name`，就一律
  脱敏标题槽位；只有当远端 `label` 为空且本地给了显式 `name` 时才保留该 `name`
  （person 的 linked 信封本身已使用短 id）。信封内的结果正文、`/send` 消息与
  `sentMessageContext` 绝不脱敏。实时投递仍发送未脱敏标题，而重启后的补投
  使用这份持久化的 outbox 信封。

## 身份与隔离

每个注册表属于一个 daemon 工作区，并按调用方（父会话）一文件存储：

- 工作区身份：`sha256(workspaceCwd).slice(0, 16)`，与 daemon 的工作区哈希
  推导一致。它是路径组成部分，共享同一 runtime 目录的不同工作区无法互相读取。
- 父会话身份：文件名是
  `sha256(normalizeSessionIdForLookup(parentSessionId))`；文件内同时保存规范化
  后的父会话 id、工作区 id 与工作区路径，读取时必须匹配。任意 id 都无法逃逸
  目录。
- 目标身份：每条任务行保留现有的目标字段（`sessionId`、`workspaceCwd`、
  `daemonLink`、`workspaceId`、`workspaceGeneration`）以及任务 `id`。注册表
  不会合并重复的 taskId；内存与磁盘上以随机 `recordId` 区分记录。outbox 条目
  保存相同的目标快照、`recordId` 与 `taskId`，只有二者匹配其任务（或任务
  因超界被裁掉）时才有效。
- 代际身份：每个 launcher 实例有随机 `instanceId`，写入 running 行的
  `ownerInstanceId`。新实例读取到属于其他实例的 `running` 行时，将其标记为
  `interrupted`（而不是 `failed`）。已知的 `failed`、`completed`、`cancelled`
  状态原样保留；若该行已有 outbox 通知，则以通知里的终态为准，而不是误报为
  中断。

## 持久化接口

`packages/cli/src/serve/sub-session-task-registry.ts` 导出：

- `OutgoingSubSessionStatus`（`running | completed | failed | cancelled | interrupted`）
- `OutgoingSubSessionTask` 与 `PersistedSubSessionTask`（任务元数据加内部
  `recordId` / `ownerInstanceId`）
- `SubSessionTaskTarget`、`PersistedSubSessionNotification`、
  `SubSessionParentSnapshot`、`RecoveredPendingNotification`
- `SubSessionTaskRegistry`：
  - `loadParent(parentSessionId)`：加载并迁移一个父会话的快照
  - `saveTasks(parentSessionId, tasks)`：替换有界任务行
  - `recordSettled(parentSessionId, tasks, pending?)`：把终态切换与待投递完成
    通知原子写入
  - `recordPendingNotification(parentSessionId, pending)`：为早于结算或独立到达
    的完成通知挂上 outbox 条目
  - `acknowledgePendingNotification(parentSessionId, recordId, taskId)`：仅在
    两个 id 都匹配时删除对应 outbox 条目
  - `hasPendingNotification(...)`：检查 outbox 条目是否仍存在
  - `recoverWorkspace()`：扫描本工作区所有通过校验的父会话文件，把旧代
    running 行迁移为 `interrupted`，并返回待投递 outbox 条目
- `createFileSubSessionTaskRegistry(options)`

daemon runtime base 目录下的存储布局：

```
<runtimeBaseDir>/serve/sub-session-tasks/<workspaceId>/<sha256(parent)>.json
```

每个 JSON 文件带版本号（`version: 1`），保存工作区/父会话身份、有界的
`tasks` 与 `pendingNotifications`。文件权限为 `0600`，通过临时文件加
fsync/rename 原子写入；目录权限为 `0700`。

## 接线点

`packages/cli/src/serve/create-sub-session.ts` 中的
`createSubSessionLauncher` 接受可选的 `taskRegistry` 注入；未注入且存在
`runtimeBaseDir`（三个生产 daemon launcher 调用点均传入）时，会为
`boundWorkspace` 创建文件注册表。

- `ensureParentLoaded` 在首次 list/query/launch 时加载父会话快照，并把持久化
  行映射到现有内存任务列表。
- `started` / `waiting` / `settled` 持久化任务元数据；`settled` 在已有完成通知
  时把通知一并原子写入。
- 本地 sent 与跨工作区 report 流程把通知传入 `settled`，并在父桥接受后才确认
  outbox。
- linked-daemon 流程在开始本地投递前记录 outbox，接受后确认删除。
- 启动定时器扫描工作区注册表，并在启动完成前重试等待 bridge 存在且工作区信任
  就绪；随后按父会话顺序通过 `deliverSentCompletion` 补投待投递完成通知（仍遵守
  信任撤销与关闭中止）。投递失败时条目留在磁盘，等待后续重启再试。
- `listOutgoing` 与 `queryOutgoing` 读取恢复行。恢复的终态行没有缓存结果正文，
  因此按 taskId 等待时返回 `resultUnavailable: true`；等待器本身不持久化。
- SDK 状态联合类型新增 `interrupted`；Web Shell 机群桶目前把 `interrupted`
  归入 failed 桶，同时保留原始 status 供展示层使用。

## 边界与损坏处理

- 每个父会话最多保存 64 条任务行与 20 条待投递通知；序列化文件上限 2 MiB。
  超限时优先裁剪最旧的已结算行与最旧的 outbox 条目，并保持文件在上限内。
- 不持久化未知字段，因此原始 prompt、结果正文或任意附加载荷无法随任务或通知
  对象落盘。
- 读取时拒绝软链、非普通文件、属主不符、超大文件、非法 JSON、版本/工作区/
  父会话身份不匹配、字段损坏、重复 recordId，以及目标不匹配的待投递通知。
  被拒绝的文件会记录运维告警并被忽略；daemon 继续运行，后续任务更新可以原子
  覆盖损坏文件。
- 重启时，恢复的 `running` 行变为 `interrupted` 并填入 `endTime`；不会启动或
  重放任何任务。待投递完成通知幂等补投：父会话按已持久化通知的 taskId 去重，
  因此“父会话已接受但还没确认 outbox”时崩溃，也不会产生重复通知或重复续跑。

## 验收

- 单元测试覆盖往返/原子性/权限/作用域、代际迁移（`interrupted` 与 `failed`
  区分）、崩溃窗口状态推导、跨目标重复 id、边界裁剪、损坏/软链/超大文件拒绝、
  字段剥离与 outbox 确认隔离。
- Launcher 测试覆盖重启后父任务列表与等待查询恢复、`resultUnavailable` 语义、
  不自动 spawn/重放 prompt，以及已完成未投递通知在重启后补投一次、确认后不再
  重复投递。
- 使用独立临时 HOME 的真实 daemon 验证重启恢复与重复投递幂等性（见 E2E 计划
  与证据路径）。
