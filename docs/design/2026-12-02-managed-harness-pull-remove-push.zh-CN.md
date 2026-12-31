# Managed Harness Pull：移除 Push 并统一为 Pull（P6）

[English](2026-12-02-managed-harness-pull-remove-push.md) | [简体中文](2026-12-02-managed-harness-pull-remove-push.zh-CN.md)

状态：设计提案，2026-12-02。本文是 #18514 拉取调度提案的 P6 阶段，承接 [Managed Harness Pull：零 Push 上线（P5）](2026-11-30-managed-harness-pull-zero-push-launch.zh-CN.md)——P5 已在控制面和参考 Kubernetes chart 上跑通纯 Pull 运行。P6 删除全部 Push 调度路径、静态 Harness 池、单实例直连 HTTP 模式、过渡期开关，并在最后一个切片移除 Pull 模式 Harness 的私有 TCP 监听器。切片 P6.1 至 P6.3 在本分支一并落地（覆盖控制面、发行包、本地启动脚本与测试套件）；切片 P6.4（无监听 Harness 拉取执行）作为后续切片落地。

## 1. 问题与现状

P5 完成后（`main` 提交 `e421c3e80a3`），参考 Kubernetes 部署已经以零 Push 成员运行，所有 Session 调用都通过 Harness 主动轮询与 holder channel 完成。但代码库中仍并存三条 Harness 控制面路径及对应的过渡守卫：

1. **静态 Push 池（`qwen.managed-agent.harness.pool.enabled=true` 且 `instances` 非空）。** `HarnessConfiguration` 为最多 256 个静态 URL 构建 `HarnessDiscovery` 快照与 mTLS `SSLContext`（`HarnessTls`）。`HarnessPoolConnector` 每 5 秒轮询所有成员、执行 `reapDepartedPlacements`（`findExpiredSuspensions`）、在 `CLAIM_FALLBACK_MILLIS`（30 秒）后从 Pull 回退到 Push、记录首次放置 demand 前检查 `placesNew` 活性、直接执行 Push 分配与接管（`assign`、`takeover`、`assignForLifecycle`、`takeoverForLifecycle`、`quiesce`），并提供轮询成员的 `memberSideQuery`、`packagePreparationMember` 与 `drainInstance`。
2. **过渡期开关。** 纯 Pull 模式需要同时配置四个开关（`qwen.managed-agent.harness.pool.enabled=true` 配空 `instances`、`qwen.managed-agent.harness-pull.enabled=true`、`qwen.managed-agent.harness-pull.first-placement.enabled=true`、`qwen.managed-agent.event-ingest.enabled=true`）。`HarnessWorkPoll` 仍保留 P1.1 非 holder-channel 轮询者（`findClaimCandidates`）与 `pullEnabled=false` 时的仅收尾应答分支。
3. **单实例直连 HTTP 模式（`qwen.managed-agent.harness.pool.enabled=false`）。** `HarnessConfiguration` 仍会把 `QwenHostedHarnessConnector` 直接连向 `qwen.managed-agent.harness.base-url`（默认 `http://127.0.0.1:4170`），并保留 `adoptGeneration` 与 Java 直连 Harness 的 HTTP/SSE 调用。本地开发脚本（`scripts/managed-agent-dev.js`）、单机发行模式（`managed-local-serve.ts`、`ManagedLocalConfiguration`）、systemd（`distribution/systemd/`、`qwen-managed-agent-bootstrap.mjs`、`qwen-managed-agent-upgrade.mjs`、`ManagedAgentPreflight`）、E2E（`scripts/run-managed-agent-server-e2e.ts`）以及约 30 个 `Hosted*IT` / `Hosted*Gate` 夹具仍通过 `harness.base-url` 启动。
4. **私有 Harness 回环监听器。** 即便在纯 Pull 模式下，`qwen serve --profile hosted-harness` 仍会绑定一个回环 TCP 端口（`127.0.0.1:4170` / `4172`），因为 `hosted-harness-work-poll.ts` 会向 `selfUrl()` 发本地 `fetch`，且 Kubernetes chart 探测 `http://127.0.0.1:<port>/health`。

同时维护这三条路径会导致路由、配置、预检、安全校验与测试夹具大量重复，并迫使每个新控制面能力都要考虑 Push / Pull / 单实例组合。

## 2. 目标与非目标

### 目标

- **统一为单一 Harness 架构：** 只要 `qwen.managed-agent.harness.enabled=true`，控制面即以纯 Pull 运行，始终启用 holder channel、首次放置认领与事件上报（event ingest）。
- **删除 Push 池基础设施：** 移除 `HarnessDiscovery`、`HarnessTls`、`HarnessPool` / `HarnessInstance` 配置、成员刷新轮询、基于成员的失联清理器（`reapDepartedPlacements` 与 `findExpiredSuspensions`）、30 秒兜底（`CLAIM_FALLBACK_MILLIS`）、`placesNew`、Push `assign` / `takeover` / `assignForLifecycle` / `takeoverForLifecycle` / `quiesce`、`memberSideQuery`、`drainInstance` 以及非 holder-channel 的 work-poll 认领分支（`findClaimCandidates`）。
- **删除单实例直连 HTTP 模式与过渡开关：** 移除 `qwen.managed-agent.harness.base-url`、`qwen.managed-agent.harness.pool.*`、`qwen.managed-agent.harness-pull.enabled`、`qwen.managed-agent.harness-pull.first-placement.enabled` 与 `qwen.managed-agent.event-ingest.enabled`。将容量等待超时收口到 `qwen.managed-agent.harness.claim-deadline`（环境变量 `QWEN_MANAGED_AGENT_HARNESS_CLAIM_DEADLINE`，默认 `120s`）。
- **迁移全部调用方到 Pull：** 更新 `managed-local-serve.ts` / `ManagedLocalConfiguration` / `application-managed-local.yml`、`scripts/managed-agent-dev.js`、`distribution/systemd/` 及 bootstrap/upgrade/preflight、`deploy/kubernetes/chart/`、`scripts/run-managed-agent-server-e2e.ts`、配置参考文档，以及 `Hosted*IT` / `Hosted*Gate` 测试套件。
- **保持表结构兼容：** `V1__managed_schema.sql` 保持不变，确保既有纯 Pull 数据库结构直接兼容，无需重建库。
- **明确后续无监听切片边界（P6.4）：** 为 Pull 模式 `qwen serve --profile hosted-harness` 移除回环 TCP 监听、切换 chart 探针与排空路径定清接口边界。

### 非目标

- **改动对象链接包准备语义。** 基于对象存储的链接包准备（#18930 引入的 `LinkedPackagePreparation` 与 `managed-package-preparation-link/1`）在统一 Pull 下作为唯一的包准备路径予以保留，并以 `qwen.managed-agent.harness.claim-deadline` 作为未认领截止时长；同时移除 Push 成员兜底（`packagePreparationMember`）。未配置对象存储或缺少 `managed-package-preparation-link/1` 能力时，`supportsPackagePreparation()` 返回 `false`，`preparePackage`、`inspectPackage`、`previewPackage` 以 `503 package_preparation_unavailable` 失败关闭。
- **独立调度的 Harness Pod 与按实例轮询身份（mTLS）。** 仍作为独立里程碑；所有轮询者继续位于共享 Harness token 信任边界内。
- **删除 `sdk-java` 中的 `HostedHarnessClient` 或 `QwenHostedHarnessConnector` 叶子翻译层。** `HarnessPoolConnector` 仍为每个持有者在 `HarnessRequestChannel` 之上构造一个 `HostedHarnessClient`，并用 `QwenHostedHarnessConnector` 包装以复用完整的协议序列化与恢复逻辑。
- **从 `HarnessCoordinator` 单元测试钩子中删除 `SourceStream` / `consumeStream`。** `HarnessPoolConnector` 绝不开流（`stream()` 与 `observeStream()` 抛出 `UnsupportedOperationException`），`HarnessCoordinator` 在 `harness.supportsEventIngest()` 为真时始终请求事件上报并始终向 pull holder 交接（`pullHolderBoot`），不再读取任何 `event-ingest.enabled` 开关。保留 `HarnessConnector` 上可 mock 的 `SourceStream` 钩子可避免无关地重写 50+ 个现有 `HarnessCoordinatorTest` 状态机单测；待这些单测迁至 ingest 夹具后再清理 `SourceStream`。
- **在本分支实现 P6.4。** 移除 Harness 回环 TCP 监听（`hosted-harness-work-poll.ts` 进程内 Express 分发、无监听 `--profile hosted-harness`、`SIGTERM` 优雅释放以及 chart 探针改动）作为 P6.4 切片单独落地。

## 3. 设计决策

| 决策项                                     | 选择                                                                                                                                                                                                  | 理由                                                                                                                                                           |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 单一运行模式                               | `qwen.managed-agent.harness.enabled=true` 始终创建纯 Pull 的 `HarnessPoolConnector` 并包裹 `SdkHarnessBoundary`                                                                                       | 消除启动、路由、预检与部署中的 Push/Pull 及单实例/池分支                                                                                                       |
| 移除的配置键                               | 删除 `harness.base-url`、`harness.pool.*`、`harness-pull.enabled`、`harness-pull.first-placement.enabled`、`event-ingest.enabled`                                                                     | 不再存在 Push 或非 ingest 路径，保留死开关只会引发误配置                                                                                                       |
| 容量截止配置键                             | 将 `claim-deadline` 收口到 `qwen.managed-agent.harness.claim-deadline`（`QWEN_MANAGED_AGENT_HARNESS_CLAIM_DEADLINE`，默认 `120s`）                                                                    | Pull 容量超时仍是集群扩缩容与快速超时测试的必需参数；归入 `harness.*` 可消除只剩单键的 `harness-pull` 分组                                                     |
| Work 路由与指标条件                        | `HarnessWorkController` 与 `HarnessWorkPoll` 按 `qwen.managed-agent.session-store.enabled=true` 注册；`HarnessClaimDemandGauges` 按 `qwen.managed-agent.harness.enabled=true` 注册                    | 与 `ManagedSessionStoreController` 对齐（`harness.enabled=false` 时路由表门禁仍可挂载，且未配 Harness token 时所有 poll 会被 403 拒绝）；指标跟随 Harness 启用 |
| 轮询者准入                                 | `HarnessWorkPoll` 要求每次 poll 都携带 `work-pull/1`、`harness-pool-owner/1`、`harness-instance-lifecycle/1`、`holder-channel/1`、`event-ingest/1`、`first-placement/1` 与合法 capabilities JSON 对象 | 不再存在 P1.1 非 holder-channel 或非首次放置轮询者；所有认领均为 pull-held（`is_harness_pull_held=1`）且支持生命周期操作                                       |
| 叶子连接器（`QwenHostedHarnessConnector`） | 删除 `baseUrl` 校验、`createClient()` 直连创建、`sslContext` 与 `adoptGeneration`；保留 `configureHolder(instanceId, client, skills)` 与 `clientFilesProfile(session)`                                | 复用成熟请求拼装与恢复映射，同时彻底清除直连 HTTP 死代码                                                                                                       |
| 通道清理                                   | 用轻量 5 秒定时清理替代 5 秒成员发现刷新，仅回收过期 `holderPollers` 与无未释放所有权的空闲 `channels`                                                                                                | 在无 `HarnessDiscovery`、`members` 与 `reapDepartedPlacements` 的前提下约束内存占用                                                                            |
| `attachedSessions()`                       | 遍历活跃 `channels`（按当前 placement 与 epoch 过滤）而非已删的 `members`                                                                                                                             | 在 Pull 下保持 `OwnerSubscriptions` 与挂载诊断可用                                                                                                             |
| 表结构（`V1__managed_schema.sql`）         | 保持表结构不变（保留 `is_harness_pull_held`、`harness_placement_state` 及 demand/reservation 列）                                                                                                     | `JournalWriterLifecycle` 干净释放仍使用 `QUIESCING`；保持列不变可保留对早期纯 Pull 版本的回滚兼容                                                              |
| 凭据文件（`harness.env`）                  | 在 `STRICT_HARNESS_KEYS` 中允许 `QWEN_HOSTED_HARNESS_INSTANCE_ID` 与 `QWEN_MANAGED_HARNESS_WORK_URL`（对 `WORK_URL` 复用 URL 方括号校验）                                                             | systemd 单元与 Java `harness.credentials-file` 解析器共用 `harness.env`                                                                                        |
| 本地与 systemd 就绪                        | 在 `application-managed-local.yml` 的 readiness 组中加入 `harnessContract`；`ManagedAgentPreflight` 校验 token、digest、Session Store 启用及 binding key，不再直连探测 Harness URL                    | 本地与 systemd 启动均等待真实 Harness 合约协商，无需 Java 向 Harness 发起任何探活                                                                              |

## 4. 控制面改动（P6.1 与 P6.3）

### 配置与启动

- `ManagedAgentSettings.Harness` 与 `ManagedAgentProperties.Harness`：
  - 移除 `pool`（`HarnessPool`、`HarnessInstance`）与 `baseUrl`。
  - 新增 `claimDeadline`（`Duration`，默认 `120s`，绑定 `qwen.managed-agent.harness.claim-deadline` / `QWEN_MANAGED_AGENT_HARNESS_CLAIM_DEADLINE`）。
  - 在 `ManagedAgentProperties` 的 `STRICT_HARNESS_KEYS` 中加入 `QWEN_HOSTED_HARNESS_INSTANCE_ID` 与 `QWEN_MANAGED_HARNESS_WORK_URL`。
- `application.yml` 与 `configuration-descriptions.json`：
  - 移除 `event-ingest`、`harness-pull`、`harness.base-url` 与 `harness.pool.*`。
  - 新增 `qwen.managed-agent.harness.claim-deadline`。
  - 重新生成 `docs/users/managed-agent-configuration-reference.md` 与 `.zh-CN.md`。
- `HarnessConfiguration`：
  - 移除 `HarnessDiscovery`、`workPull`、`firstPlacement`、`eventIngest` 参数与单实例 `QwenHostedHarnessConnector` 分支。
  - 当 `qwen.managed-agent.harness.enabled=true` 时，经 `BrokerSecurity.checkHarnessTransport` 校验后创建接入 `HarnessRequestStore` 的 `HarnessPoolConnector`，并返回 `new SdkHarnessBoundary(pooled)`。
  - `ClaimDemandGauges` 改为 `@ConditionalOnProperty(prefix = "qwen.managed-agent.harness", name = "enabled", havingValue = "true")`。
- `BrokerSecurity`：
  - `checkHarnessTransport` 仅校验启用 Harness 时已启用 Session Store 且 `session-store.binding-key` 非空；移除 `harness.base-url` 明文校验与 `pool.instances` 校验。
- `ManagedLocalConfiguration`：
  - 移除 `requireLoopbackUrl(properties.getHarness().getBaseUrl())`；保留 `server.address`、`internal-server.address` 与 `session-store.base-url` 的回环校验。

### Placement 存储与 Work Poll

- `HarnessPlacementStore` 与 `JdbcHarnessPlacementStore`：
  - 删除 `findExpiredSuspensions`、`assign`、`assignForLifecycle`、`takeover`、`takeoverForLifecycle`、`quiesce` 与旧版 `findClaimCandidates`。
  - 简化 `claim(tenant, session, expected, instance, boot)`（始终带预留且写 `is_harness_pull_held = 1`）。
  - 简化 `findClaimCandidates(int limit)`（取代 `findFirstPlacementCandidates(limit, lifecycle)`）：始终包含未放置的活跃 Session、已释放或租约过期的活跃 Session，以及操作认领有效的 `CLOSING` / `ARCHIVING` / `DELETING` Session。
- `HarnessWorkPoll`：
  - Bean 条件改为 `qwen.managed-agent.session-store.enabled=true`。
  - 移除 `pullEnabled`、`ingestEnabled` 构造参数与 `harness_work_pull_disabled` 分支。
  - `REQUIRED_FEATURES` 强制包含 `work-pull/1`、`harness-pool-owner/1`、`harness-instance-lifecycle/1`、`holder-channel/1`、`event-ingest/1` 与 `first-placement/1`，并强制要求不超过 `MAX_CAPABILITIES_BYTES` 的合法 capabilities JSON 对象；不满足者一律 `403 harness_work_poller_refused`。
  - 调用 `harness.recordHolderPoller(instanceId, bootId, capabilities)`（去掉 `placesNew` 参数）。
  - 始终查询 `placements.findClaimCandidates(MAX_SLOTS)` 并通过 `placements.claim(...)` / `placements.claimForLifecycle(...)` 认领。

### 连接器与协调器

- 删除 `HarnessDiscovery.java`、`HarnessTls.java` 与 `HarnessNegotiation.java`。
- `HarnessConnector`：
  - 移除 `drainInstance`、`pullOnly()` 及 `recordHolderPoller` 的 `placesNew` 参数。
  - 保留 `awaitsContract()`、`unclaimedDemandAgeMillis()`、`acceptsWorkPullClaims()`、`acceptsWorkPullReoffers()`、`claimLoad()`、`onClaimDemand()`、`requestAnswered()`、`pullHolderBoot()`、`pushEvents()`。
- `HarnessPoolConnector`：
  - 移除 `discovery`、`clients`、`tls`、`members`、`accepting`、`next`、`REAPER_BATCH_SIZE`、`REAPER_DEFER_CODES`、`CLAIM_FALLBACK_MILLIS`、`workPullEnabled`、`holderChannelClaims`、`firstPlacement`、`pullOnly`、`connect()`、`validateEndpoint()`、成员 `refresh()` 循环、`reapDepartedPlacements()`、`placesNew()`、`memberSideQuery()`、`packagePreparationMember()`、`drainInstance()`。
  - `select()` 检查存活 pull holder -> 返回其通道；否则若 `mayAcquire`，记录 demand、通知 `demandListener`、在虚拟线程或标记了 `HarnessClaimWait.awaiting(...)` 的同步 HTTP 调用方上等待认领并在未认领时抛出 `HarnessClaimWait`；若 `!mayAcquire` 则返回 `null`。
  - `closeSession(OperationRecord)` 仅联系存活 holder（`select(..., false)`），无存活 holder 时返回 `null`。
  - `rename` 仅联系存活 holder，无存活 holder 或其首次附着尚未完成时跳过。
  - `prepareSideQuery` 始终走 `holderSideQuery`；`supportsSideQueries` 仅检查 `feature(SIDE_QUERY)`。
  - `supportsClientFiles(SessionRecord)` 检查 `feature(CLIENT_FILES) && sessionProfiles.clientFilesProfile(session)`；`clientFilesOperation` 仅在 `"register"` 时允许认领获取。
  - `supportsPackagePreparation()` 检查 `linkedPreparation != null && feature(PACKAGE_PREPARATION_LINK)`；`preparePackage`、`inspectPackage`、`previewPackage` 委托给 `LinkedPackagePreparation`（在存在 `ToolPublicationObjectStore` 时由 `HarnessConfiguration` 注入并受 `qwen.managed-agent.harness.claim-deadline` 约束），否则以 `503 package_preparation_unavailable` 失败关闭。
  - `attachedSessions()` 遍历 `channels`，返回与当前 placement 及 epoch 匹配的挂载记录。
  - `stream()` 与 `observeStream()` 抛出 `UnsupportedOperationException("Hosted Harness event streaming is unavailable in pull mode")`。
  - 后台清理定时器回收过期 `holderPollers` 与无未释放所有权的空闲 `channels`。
- 同步 HTTP 调用方（`ManagedAutomationService`、`ManagedMcpManagementService`、`ManagedChannelService`、`ManagedPrWatchService`、`ManagedExtensionManagementService`、`SessionRecoveryService.recheckCleanup`）：
  - 用 `HarnessClaimWait.awaiting(...)` 包裹需要认领的 Harness 调用，并将未认领的 `HarnessClaimWait` 映射为各自的临时不可用语义。
- `QwenHostedHarnessConnector`：
  - 移除 `baseUrl` 校验、`sslContext`、`createClient()` 直连构建与 `adoptGeneration()`。
  - 将 `configurePool(Endpoint, HostedHarnessClient, SSLContext, ManagedSessionSkills)` 替换为 `configureHolder(String instanceId, HostedHarnessClient negotiated, ManagedSessionSkills skills)`。
- `HarnessCoordinator`：
  - 移除 `@Value("${qwen.managed-agent.event-ingest.enabled:false}") private boolean eventIngestEnabled`。
  - `claimDeadline` 改由 `properties.getHarness().getClaimDeadline()` 读取。
  - 新提交在 `harness.supportsEventIngest()` 为真时始终携带 `ingestTurn`。
  - 在交接点若 `harness.supportsEventIngest()` 为真而 `pullHolderBoot(...)` 为 `null`（驱动中途 holder 租约过期），抛出 `409 harness_placement_released` 走认领等待重试，而不再回落到 `stream()`。

## 5. 发行包、本地启动器、Chart 与测试迁移（P6.2）

- **Kubernetes chart（`deploy/kubernetes/`）：**
  - 从 `deployment.yaml` 删除 `SPRING_APPLICATION_JSON`（`harness.pool.enabled`）、`QWEN_MANAGED_AGENT_HARNESS_PULL_ENABLED`、`QWEN_MANAGED_AGENT_HARNESS_PULL_FIRST_PLACEMENT_ENABLED` 与 `QWEN_MANAGED_AGENT_EVENT_INGEST_ENABLED`。
  - 更新 `chart.test.mjs`、`deploy/kubernetes/README.md` 与 `README.zh-CN.md`。
- **`managed-local`（`packages/cli/src/serve/managed-local-serve.ts`、`application-managed-local.yml`）：**
  - `managedLocalJavaEnvironment` 删除 `QWEN_MANAGED_AGENT_HARNESS_BASE_URL`。
  - 为 Harness 子进程传入 `QWEN_HOSTED_HARNESS_INSTANCE_ID: 'managed-local'` 与 `QWEN_MANAGED_HARNESS_WORK_URL: javaUrl`。
  - 在 `application-managed-local.yml` 的 readiness 组中加入 `harnessContract`（`readinessState,db,harnessContract`）。
- **本地开发启动器（`scripts/managed-agent-dev.js`）：**
  - `renderSpringEnv` / `renderSpringPs1Env` 删除 `QWEN_MANAGED_AGENT_HARNESS_BASE_URL`。
  - 每次启动生成随机 `sessionStoreBindingKey` 并导出 `QWEN_MANAGED_AGENT_SESSION_STORE_BINDING_KEY`。
  - 为 Harness 子进程传入 `QWEN_HOSTED_HARNESS_INSTANCE_ID: 'dev-harness'` 与 `QWEN_MANAGED_HARNESS_WORK_URL: javaUrl`。
- **Systemd 发行包与预检（`distribution/systemd/`、`distribution/bin/`、`preflight/`）：**
  - `server.env.example` 与 `qwen-managed-agent-bootstrap.mjs`：删除 `QWEN_MANAGED_AGENT_HARNESS_BASE_URL`，增加 `QWEN_MANAGED_AGENT_SESSION_STORE_BINDING_KEY`（由 bootstrap 自动生成）。
  - `harness.env.example` 与 `qwen-managed-agent-bootstrap.mjs`：增加 `QWEN_HOSTED_HARNESS_INSTANCE_ID=harness` 与 `QWEN_MANAGED_HARNESS_WORK_URL=http://127.0.0.1:8080`。
  - `ManagedAgentPreflight`：`harnessCheck` 校验凭据文件、token、capability digest、Session Store 启用及 binding key，不再对任何 Harness URL 发起 HTTP 探活；移除 `harnessOrigin` / `harnessUrlVerdict` / `compatibilityCheck` / `HarnessNegotiation` 直连探测。
  - `ResolvedConfiguration` 与 `qwen-managed-agent-upgrade.mjs`：移除 `harnessBaseUrl` / `harnessOrigin` 校验与直连探测；启动/重启 Harness 单元后依赖 `qwen-managed-agent-server --check` 与控制面健康检查（`harnessContract`）。
- **E2E 与验证套件：**
  - 删除纯 Push 集成测试：`HostedHarnessPoolMySqlIT`（静态 Push 池）与 `HostedEventStreamLivenessIT`（Java 到 Harness 的私有 SSE 保活看门狗）。同步更新 `scripts/tests/hosted-process-ci.test.js` 的测试类清单与 fork 预算。
  - 清理 `HostedPublicWorkspaceIT`、`HarnessPoolConnectorTest`、`HarnessWorkPollTest`、`HarnessPlacementStoreTest`、`HarnessConfigurationTest`、`BrokerSecurityTest` 与 `QwenHostedHarnessConnectorTest` 中的 Push / 混合池用例。
  - 将 `HostedProcessCrashIT` + `HostedProcessCrashFixtureMain` 迁移为纯 Pull + event-ingest（删除 `STREAM` 投递对照臂）。
  - 将其余全部 `Hosted*IT` / `Hosted*Gate` 夹具及 `scripts/run-managed-agent-server-e2e.ts` 迁移到 Pull：去掉 `harness.base-url`，提供 `session-store.binding-key`，为每个 Harness 进程传入 `QWEN_HOSTED_HARNESS_INSTANCE_ID` 与 `QWEN_MANAGED_HARNESS_WORK_URL`，在调用依赖合约的接口前等待 `!harness.awaitsContract()`，并将 `HostedAutomationFaultGatesIT` 与 `HostedShellLifecycleRecoveryIT` 的故障拦截迁至 work poll/reply 代理。
  - 更新 `HostedGateTestSupport.attachmentsOf` / `attachment`，使其读取 `HarnessPoolConnector` 内各通道叶子连接器的挂载表。

## 6. 后续切片：无监听 Harness 拉取模式（P6.4）

已在 [Managed Harness Pull：无监听拉取执行与 SIGTERM 优雅排空（P6.4）](2026-12-03-managed-harness-pull-listenerless.zh-CN.md) 中完成设计与实现（基于 [#19031](https://github.com/QwenLM/qwen-code/pull/19031)）：

1. 将 `packages/cli/src/serve/hosted-harness-work-poll.ts` 中指向 `selfUrl()` 的本地 `fetch` 替换为进程内 Express 分发适配层，使 Pull 模式 Harness 无需绑定 TCP 端口即可执行 `/capabilities`、`/session/:id/load`、通道请求与对象链接包准备。
2. 当配置 `QWEN_MANAGED_HARNESS_WORK_URL` 时，`--profile hosted-harness` 严格以无监听模式运行（传入 `--port` / `--hostname` / TLS 选项直接失败关闭），并将 `SIGTERM` 直接接到优雅所有权排空流程（`HostedHarnessInstance.beginDrain()` + 有界排空等待后再停 poll 与包准备）。
3. 更新 `deploy/kubernetes/chart/templates/deployment-harness.yaml`、`distribution/systemd/qwen-hosted-harness.service`、本地启动器与全部 Pull 模式集成测试夹具，移除 `--hostname` / `--port` 并将 Harness 探针切换至原子健康状态文件（`hosted-harness-health.json`）。

## 7. 故障、安全与并发语义

- **未配置 binding key：** 启用 `harness.enabled=true` 时，若未启用 Session Store 或 `session-store.binding-key` 为空则拒绝启动，保证 writer / claim / client-files HMAC 隔离。
- **启动未就绪窗口：** 在兼容 Harness 完成首次 poll 并协商合约前，`harnessContract` 健康项保持 `DOWN` 且 `awaitsContract()` 为真；协商完成前所有特性查询返回 false。
- **合约同质性：** 第一个合法轮询者确定当前服务实例的合约；后续合约不一致的轮询者不会获得认领，并记录告警日志。
- **旧版或非 holder 轮询者：** 缺少 `holder-channel/1`、`event-ingest/1`、`first-placement/1` 或 capabilities JSON 文档的轮询者一律被 `403 harness_work_poller_refused` 拒绝。
- **包准备：** 统一通过 `LinkedPackagePreparation` 执行（经未定向 work-poll 任务向声明 `managed-package-preparation-link/1` 的轮询者下发对象存储签名链接，受 `qwen.managed-agent.harness.claim-deadline` 约束）；未启用对象存储、缺少该能力或超时未被认领时以 `503 package_preparation_unavailable` 失败关闭。
- **驱动中途 holder 过期：** 若 holder 租约在 `attach` 与 Turn 交接之间过期，`HarnessCoordinator` 以 `409 harness_placement_released`（池等待）结束本次尝试并走认领等待重试，绝不回落到私有流。

## 8. 验证计划与验收标准

### 验证计划

- **Java 单测、H2 测试、Checkstyle 与 SpotBugs：** 运行 `HarnessConfigurationTest`、`HarnessPoolConnectorTest`、`HarnessWorkPollTest`、`HarnessPlacementStoreTest`、`HarnessRequestChannelTest`、`HarnessClaimDemandGaugesTest`、`HarnessCoordinatorEventIngestTest`、`HarnessCoordinatorPullHeldTest`、`HarnessCoordinatorTest`、`QwenHostedHarnessConnectorTest`、`BrokerSecurityTest`、`ManagedAgentPreflightTest`、`ResolvedConfigurationTest`、`ServerEnvironmentTest`、`SurfaceRegistryGateTest`、`SurfaceRegistryGateNegativeTest`、`ManagedAgentApiContractTest` 以及 Checkstyle。
- **MySQL 8.4 集成（本地预算内聚焦验证，CI 跑全量）：** 针对一次性 MySQL 8.4 运行 `HarnessPlacementMySqlIT`、`HarnessRequestStoreMySqlIT`、`HarnessEventIngestMySqlIT`，以及 `HostedPublicWorkspaceIT` 与已迁移的 `Hosted*IT` 聚焦用例。
- **TypeScript / CLI / Chart / 脚本测试：**
  - `npm run build && npm run typecheck`
  - `packages/cli`：`managed-local-serve.test.ts` 与相关 serve 测试
  - `deploy/kubernetes/chart.test.mjs`
  - `scripts/tests/`：`generate-managed-agent-configuration-reference.test.mjs`、`hosted-process-ci.test.js`、`managed-agent-dev.test.js`、`managed-agent-server-e2e.test.js`、`managed-agent-upgrade.test.mjs`、`package-managed-agent-reference.test.mjs`
  - 重新生成并校验 `docs/users/managed-agent-configuration-reference.md` 与 `.zh-CN.md`。

### 验收标准

- 控制面生产代码中不再存在对 `HarnessDiscovery`、`HarnessTls`、`harness.pool.*`、`harness.base-url`、`harness-pull.enabled`、`harness-pull.first-placement.enabled`、`event-ingest.enabled`、`CLAIM_FALLBACK_MILLIS`、`placesNew`、`reapDepartedPlacements`、`findExpiredSuspensions` 以及 Push `assign` / `takeover` / `quiesce` 的任何引用。
- 以 `qwen.managed-agent.harness.enabled=true` 启动 `ManagedAgentServerApplication` 仅需 Harness 凭据、启用 Session Store 及 binding key，默认以纯 Pull 运行并使用 `qwen.managed-agent.harness.claim-deadline`（默认 `120s`）。
- `deploy/kubernetes/chart`、`managed-local`、`scripts/managed-agent-dev.js`、`distribution/systemd/`（含 bootstrap/upgrade/preflight）、`scripts/run-managed-agent-server-e2e.ts` 与所有保留的 `Hosted*IT` / `Hosted*Gate` 均运行在统一 Pull 模式。
- 中英文配置参考文档、路由表门禁、OpenAPI 合约测试与脚本元测试全部同步通过；CI 全量 Hosted/MySQL 档位验证所有迁移后的 IT 类。

## 9. 风险与待决事项

1. **扩展包准备依赖对象存储。** 移除 Push 成员后，`preparePackage` / `inspectPackage` / `previewPackage` 仅通过 `LinkedPackagePreparation` 执行，因此所有部署（包括开启 `extensions.enabled=true` 的 systemd 主机）必须启用 `qwen.managed-agent.object-storage.enabled` 并保证 Harness 可直连对象存储端点，否则包准备将报告不支持并返回 `503 package_preparation_unavailable`。
2. **既有 systemd / 本地开发主机跨 P6 升级。** 仍配置 `QWEN_MANAGED_AGENT_HARNESS_BASE_URL` 但缺少 `QWEN_MANAGED_AGENT_SESSION_STORE_BINDING_KEY` 或 `QWEN_MANAGED_HARNESS_WORK_URL` 的主机需按新版模板更新配置后才能启动；preflight 会明确提示缺失的 binding key。
3. **全量 `Hosted*IT` CI 耗时。** 将约 30 个集成测试类迁到 Pull 后，每次 Spring 启动增加一次首次 poll 合约协商；需在 CI `hosted-harness-mysql` 实测后确认共享 fork 超时预算是否需微调。
4. **P6.4 监听器移除。** 在 P6.4 落地前，Pull 模式 Harness 进程仍绑定本地回环端口用于内部自分发与探活，但 Java 控制面不再向其发起任何直连请求。
