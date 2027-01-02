# 托管 Worker 环境分发

[English](worker-environment-routing.md) | [简体中文](worker-environment-routing.zh-CN.md)

## 缺口与范围

P0 控制面方案。`SubmitHarnessTurn` 没有元数据槽，且提交可能早于绑定。`shellEnvironment` 是用户配置，并非 Worker 证据。Web Shell 环境事件描述历史生命周期。JVM 和 Harness 的系统均不能代表远端执行环境。不改 SDK、Worker 接收端、UI、存储或授权。

## 分发

- `packages/managed-agent-server/control-plane` 中的 `WorkerEnvironmentRouting` 接受可选 `Source` bean。接收端必须返回针对确切在线绑定及租约的即时脱敏观测，旧版、离线或有歧义时返回空。读取不预热。没有该 bean 时直接省略字段，不查询。`WorkerEnvironmentRouting` 保持无状态，不回退到历史值。
- `server` 中 `RuntimeBrokerHttpController` 装配 `RuntimeBrokerHttpProtocol`：在授权预热后向 `POST /internal/runtime-broker/v1/runtimes:warm` 响应根部加入可选 `workerEnvironment`。Hosted 工具回合在此获知实际绑定及代次。保留提示摘要。`packages/serve/src/hosted-workspace-broker.ts` 的 `warm()` 清除旧证据并随该身份消费此字段。
- `EmbeddedRuntimeBroker` 实现 `Source`。上下文安装前，通过带 `X-Qwen-Managed-Worker-Environment: 1` 的已认证 Managed Context 证明请求获取实时标签，不获取执行租约，不使用证明缓存；`HttpRuntimeTransport.observeWorkerEnvironment` 保持无缓存底层探测，HTTP 超时上限为两秒。`EmbeddedRuntimeBroker` 对同一租约的并发探测做单飞合并，并仅在 `RuntimeBrokerService.isBindingWarm` 对该确切绑定、代次及租约成立时，将非空观测结果最多复用 30 秒（`DEFAULT_CONFIRM_FRESHNESS`）；未预热、排空、不可用、换绑、时钟回拨、空结果或探测失败均立即失效并实时探测，不回退到历史值。投影在 HTTP 执行器上运行，不占用 Broker 完成回调线程。模型最多等待五秒获取可选信息；Worker 响应慢时首个请求可能缺少环境信息。
- `ManagedAgentService` 仅在 `POST /api/agent/web-shell/v1/sessions/get` 通过会话可读检查后，投影到既有开放字段 `environment.workerEnvironment`，保留事件字段。列表和元数据读取不探测。不新增路由或模式类型。
- 用 `findBindingForHarnessSession` 解析，Web 侧核对租户、Workspace 代次及存储，校验会话归属或允许的共享隔离、READY、有租约且未排空。观测后复核身份和租约。快照不能授权。仅输出 `platform`、`arch` 和可选的 `osVersion`、`shell`、`executionEnvironment` 标签。有效权限未经证实则省略能力。不输出路径、凭据、标识或原始映射。

## 验收与依赖

测试两种响应、证据缺失、错误作用域、排空、换绑、字段过滤、租约级有界新鲜度复用与失效，以及并发单飞合并。接收端和 Hosted 消费仍是联合验收依赖；与父会话验证真实首轮、离线和换绑。上线前确认接收端脱敏标签词表。
