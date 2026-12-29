# 结清历史 external 绑定

[English](2026-11-21-external-binding-settlement.md) | [简体中文](2026-11-21-external-binding-settlement.zh-CN.md)

## 问题与范围

历史 EPHEMERAL 绑定在平台资源已终止、或原请求尚未分配就被拒绝后，仍可能阻塞 placement。当前执行 profile 无法重建历史 boot 字节。本次只结清原绑定，不授权历史 profile 执行，也不替换存活 Worker。

## 决策

终态退役只对已保存的 provider、seed、request 与 handle 身份做结构校验。可信宿主必须独立重新观察原始分配确已终止。现有整个工作区的空闲、归属、版本、slot 和存储约束保持有效。

历史 developer-process-group Worker 把扩展配置保存在 version 1 handle 中。终态校验接受这种已保存的结构，检查原始配置，无需重建 boot。这些 Worker 的公共 Shell 会话通过现有工作区空闲检查后，可保留会话及其 Workspace 归属。

会话此前的操作已记录为终态且其他空闲检查通过时，可以执行结清。已删除的托管会话 head 在压缩覆盖其 journal revision 后，可作为日志已结清的证据。孤立 head、待处理的日志条目、活动操作和未结束的 Turn 仍会阻止结清。

结清 LOST 原绑定需要登记为 EPHEMERAL 的存储及已核实的终止证明。持久存储和仍持有活动操作租约的原绑定继续由 Broker 的常规 LOST 恢复流程处理。

从未分配的取消是独立路径，与 `retire()` 一样属于可信宿主嵌入接口，而非仓库内调用方。对 MAS 管理的绑定、slot 与存储行，它只释放原绑定，并拒绝任何后续 placement 仍可能采纳的状态。它本身不拦截后续分配：宿主在同一分配互斥锁下为精确原请求持久写入不可变 REJECTED 取消墓碑，所有后续分配在调用平台前先检查墓碑。已有任何分配回执（包括结果未知）均拒绝取消。本版本中，释放后再确认分配已找不到原绑定，MAS 无法在供给路径追加墓碑，因此跳过墓碑检查的宿主不属于本契约。

MAS 接受可信取消验证器，不接受客户端证据。检查 OWNER、已注册 EPHEMERAL 存储、精确工作区及绑定代次与版本、PROVISIONING 或 RECOVERY_BLOCKED 状态、无 lease、无 attestation、无存活绑定操作、无 runtime-session/tool 历史，且该绑定未占用存储。只释放原绑定及其精确 slot。较新绑定与 slot、其他绑定的 holder、工作区状态及业务会话保持不变。

取消时工作区保持 ACTIVE，回执记录原绑定被围栏的版本。终态退役先暂停工作区，可信宿主记录原分配已退役后再恢复。两种已提交的结清都可以通过精确请求的 `inspect()` 读回。服务解码 version 2 的取消记录，并根据存储的证明重算摘要。匹配的 `resume()` 原样返回取消回执，即使后续操作已开始排空工作区，也不会改变其状态。

两条路径在既有 WORKSPACE_RETIREMENT 审计中保存不可变且独立的证明类型。取消使用 version 2 plan 和 NEVER_ALLOCATED_AND_CANCELLED 证明，不伪造 Sandbox 或 Terminated 观察。不新增 DDL。宿主墓碑先提交，MAS 再释放。若两次提交之间失败，重试时宿主重新读取同一墓碑，更新观察时间并保留原审计身份。

## 风险与验证

没有回执不等于没有资源，必须同时持久阻断未来分配。平台结果未知时拒绝取消。slot 空闲且 last generation 等于原绑定代次时，取消以同一个 fail-closed 409 拒绝：仓库只在原绑定转为非活动的同时清除 `ma_runtime_slot`，因此该组合只可能是需要对照宿主权威分配记录做运维核对的历史数据。
过期版本、错误身份、活动执行及错误归属均拒绝原生释放写入。执行 profile 准入保持不变。

定向回归覆盖历史终态身份可验证但仍不可执行、取消幂等、过期或错误证明、执行与 attestation 拒绝，以及其他 READY 绑定保持不变。`ExternalBindingSettlementMySqlIT` 以 `mysql-integration` 用例在 InnoDB 上覆盖结清写入：终态退役、从两种源状态取消并放置后继绑定与回执重放、重叠取消请求的幂等回执、无效注册以及被服务自身仅限 EPHEMERAL 的围栏拒绝的持久注册的退役拒绝，以及四键历史 handle。重叠取消用例验证两个调用共用一条已提交的回执。放置与取消并发时的加锁顺序及死锁行为仍需单独验证。

真实宿主验收须证明宿主在原生释放前已持久化取消墓碑，并据此拒绝已取消请求的迟到分配。验收还须证明原绑定达到 RELEASED、其他 READY 绑定保持不变，并且后续 Worker 实际达到 READY。

## 状态

从 #18114 拆分，目标分支为 main。真实宿主与 Worker 的部署验收单独跟踪。
