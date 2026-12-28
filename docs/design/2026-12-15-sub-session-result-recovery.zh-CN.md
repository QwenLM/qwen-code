# 子会话结果回收与结构化交付摘要

[English](2026-12-15-sub-session-result-recovery.md) | [简体中文](2026-12-15-sub-session-result-recovery.zh-CN.md)

## 问题与范围

`wait_sub_sessions` 目前只从按派发记录索引的内存取结果。该缓存上限为 128
条、每条最多 8000 个 UTF-16 码元；一旦条目被淘汰，仍在跟踪的任务就退化为
`resultUnavailable: true`，且没有原因。调用方也无法得知交付任务对应哪个可信
PR、分支或 HEAD，而模型最终文本中的自报值没有守护进程元数据支撑。

本次改动增加：

- 有界、按身份隔离的持久化结果记录，使 `wait_sub_sessions` 在内存储结果缓存
  淘汰后仍可回读。
- 含可信 PR/分支/HEAD 元数据的结构化交付摘要，以及结果不可用时的机器可读原因。
- 兼容现有 `result` 与 `resultUnavailable` 字段。

范围之外：S1 的超时语义、S2 的持久化任务索引恢复与通知补投、S4 的追派、另建
任务注册表、扫描转录，以及向列表/Web Shell 暴露结果正文。S1、S2、S3 随 PR A
一起交付，上述切片名只表示职责边界，不是独立发布。

## 现状

`create-sub-session.ts` 在内存中保存按调用方分组的派发记录。已结算的完成结果
存入上限 128 的 `Map`，每条按 8000 UTF-16 码元截断，且不落盘。`trimOutgoing`
在每调用方超过 20 条后移除旧的已结算行；结果缓存淘汰和派发列表淘汰都表现为
`resultUnavailable` 或 `unavailable`。`listOutgoing` 驱动 Web Shell 快照，必须
保持只有元数据。

## 设计

### 结果存储模块

新增 `packages/cli/src/serve/sub-session-results.ts`。存储结果按身份元组隔离：

- 归属工作区身份（`workspaceId`，默认 `hashDaemonWorkspace(boundWorkspace)`）；
- 归一化父会话标识（`parentSessionId`）；
- 目标（`targetSessionId`、`targetWorkspaceCwd`，可选
  `targetWorkspaceId` 与 `daemonLink`）；
- `taskId`。

磁盘布局为
`<runtimeBaseDir>/sub-session-results/<sha256(workspaceId)>/<sha256(canonical identity)>.json`。
文件名不嵌入原始标识或路径。记录内保存身份，读取时重新核对全部身份字段；不匹配
一律视为损坏，不算命中。只对可见、非 `byPerson`、已完成且有文本的结果写盘，且
仅在配置了 `runtimeBaseDir` 时启用（所有生产启动器都会传入）。未传入的测试保持旧
的内存行为。

边界与安全：

- 每个身份一个文件，原子写入（`mode: 0o600`、`noFollow`、`forceMode`），单文件
  最多 128 KiB，结果文本最多 8000 个 UTF-16 码元；
- 每个工作区身份目录最多 256 个结果文件；写入时裁剪最旧的普通文件（绝不删除刚
  写入的路径）；
- 读取要求普通文件且 `nlink === 1`、`size <= 128 KiB`，以 `O_NOFOLLOW` 打开，
  并在循环有界读取前后核对 dev/ino；符号链接、超大文件、非法 JSON、错误结构及
  身份不匹配返回 `invalid`；I/O 失败返回 `error`；
- 不扫描任何转录；只读取精确结果文件与既有会话 sidecar。

模块导出 `writeSubSessionResult`、`readSubSessionResult`、
`subSessionResultPath`、裁剪辅助、身份辅助，以及
`collectTrustedDeliveryMetadata`。

### 启动器接线

`createSubSessionLauncher` 接受可选的 `workspaceId`，并基于 `runtimeBaseDir`
与自身工作区身份构造存储。结算时：

1. 原内存结果缓存仍接收有界结果。
2. 每条记录建立 finalization promise，采集可信交付元数据并在适用时写入持久化
   结果。落盘错误只记日志，不改变任务状态；内存结果仍可用。
3. 若之后内存结果被淘汰而派发行仍在，`queryOutgoing` 按身份读取持久化文件，在
   既有容量限制下回填内存缓存，并返回原 `result`。
4. 若持久化文件缺失、损坏或不可读，响应保留 `resultUnavailable: true`，并增加
   `unavailableReason`（`not_recorded`、`evicted`、`store_corrupt` 或
   `store_unreadable`）。
5. 派发行淘汰仍返回 `unavailable`（现在带原因 `unknown`）；持久化任务索引恢复
   与待投递通知补投仍由 S2 负责。守护进程停止时仍在运行的行恢复为
   `interrupted`，并报告 `unavailableReason: 'interrupted'`。

列表模式（`list_sub_sessions` / `listOutgoing`）保持只有元数据，不读取或暴露
结果正文与交付元数据。

### 响应契约

既有字段保持不变：

- 有最终结果时返回 `result?: string`；
- 已结算但无可回收结果时返回 `resultUnavailable: true`。

等待响应新增字段：

- 已结算行增加
  `delivery: { resultAvailable: boolean; pr?: { number: number; url: string;
state?: 'open' | 'merged' | 'closed' }; branch?: string; head?: string }`。
  缺失可信元数据时省略字段而不是猜测。
- `resultUnavailable: true` 行与 `status: 'unavailable'` 行增加
  `unavailableReason`。取值：`unknown`、`ambiguous`、`failed`、`cancelled`、
  `interrupted`、`lost_contact`、`not_recorded`、`evicted`、`store_corrupt`、
  `store_unreadable`。

`unavailableReason: 'unknown'` 有意同时覆盖未知标识、隐藏记录与派发列表已淘汰
记录，避免泄露其他调用方的工作；`ambiguous` 表示可见任务标识重复。

### 可信交付元数据

`collectTrustedDeliveryMetadata` 只读取与精确目标会话及本次派发对应的守护进程
自有来源：

- 存活桥接的会话摘要/快照（`worktree`、`branch`、`prs`），并校验会话标识、
  工作区 cwd，以及存在时的父会话；
- 目标工作区项目 chats 目录下的持久化 worktree sidecar（严格读取器）与 PR
  sidecar（有界预检；取最新非 `review` 绑定）；
- 通过守护进程侧 `getHeadCommit` 读取该会话 worktree 的 HEAD（短超时有界），
  worktree 已不存在时退回 PR 活动记录中的 `headSha`。

跨守护进程记录跳过本地元数据，因为目标会话在另一守护进程上；缺失字段保持缺失。
从不解析子会话结果文本中的 PR、分支或 HEAD，也不基于模型输出断言验证通过或测试
成功。`resultAvailable` 只表示存在最终答复。

### 与 S2/S1/S4 的边界

- S1 负责超时/执行状态分离；本改动不修改 `SENT_MODE_DRAIN_TIMEOUT_MS` 或状态
  映射。
- S2 负责持久化任务索引、重启恢复与通知补投；本模块只存结果，不演变为任务列表。
- S4 负责向已有会话追派；现有复用/追派路径只新增按 `taskId` 区分的结果身份。

## 合流点

- `packages/cli/src/serve/create-sub-session.ts`：结算写盘钩子、由实际执行的目标
  启动器传入可信元数据采集（同守护进程跨工作区派发可用）、等待快照异步补全，
  以及不可用/交付响应字段。
- `packages/cli/src/serve/run-qwen-serve.ts`：向三个生产启动器传入显式工作区哈希
  （`workspaceId`）。
- `packages/core/src/tools/sub-session-query.ts` 既有查询工具原样透传 JSON；其
  体积预算已把新增元数据计入开销。

## 风险与约束

- 等待时异步补全可能读取 sidecar 或对每个已结算 worktree 任务执行一次有界 git
  命令；失败与超时降级为省略元数据。
- 结果文件按工作区有界；高频写入可能裁掉较旧结果，若派发行仍在则降级为
  `resultUnavailable` + `evicted`。
- `workspaceId` 稳定性依赖调用方使用同一 runtime base 与工作区哈希；即使其余
  标识字段全部相同，不同工作区身份也不能读取另一工作区结果文件。

## 验证计划

自动化测试覆盖：

- 模块：跨工作区/父会话/目标/taskId 的身份隔离，安全读写，符号链接/超大/损坏/
  身份不匹配拒绝，有界裁剪；
- 启动器：同会话多轮（新建 + 追派 taskId）、派发行仍在时内存结果缓存淘汰后的
  回读、文件缺失与损坏原因、共享 runtime base 下的跨工作区隔离、`byPerson`/
  列表不暴露、可信 PR/分支/HEAD 选择（含过滤 review PR 与 sidecar 回退），
  以及模型自报但无可信元数据时字段缺失；
- core 查询工具既有透传/预算测试。

## 验收标准

1. 现有 `result`/`resultUnavailable` 行为与精确列表元数据保持兼容；不可用行增加
   原因。
2. 派发行仍在时，内存结果缓存淘汰后的已完成结果能从磁盘返回同一有界文本；存储
   损坏或缺失返回 `resultUnavailable: true` 与
   `store_corrupt`/`evicted`/`store_unreadable`。
3. 交付元数据只来自目标会话的守护进程元数据；模型自报的 PR/分支/HEAD 永不写入
   结构化字段。
4. 结果按工作区身份、父会话、目标与 taskId 隔离；文件有界且读取安全；列表/
   Web Shell 永不暴露结果正文。
5. `npm run build`、`npm run typecheck` 与目标测试通过。

## 待定问题

无阻塞问题。未来 S2 集成可复用结果存储命名空间，但任务索引持久化与补投仍刻意
分离。
