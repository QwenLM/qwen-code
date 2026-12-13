# Managed Harness Pull：无监听拉取执行与 SIGTERM 优雅排空（P6.4）

[English](2026-12-03-managed-harness-pull-listenerless.md) | [简体中文](2026-12-03-managed-harness-pull-listenerless.zh-CN.md)

状态：设计提案，2026-12-03。本文是 [#18514](https://github.com/QwenLM/qwen-code/issues/18514) 拉取调度提案的 P6.4 切片，承接 [#18948](https://github.com/QwenLM/qwen-code/pull/18948)（P6.1–P6.3，将 Java 控制面统一至 Pull 调度并移除 Push 模式）以及 [#19031](https://github.com/QwenLM/qwen-code/pull/19031)（将 Kubernetes Helm Chart 拆分为通过内部 HTTPS 通信的独立 `server` 与 `harness` Deployment）。P6.4 移除 Pull 模式 Hosted Harness 进程上残余的私有回环 TCP 监听器，将拉取到的工作完全改为进程内分发，将 `SIGTERM` 直接接入优雅所有权排空，并将 Kubernetes 探针、systemd、本地启动器与集成测试夹具全部迁离回环 Harness 端口。

## 1. 问题与现状

在 [#18948](https://github.com/QwenLM/qwen-code/pull/18948) 与 [#19031](https://github.com/QwenLM/qwen-code/pull/19031) 之后，Java 控制面已不再向 Hosted Harness 工作进程发起任何出站连接。所有 Session 打开、Turn 执行、事件投递、侧查询、客户端文件操作、生命周期流转以及对象链接包准备，均通过 Harness 工作进程的出站 work poll 送达。然而，每个 Pull 模式的 `qwen serve --profile hosted-harness` 进程仍因三个遗留原因绑定了私有回环 TCP 端口（`127.0.0.1:4170`）：

1. **`hosted-harness-work-poll.ts` 的回环自分发：** `startHostedHarnessWorkPoll` 接收 `selfUrl: () => "http://${host}:${getPort()}"`，经由本地回环 TCP 向 `/capabilities`、`/session/:id/load` 以及每个 holder-channel 或包准备 `WorkRequest` 发起本地 HTTP 请求（并为此在 10 分钟包准备路径上保留了单独的 `http.request` 绕过函数 `localWithoutHeaderTimeout`）。
2. **外部回环 HTTP 探活：** `deploy/kubernetes/chart/templates/deployment-harness.yaml` 对 `http://127.0.0.1:4170/health` 执行 startup、liveness 与 readiness 探测；`managed-local-serve.ts`、`scripts/managed-agent-dev.js`、`scripts/run-managed-agent-server-e2e.ts` 及约 20 个 Pull 模式 `Hosted*IT` / TS 驱动夹具仍为 Harness 预留端口并轮询 `http://127.0.0.1:<port>/capabilities` 或 `/health`。
3. **仅限 HTTP 触发的实例排空：** `HostedHarnessInstance` 只有在外部调用 `POST /internal/hosted-harness/v1/instance:drain` 时才会切入 `QUIESCING`。当 Kubernetes 在 `<release>-harness` 滚动升级期间发送 `SIGTERM`（[#19031](https://github.com/QwenLM/qwen-code/pull/19031) 中 `terminationGracePeriodSeconds: 60`）或 systemd 停止 `qwen-hosted-harness.service`（`TimeoutStopSec=60s`）时，`serveAppLifecycle.close()` 会并行立即中止 `stopHostedWorkPoll`，而不会先停止认领新工作、干净释放空闲 Session 并在活跃 Session 完成或释放期间保持 work poll 运行。

## 2. 目标与非目标

### 目标

- **严格无监听 Pull 模式：** 只要 `qwen serve --profile hosted-harness` 在设置了 `QWEN_MANAGED_HARNESS_WORK_URL` 的环境中运行，就绝不绑定 TCP 监听器、绝不写入守护进程发现记录，并在 CLI 收到 `--port`、`-p`、`--hostname`、`--tls-cert` 或 `--tls-key` 时失败关闭。
- **进程内 Express 分发：** 用基于未绑定 `http.createServer(app)`（永不调用 `.listen()`）与内存 `Duplex` 套接字对的进程内分发适配器，替代 `hosted-harness-work-poll.ts` 中的回环 `fetch(selfUrl() + ...)` 与 `localWithoutHeaderTimeout`，完整保留 Node `IncomingMessage`/`ServerResponse` 语义、Express 中间件、Bearer 与协议头校验、`HostedHarnessInstance.track`、二进制与流式响应体、`AbortSignal` 取消，以及长耗时包准备不受 5 分钟响应头超时限制的特性。
- **优雅 `SIGTERM` / `SIGINT` 排空：** 在 `HostedHarnessInstance` 上暴露 `beginDrain()`，并在 Pull 模式停机时执行有序流程：切入 `QUIESCING`（`freeSlots=0`、`preparationSlots=0`，启动所有权释放轮询，立即刷新健康状态文件），保持 work poll 运行直至全部持有 Session 与在途包准备排空或达到 `QWEN_HOSTED_HARNESS_DRAIN_TIMEOUT_MS`（默认 `45_000` 毫秒），再依次停止包准备、停止 work poll、删除健康状态文件并干净退出。第二次信号仍立即强制退出。
- **非 TCP 健康/就绪状态文件与 Kubernetes 探针：** 在 `QWEN_RUNTIME_DIR`（或 `QWEN_HOSTED_HARNESS_HEALTH_FILE`）下原子维护 JSON 健康状态文件（`hosted-harness-health.json`），于启动、轮询成功/状态切换、每 5 秒心跳以及 `beginDrain()` 时更新。更新 `deploy/kubernetes/chart/templates/deployment-harness.yaml`（基于 [#19031](https://github.com/QwenLM/qwen-code/pull/19031)），移除 `--hostname` / `--port` 并将 startup、liveness 与 readiness 探针切换为读取该文件。
- **迁移全部 Pull 模式调用方与验证夹具：** 从 `distribution/systemd/qwen-hosted-harness.service`、`managed-local-serve.ts`、`scripts/managed-agent-dev.js`、`scripts/run-managed-agent-server-e2e.ts`、`integration-tests/helpers/hosted-harness-process.ts` 及所有 Pull 模式 Java `Hosted*IT` / `EventTransportMultiNodeGate` 类中移除 Harness 端口分配与回环 HTTP 探活。

### 非目标

- **移除非 Pull 直连 HTTP 测试模式的回环监听器：** 当 `--profile hosted-harness` _未设置_ `QWEN_MANAGED_HARNESS_WORK_URL` 时（供不带 Spring 控制面的独立 CLI 进程测试，如 `integration-tests/cli/hosted-harness-process.test.ts` 与 `HostedSideQueryProcessIT`），回环监听器保持不变，避免破坏直连 CLI 接口测试。
- **修改 Java 控制面协议或 SQL 表结构：** `V1__managed_schema.sql`、`HarnessWorkPoll`、`HarnessPoolConnector` 及 work-poll / holder-channel / event-ingest HTTP 协议无需生产代码变更。
- **引入 mTLS 客户端证书或按实例隔离的轮询身份：** 仍作为独立里程碑推进。

## 3. 设计决策

| 决策项                             | 选择                                                                                                                                                                                                                                                                                                               | 理由                                                                                                                                                                                                         |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Pull 模式监听策略                  | 严格无监听（方案 A）：设置 `QWEN_MANAGED_HARNESS_WORK_URL` 后一律禁止 TCP 监听；CLI 遇到 `--port`、`-p`、`--hostname`、`--tls-cert` 或 `--tls-key` 直接失败关闭                                                                                                                                                    | 保证任何生产 Pull 模式 Harness 绝不意外打开或冲突私有 TCP 端口，消除启动器与测试夹具之间的双模式漂移                                                                                                         |
| 进程内 Express 分发                | 未绑定 `http.createServer(app)`（绝不 `.listen()`）配合内存 `Duplex` 套接字对（`createMemorySocketPair`）与 `http.request({ createConnection })`                                                                                                                                                                   | 零 TCP 套接字、零系统文件描述符，同时保持 100% 原生 Node HTTP/1.1 编解码、Express 中间件、`res.once('finish')` 计数、`AbortSignal` 取消，且无 undici 5 分钟响应头超时                                        |
| `ServeAppLifecycleController` 集成 | 在 `bindServer(...)` 旁新增 `bindListenerless({ startupReady, drainHost })`                                                                                                                                                                                                                                        | 直接复用启动准入、应用排空、宿主排空与幂等 `close()`，无需伪造监听套接字                                                                                                                                     |
| `SIGTERM` 排空顺序与超时           | 单一顺序化的 Pull 模式应用排空：`beginDrain()` -> 等待 `DRAINED`、在途包准备与在途 work-poll 应答均归零，上限 `QWEN_HOSTED_HARNESS_DRAIN_TIMEOUT_MS`（默认 `45_000` 毫秒）-> `preparation.close()` -> `stopHostedWorkPoll()` -> `stopHostedMountHandbacks()`                                                       | 排空期间保持 work poll 运行以便已持有 Session 继续收到取消/审批/关闭请求并完成回包；45 秒稳妥落入 Kubernetes `terminationGracePeriodSeconds: 60` 与 systemd `TimeoutStopSec=60s` 内；空闲实例 0 毫秒立即完成 |
| 非 TCP 健康状态文件                | 原子写入 JSON 文件（`format: 'qwen-hosted-harness-health/1'`），路径为 `QWEN_HOSTED_HARNESS_HEALTH_FILE` 或 `${QWEN_RUNTIME_DIR \|\| os.tmpdir()}/hosted-harness-health.json`，包含 `pid`、`instanceId`、`bootId`、`state`、`pollStatus`、`startedAt`、`lastPollAt`、`updatedAt`；干净停机时删除                   | 在 `readOnlyRootFilesystem: true` 下可直接复用 `deployment-harness.yaml` 已挂载的 `QWEN_RUNTIME_DIR` 卷，不依赖额外套接字或外部工具，同时提供进程活性与轮询/排空就绪度                                       |
| Kubernetes 探针语义                | `startupProbe`：文件合法、PID 存活、`updatedAt` 新鲜（`< 30s`）；`livenessProbe`：同上（控制面短暂不可达时不失败，避免 Pod 崩溃循环）；`readinessProbe`：存活、新鲜、`state === 'ACCEPTING'` 且 `pollStatus === 'ok'`                                                                                              | `RollingUpdate` 收到 `SIGTERM` 进入 `QUIESCING` 时立刻切为 `NotReady` 并保留容器完成排空；事件循环卡死或进程被冻结时触发重启；避免控制面滚动升级连带杀掉所有 Harness                                         |
| `HostedPublicWorkspaceIT` 去端口化 | 用 `SIGTERM`（`poolSuccessor.destroy()`）替代 `b.drainInstance(...)`；加载中途强制停机门禁改用 `destroyForcibly()`；延迟过期 create/load 栅栏用例改为经 work-poll 代理重放 `WorkRequest` 并检查 `:reply`；停靠扩展包准备改走 Pull `HarnessConnector.preparePackage`；成员状态检查改读 `hosted-harness-health.json` | 端到端覆盖真实无监听生产路径（SIGTERM 排空、延迟轮询投递栅栏、Pull 包准备），不再调用已移除的回环监听端口                                                                                                    |

## 4. 详细组件改动

### CLI（`packages/cli/src/serve/` 与 `packages/cli/src/commands/serve.ts`）

- **`packages/cli/src/commands/serve.ts`：** 新增导出函数 `validateHostedHarnessPullFlags(args: readonly string[])`，当 `argv.profile === 'hosted-harness'` 且设置了 `QWEN_MANAGED_HARNESS_WORK_URL` 时调用，拒绝 `--port`、`-p`、`--hostname`、`--tls-cert` 与 `--tls-key`。
- **`packages/cli/src/serve/hosted-harness-profile.ts`：** 新增 `isHostedHarnessPullMode(opts)` 与 `hostedHarnessDrainTimeoutMs()`（解析可选的 `QWEN_HOSTED_HARNESS_DRAIN_TIMEOUT_MS`，默认 `45_000`）。在 `validateHostedHarnessProfile` 中，设置 `QWEN_MANAGED_HARNESS_WORK_URL` 时跳过 `--hostname` 回环要求（不绑定套接字）、强校验 `QWEN_HOSTED_HARNESS_INSTANCE_ID`、拒绝 `tlsCert` / `tlsKey`，并校验 `hostedHarnessDrainTimeoutMs()`。
- **`packages/cli/src/serve/hosted-harness-local-dispatch.ts`：** 新增轻量模块，通过未绑定 `http.createServer(app)` 与内存 `Duplex` 套接字对（`remoteAddress = '127.0.0.1'`）实现 `createHostedHarnessLocalDispatch(app, { token, host })`，返回 `HostedHarnessLocalDispatch` 函数，支持 `AbortSignal` 取消并完整回收流资源。
- **`packages/cli/src/serve/hosted-harness-health.ts`：** 新增轻量模块，实现 `resolveHostedHarnessHealthFile()` 与 `HostedHarnessHealthReporter`（`.tmp.<pid>` + `rename` 原子写入、`beginDrain()` 即时刷新、干净停机时尽力 `unlink`）。
- **`packages/cli/src/serve/hosted-harness-work-poll.ts`：** 用 `dispatch: HostedHarnessLocalDispatch` 替代 `selfUrl: () => string` 与 `localWithoutHeaderTimeout`。追踪全部在途 work-poll 请求执行（`inFlightCount()`），使优雅排空在中止轮询前等待回包完成。接入可选 `health` 报告器，在启动（`starting`）、轮询成功（`ok`）、被拒（`refused`）、失败（`failed`）、卡顿（`stalled`）及每 5 秒心跳时刷新 `updatedAt` 与实例 `state`，停止轮询完成后清理健康文件。
- **`packages/cli/src/serve/hosted-harness-instance.ts` 与 `hosted-harness-session.ts`：** 在 `HostedHarnessInstance` 上新增 `beginDrain(operationId = randomUUID())`；从 `registerHostedHarnessSessionRoutes` 返回 `beginDrain`、`instanceState` 与 `isDrained`。
- **`packages/cli/src/serve/hosted-package-preparation.ts`：** 在返回值中补充 `activeCount: () => controllers.size`。
- **`packages/cli/src/serve/server.ts`：** 当 `hostedHarness` 配置了 `workUrl` 与 `instanceId` 时，将 `createHostedHarnessLocalDispatch(app, ...)` 与 `HostedHarnessHealthReporter` 注入 `startHostedHarnessWorkPoll`，并在 `serveAppLifecycle` 上注册单一顺序化的应用排空回调（`beginDrain()` -> 等待 `isDrained()`、在途包准备与在途 work-poll 回包归零或达到 `hostedHarnessDrainTimeoutMs()` -> `preparation.close()` -> `stopHostedWorkPoll()` -> `stopHostedMountHandbacks()`）。
- **`packages/cli/src/serve/serve-app-lifecycle.ts` 与 `run-qwen-serve.ts`：** 在 `ServeAppLifecycleController` 新增 `bindListenerless(...)`。当 `isHostedHarnessPullMode(optsIn)` 为真时，跳过 `bindHostname` 校验与 DNS 解析、跳过 `server.listen(...)`、跳过守护进程发现文件与端口快速开始输出，调用 `serveAppLifecycle.bindListenerless(...)`，立即启动 runtime 并注册信号处理器，打印无监听启动日志，并返回 `url: ''` 及未绑定 `http.Server`（`server.listening === false`）的 `RunHandle`。
- **`packages/cli/src/serve/managed-local-serve.ts` 与 `managed-local-serve.test.ts`：** 从 Harness 子进程参数中移除 `--hostname` 与 `--port`，移除 `fetch(harnessUrl + '/capabilities')` 等待，改为在等待 Java `/actuator/health/readiness` 后校验 Harness 的 `hosted-harness-health.json`（`pid`、`instanceId`、`state === 'ACCEPTING'`、`pollStatus === 'ok'`）。

### Kubernetes Chart、Systemd、脚本与文档

- **`deploy/kubernetes/chart/templates/deployment-harness.yaml`：** 将 `args` 改为 `[serve, --profile, hosted-harness, --no-web]`，并将 `startupProbe`、`livenessProbe` 与 `readinessProbe` 切换为读取 `${process.env.QWEN_RUNTIME_DIR}/hosted-harness-health.json` 的 `node -e` 命令。
- **`deploy/kubernetes/chart.test.mjs`、`deploy/kubernetes/README.md`、`deploy/kubernetes/README.zh-CN.md`：** 更新模板测试与中英文部署指南，断言 Harness 容器无 `--hostname` / `--port` 并校验基于文件的探针。
- **`packages/managed-agent-server/distribution/systemd/qwen-hosted-harness.service` 与 `docs/users/managed-agent-reference-deployment{,.zh-CN}.md`：** 将 `ExecStart` 改为 `/usr/local/bin/qwen serve --profile hosted-harness --no-web` 并同步文档。
- **`packages/managed-agent-server/README.md`：** 更新围栏代码块中的 `hosted-harness` 启动命令并清理过时的回环端口说明。
- **`scripts/managed-agent-dev.js` 与 `scripts/tests/managed-agent-dev.test.js`：** 移除 Harness 启动参数中的 `--hostname` / `--port` 与回环 `/capabilities` 探测，改为等待 Harness 健康文件与 Java 就绪。
- **`scripts/run-managed-agent-server-e2e.ts` 与 `scripts/tests/managed-agent-server-e2e.test.js`：** 移除 Harness 端口分配、`--hostname` / `--port` 与 `/health` 探测；通过 Harness 健康文件 `updatedAt` 停滞与恢复结合进程树状态验证 `SIGSTOP` / `SIGCONT` 冻结栅栏。
- **`scripts/tests/package-managed-agent-reference.test.mjs`：** 更新 `qwen-hosted-harness.service` 的 `ExecStart` 断言。

### 验证夹具

- **`integration-tests/helpers/hosted-harness-process.ts` 与 `hosted-workflow-fault-driver.ts`：** 当 `options.env?.['QWEN_MANAGED_HARNESS_WORK_URL']` 存在时省略 `--hostname` 与 `--port`，等待 `${root}/runtime/hosted-harness-health.json` 并读取 `this.bootId`，保持 `this.baseUrl = ''`。
- **`packages/managed-agent-server/verification/.../HostedGateTestSupport.java`：** 新增 `awaitHarnessHealth(Process, Path, Path)` 与 `readHarnessHealth(Path)` 辅助方法。
- **全部 Pull 模式 Java `Hosted*IT` / `EventTransportMultiNodeGate` 类：** 省略 `--hostname` 与 `--port`，移除 Harness 端口预留与 `/capabilities` HTTP 探测，并将 `HostedPublicWorkspaceIT` 中的排空、延迟投递栅栏、停靠扩展包准备与健康检查辅助方法迁离回环端口。

## 5. 故障、安全与并发语义

- **零暴露网络面：** Pull 模式 Harness 不绑定任何 TCP 或 Unix 监听套接字；误传 `--port`、`--hostname`、`--tls-cert` 或 `--tls-key` 会在启动校验阶段立即失败关闭。
- **负载下无中断滚动升级：** 收到 `SIGTERM` 后，Harness 立即停止认领新 Session 与包准备（`freeSlots=0`、`preparationSlots=0`），经 `state: 'QUIESCING'` 标记自身为 `NotReady`，主动放弃未拿锁的认领，通过 `startOwnershipDrain()` 持续释放空闲 Session，同时保持 work poll 打开服务活跃 Session，直到进入 `DRAINED` 或达到 `QWEN_HOSTED_HARNESS_DRAIN_TIMEOUT_MS`（45 秒），在 Kubernetes 60 秒 `SIGKILL` 之前干净退出。
- **强杀与崩溃栅栏：** 排空期间收到第二个信号或 `SIGKILL` 会立即终止，不等待排空；Java 依靠 writer 租约过期与 holder 请求超时安全切换至其他 Harness。
- **轮询中断与事件循环卡死：** 控制面短暂不可达时，`livenessProbe` 保持健康（避免崩溃循环），`readinessProbe` 转为 `NotReady`（`pollStatus !== 'ok'`），且 45 秒卡顿看门狗停止已持有 Session 的租约续期；若 Node 事件循环自身卡死或被 `SIGSTOP` 冻结，`updatedAt` 停止推进，30 秒后 `livenessProbe` 失败触发重启。
- **健康文件原子性：** 每次写入先落盘到同目录临时文件再原子 `rename`，确保并发的 Kubernetes `exec` 探针不会读到半写 JSON。

## 6. 验证计划与验收标准

### 验证计划

- **CLI 单元测试：** `hosted-harness-local-dispatch.test.ts`、`hosted-harness-health.test.ts`、`hosted-harness-work-poll.test.ts`、`hosted-harness-profile.test.ts`、`hosted-harness-instance.test.ts`、`managed-local-serve.test.ts`、`commands/serve.test.ts`，以及覆盖无监听 `runQwenServe` + `SIGTERM` 优雅排空的生命周期测试（验证 `server.listening === false`、零绑定端口、进程内 work-poll 分发、健康文件 `starting` -> `ok` -> `QUIESCING` -> 清理状态流转及干净退出）。
- **TypeScript 构建、类型检查、打包、Lint 与格式检查：** `npm run build`、`npm run typecheck --workspaces --if-present`、`npm run typecheck:integration`、`npm run bundle`、ESLint 与 Prettier。
- **Chart 与脚本测试：** `node --test deploy/kubernetes/*.test.mjs`、`helm lint`、`scripts/tests/managed-agent-dev.test.js`、`scripts/tests/managed-agent-server-e2e.test.js`、`scripts/tests/package-managed-agent-reference.test.mjs`、`scripts/tests/hosted-process-ci.test.js`。
- **Java 编译、Checkstyle、SpotBugs 与集成验证：** `mvn -f packages/managed-agent-server/pom.xml -pl verification -am test-compile checkstyle:check`、SpotBugs，以及 CI 全量 `hosted-harness-mysql` 与 `no-ak` 集成门禁。

### 验收标准

- 携带 `QWEN_MANAGED_HARNESS_WORK_URL` 启动 `qwen serve --profile hosted-harness --no-web` 绑定零个 TCP 端口，完全在进程内完成 `/capabilities`、`/session/:id/load`、holder-channel 请求与对象链接包准备，维护 `hosted-harness-health.json`，并在收到 `SIGTERM` 时优雅排空已持有 Session。
- 同时携带 `QWEN_MANAGED_HARNESS_WORK_URL` 与 `--port`、`-p`、`--hostname`、`--tls-cert` 或 `--tls-key` 时，CLI 校验立即失败关闭。
- `deploy/kubernetes/chart/templates/deployment-harness.yaml`、`distribution/systemd/qwen-hosted-harness.service`、`managed-local-serve.ts`、`scripts/managed-agent-dev.js`、`scripts/run-managed-agent-server-e2e.ts` 以及全部 Pull 模式 `Hosted*IT` / `EventTransportMultiNodeGate` / TS 驱动夹具均以无 `--hostname` / `--port` 方式启动 Harness，且不再发起回环 Harness HTTP 探测。
- 冻结故障切换用例在冻结前确认 Turn 归原 Harness 所有。替换实例完成 Turn 后，恢复原来的两个进程，原 Harness 必须收到 writer grant 拒绝，且持久化状态保持不变。存储集成测试另行验证旧调度器的重试以及对终态 Turn 的重试均无法修改状态。
- 全部单元测试、Chart 测试、脚本测试、类型检查、Lint、Checkstyle、SpotBugs 与 CI 集成门禁通过。
