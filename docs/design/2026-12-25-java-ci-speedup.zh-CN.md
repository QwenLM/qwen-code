# Java Managed Agent Gate 与 `sdk-java.yml` CI 加速设计

[English](2026-12-25-java-ci-speedup.md) | [简体中文](2026-12-25-java-ci-speedup.zh-CN.md)

状态：已在分支 `perf/java-ci-speedup` 实现。

## 问题背景

当前一次完整的 `Managed Agent gate` 全量运行（由受影响 PR 的首次维护者批准触发，以及 `.github/workflows/sdk-java.yml` 的夜间定时、`workflow_dispatch` 和发布调用）会启动 11 个并行 Linux 任务，总计消耗约 400 runner-minutes，关键路径耗时 55–56 分钟：

| 当前任务                                                                                                | 实测耗时                   | 主要瓶颈                                                                                                                             |
| ------------------------------------------------------------------------------------------------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `Managed Agent unit and H2 tests / Java 21`                                                             | 49–55m                     | 单个巨型 Surefire 任务串行跑完 494 个单元/H2 测试类，且 `reuseForks=false` 叠加每个冷 JVM fork 的 JaCoCo 字节码插桩                  |
| `Hosted process fault gates`（`workspace`、`runtime-relay`、`workflow-extensions`、`public-workspace`） | 每个 42–56m（合计约 190m） | 任何获批 PR 都无条件运行全部 4 个分片，即使改动仅限于纯 CLI SDK 或隔离的子模块                                                       |
| `Runtime Broker and Managed Agent MySQL` / `Managed Agent persistence MySQL`                            | 35m / 33m                  | 15 个 Maven 模块串行编译 + 未被消费的 JaCoCo 代理插桩                                                                                |
| `Hosted failover E2E`                                                                                   | 36m                        | 即使改动仅限纯 CLI SDK 或纯测试文件也无条件执行；15 模块串行打包                                                                     |
| `EventTransport broker gates` + `EventTransport multi-node gates`                                       | 约 12m + 30m（合计约 42m） | PR 未触及任何 EventTransport、RocketMQ、持久化或共享核心路径时依然启动两套 RocketMQ 5.5.1 门禁                                       |
| `SDK Java (full) / ubuntu-latest / Java 21`                                                             | 26m                        | 137 个 Runtime Broker 测试类以 `forkCount=1` + `reuseForks=false` 串行冷启动并挂 JaCoCo 代理，且 15 模块 Checkstyle/Javadoc 串行执行 |

## 目标

1. 将单点瓶颈 `Managed Agent unit and H2 tests` 的关键路径耗时减半（从 49–55m 降至约 20–26m），同时保证不遗漏任何测试类并维持对历史不可变发布 tag 的向后兼容。
2. 为维护者批准触发的全量运行（`pull_request_review`）引入严格默认闭环（fail-closed）的子模块路径裁剪，跳过已证明不受影响的 RocketMQ EventTransport 通道、无关的 Hosted 进程故障门禁分片以及 Hosted failover E2E；同时保证 `main` 分支 push、`merge_group`、夜间 `schedule`、`workflow_dispatch`、`release-sdk-java.yml` 以及任意共享核心 / POM / 数据库迁移 / 未分类路径变更 100% 运行全量套件。
3. 在 `sdk-java.yml`（同时覆盖 `fast` 和 `full` 档位）中消除冗余的串行 Maven 编译与未使用的 JaCoCo 字节码插桩开销，采用适配共享 ECS 池的有界并行参数（`-T 2`、`-Djacoco.skip=true`，以及对隔离的 Runtime Broker 套件启用 `-DforkCount=2`）。
4. 保持现有全部工作流契约、安全与 runner 路由守卫、SpotBugs/Checkstyle/Javadoc 门禁、`.size-baseline`、`.ci-budget` 与元测试全部通过。

## 非目标

- 不修改 `.github/workflows/ci.yml`、TypeScript 包或 Maven `pom.xml` 文件。
- 不在 `pull_request_review` 跳过 `flyway-migrations` 或 `Verify Managed Agent Server Javadoc`（评审事件检出的是基于最新 `main` 的合并提交，必须捕获合并期迁移版本冲突及中央仓库发布 doclint 回归）。
- 不禁用 SpotBugs（工作流中严格禁止出现 `spotbugs.skip`）。
- 不修改 `packages/managed-agent-server/verification/pom.xml` 中的 `reuseForks=false`（H2 内存库隔离所必需）。

## 方案设计

### 1. 将 `Managed Agent unit and H2 tests` 拆分为 2 个均衡并行分片

- 将 `.github/workflows/sdk-java.yml` 中 `mysql-integration.strategy.matrix.suite` 从 `['unit', 'integration', 'persistence']` 扩展为 `['unit-1', 'unit-2', 'integration', 'persistence']`，复用全部既有 ECS runner 路由、工作区清理、磁盘底线检查、任务级 Maven 缓存播种与主机锁回写逻辑，无需复制新任务定义。
- 新增零依赖 ESM 脚本 `.github/scripts/managed-agent-gate-unit-shards.mjs`：
  - 扫描 `packages/managed-agent-server/verification/src/test/java` 下除 `com/alibaba/qwen/code/runtimebroker/**` 外的全部具体 Surefire 测试类（排除抽象基类如 `ToolPublicationRetentionStoreTest`、接口/枚举/record 及类级 `@Disabled` / `@Tag("fault-gate")` 类型）。
  - 基于冷 JVM fork 固定开销、`@SpringBootTest` 上下文权重、H2/JDBC 夹具、测试方法数量及文件规模，使用确定性加权最长处理时间优先（LPT）装箱算法将测试类均衡分配到 2 个分片，并在分片 1 上叠加 `broker-native-producer-tests` 两个类（`HttpRuntimeTransportTest`、`ExternalWorkspaceBootContractTest`）的基准负载偏移。算法保证各分片非空、互不相交且并集等于 100% 已发现测试类（当前分配约 246 对 246 个类，37 对 37 个 `@SpringBootTest` 类）。
  - 执行 `clean test-compile surefire:test@default-test`，配合 `-Dqwen.ci.deduplicate-broker-tests=true`（每分片保留 `<forkCount>2</forkCount>` 与 `-XX:MaxRAMPercentage=25`，2 台 runner 共 4 个并行 fork）以及 `-Dtest="${unit_selector}"`。显式指定 `surefire:test@default-test` 可避免 Maven Surefire 在传入 `-Dtest` 时覆盖 `broker-native-producer-tests` 第二个执行的 `<includes>` 而导致测试重复运行两遍的陷阱。分片 1 在 `default-test` 之后紧接着执行 `test-compile surefire:test@broker-native-producer-tests`。
  - 新增后置校验步骤 `Check that every Managed Agent unit shard test class ran`，调用 `managed-agent-gate-unit-shards.mjs verify`，若任一应运行测试类未产生 Surefire 报告、出现越界测试类或存在失败/报错用例则立即闭环失败。
  - 在 `managed_validation` 步骤保持对历史不可变发布 tag 的向后兼容：若检出版本早于 `.github/scripts/managed-agent-gate-unit-shards.mjs`，则 `unit-1` 退回全量未分片 `clean test`、`unit-2` 跳过；若早于 `ci-mysql-integration-only`，则两个 `unit-*` 均跳过并在 `integration` 运行 `combined`。

### 2. 默认闭环的子模块路径裁剪（`managed-agent-gate-scope.mjs` → `managed-agent-gate.yml` → `sdk-java.yml`）

- 完整保留 `.github/scripts/managed-agent-gate-scope.mjs` 的 `managedAgentCoverage(paths)` 及默认标准输入 CLI 输出（字节级兼容，保障 `qwen-triage-workflow.test.js` 等既有调用方）。
- 新增 `managedAgentFullScope(paths)` 与 `--full-scope` CLI 模式，输出三个默认闭环参数：`event_transport`（`full` | `skip`）、`hosted_shards`（`["workspace","runtime-relay","workflow-extensions","public-workspace"]` 的 JSON 数组子集）以及 `hosted_failover`（`full` | `skip`）。
- **仅基于白名单收窄（构造即闭环）**：PR 中每一个非 `.md` 变更路径都必须命中已证明互不耦合的隔离白名单才会收窄通道；最终范围为所有变更路径的并集，只要出现**任意**共享核心文件、`pom.xml`、SQL 迁移、`contracts/`、`persistence/`、`control-plane/(event|session|security)/`、`adapters/(event|harness)/`、`server/src/main/.../managedagent/`、`packages/sdk-java/qwencode/src/main/.../daemon/`、`packages/serve/`、`packages/acp-*`、`packages/core/`、`packages/cli/`、工作流、脚本、测试资源、缺失或损坏的分片清单或未分类路径，均立即闭环回退到全量套件。

| 严格隔离的 PR 改动范围（所有非 `.md` 文件均在白名单内）                                                                                                                                       | `event_transport` | `hosted_shards`                                       | `hosted_failover` | 预计节省 Runner-Min |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------- | ----------------------------------------------------- | ----------------- | ------------------- |
| 纯 CLI SDK（`sdk-java/qwencode/.../cli/`）、daemon 单测（`.../test/.../daemon/`）、`sdk-java/client/`、`managed-kubernetes-archive/`、`example/`、`distribution/`、`spring-boot-starter/src/` | `skip`            | `[]`                                                  | `skip`            | 约 268m             |
| `runtime-ssh/src/` 或 `runtime-static/src/`                                                                                                                                                   | `skip`            | `["runtime-relay"]`                                   | `full`            | 约 187m             |
| `runtime-external/src/`                                                                                                                                                                       | `skip`            | `["runtime-relay","workflow-extensions"]`             | `full`            | 约 137m             |
| `runtime-(broker\|local\|host\|http)/src/`、`adapters/.../runtimebroker/`、`server/.../runtimebroker/`                                                                                        | `skip`            | `["workspace","runtime-relay","public-workspace"]`    | `full`            | 约 92m              |
| `control-plane/.../(channel\|extensions\|memory)/`、`adapters/.../(adapter/memory\|adapters/extensions)/`、`packages/channels/github/src/managed-`                                            | `skip`            | `["workflow-extensions","public-workspace"]`          | `full`            | 约 140m             |
| `control-plane/.../automation/`                                                                                                                                                               | `skip`            | `["workspace","runtime-relay","workflow-extensions"]` | `full`            | 约 84m              |
| `control-plane/.../(workspace\|artifact\|catalog)/`、`adapters/.../adapters/(workspace\|artifact)/`                                                                                           | `skip`            | 全部 4 个分片                                         | `full`            | 约 42m              |
| 已在 `scripts/hosted-failsafe-shards.json` 注册的 `Hosted*IT.java`（仅测试改动）                                                                                                              | `skip`            | `[owningShard]`                                       | `skip`            | 约 223m             |
| `EventTransport(Broker\|MultiNode)Gate.java`、`event-transport-multi-node-includes.txt`、`scripts/rocketmq-lite-broker.sh`                                                                    | `full`            | `[]`                                                  | `skip`            | 约 226m             |
| `verification/.../runtimebroker/*Test.java`（仅测试改动）                                                                                                                                     | `skip`            | `["runtime-relay"]`                                   | `skip`            | 约 223m             |
| 其他任意文件（`pom.xml`、迁移、`contracts/`、`persistence/`、`session/`、`event/`、`server/`、`daemon` 生产代码、TS 运行时、工作流、未知路径）                                                | `full`            | 全部 4 个分片                                         | `full`            | 0m（默认闭环）      |

- **GitHub Actions 触发器安全（使用字符串输入而非布尔输入）**：在 `schedule` 与 `workflow_dispatch` 触发下，GitHub Actions 会将未传入的 `workflow_call` 输入求值为空字符串 `''`，而空字符串在布尔比较中会宽松强转为 `false`（`'' == false` 为 `true`）。因此将 `event_transport`、`hosted_shards` 与 `hosted_failover` 声明为 `type: 'string'`，并以 `inputs.event_transport != 'skip'`、`inputs.hosted_shards != '[]'`、`fromJSON(inputs.hosted_shards || '["workspace","runtime-relay","workflow-extensions","public-workspace"]')` 及 `inputs.hosted_failover != 'skip'` 作为门禁条件，确保夜间 `schedule`、`workflow_dispatch` 与 `release-sdk-java.yml` 始终默认闭环执行完整矩阵。
- 在 `managed-agent-gate.yml` 中，仅当 `EVENT_NAME == 'pull_request_review'` 时调用 `--full-scope`；`push`、`merge_group`、`pull_request` 以及全零 `PUSH_BEFORE` 一律无条件输出全量配置。

### 3. 有界 Maven 并行构建与跳过未使用的 JaCoCo 插桩

- 对 `packages/managed-agent-server` 的 Maven 命令统一启用 `-T 2`（固定 2 线程，而非 `-T 1C`），在并行化 15 模块编译、Checkstyle、SpotBugs 与 Javadoc 的同时，避免在多 runner 共享同一物理机的 ECS 节点上因核心数放大导致 CPU 争抢或 SpotBugs 并发堆内存暴涨。
- 在不产出也不上传覆盖率报告的 `managed-agent-server` 测试/打包命令上传递 `-Djacoco.skip=true`（涵盖 `test`、`mysql-integration`、`fault-gates`、`o4-mysql-gates`、`hosted-failover-e2e` 打包及 `event-transport-multi-node`），与既有 `event-transport-broker-gates` profile 的做法一致（`verification/pom.xml` 已显式定义 `<argLine></argLine>`，可确保 `@{argLine}` 安全展开）。`Verify Hosted Java, Spring and MySQL processes` 保留不含 `-Djacoco.skip=true` 以满足 `hosted-process-ci.test.js` 的 `not.toContain('skip')` 守卫，`Verify Hosted admission gates` 保持逐字不变。
- 在 `jobs.test`（`tier != 'fast'`）的 137 个 Runtime Broker 测试类上启用 `-DforkCount=2`。静态审计已确认 `verification/src/test/java/com/alibaba/qwen/code/runtimebroker/` 下所有 `HttpServer`/`ServerSocket` 均绑定临时端口 `0`，该包无 `@SpringBootTest` 类，且 `H2ForkIsolation{First,Second}Test` 使用 JVM 进程私有的 H2 内存库（同时继续保留 `reuseForks=false`）。

## 设计决策与依据

- **在 `mysql-integration` 矩阵内拆分 vs. 新建顶层 job**：复用 `mysql-integration` 矩阵避免了重复约 250 行预检清理、runner 路由、磁盘底线检查、锁缓存恢复、Maven 缓存播种与主机锁回写模板，并维持全局不变量（加锁回写点数 = 2、播种数 = 6、SpotBugs 预置数 = 5、ECS `setup-java` 数 = 7）。
- **固定 `-T 2` vs. `-T 1C`**：共享 ECS 宿主机同时承载多个并发 runner 实例；`-T 1C` 会按宿主机物理核数放大单任务线程数并增加并发 SpotBugs 堆内存风险。`-T 2` 在严格控制资源上限的前提下实现 15 模块 DAG 并行加速。
- **为何不在 `pull_request_review` 跳过 `flyway-migrations` 与 `Verify Managed Agent Server Javadoc`**：评审事件检出的是基于最新 `main` 的实时合并提交，跳过任一项都会遗漏合并期 Flyway 版本冲突或违背 `managed-runtime-release.test.js` 对 Javadoc 步骤条件的固定契约。

## 约束与风险

- **风险：白名单目录下新增被多模块复用的测试辅助类**：通过将共享测试夹具（`VerificationFixtures`、`*Support*` 及 `runtimebroker/*Test.java` 之外的非 `Hosted*IT` 类）排除在窄规则外，确保其默认闭环运行全量。
- **风险：无 `src/test` 的子模块执行 `surefire:test@default-test`**：非 `verification` 模块不存在 `src/test` 目录（当 `target/test-classes` 不存在时 Surefire 在测试解析前直接跳过），同时传递 `-Dsurefire.failIfNoSpecifiedTests=false` 兜底，并由后置步骤 `managed-agent-gate-unit-shards.mjs verify` 强制校验 `verification` 中每个应运行类均有测试执行记录。
- **风险：后续新增单元测试导致分片失衡**：`managed-agent-gate-unit-shards.mjs` 动态扫描源码树并按加权 LPT 自动平衡，无需手工维护静态单元测试清单。
- **风险：调用方传入非法 `hosted_shards` JSON**：GitHub Actions 在 `fromJSON(...)` 阶段显式报错失败，绝不静默跳过分片（默认闭环）。

## 验证计划

1. 纯 Node 单元测试：
   - `node --test .github/scripts/managed-agent-gate-unit-shards.test.mjs .github/scripts/managed-agent-gate-scope.test.mjs`
2. 语法、YAML、工作流体积棘轮与 CI 预算校验：
   - `node --check .github/scripts/managed-agent-gate-scope.mjs .github/scripts/managed-agent-gate-unit-shards.mjs`
   - `bash -n .github/scripts/managed-agent-gate-tier.sh`
   - 解析校验 `.github/workflows/sdk-java.yml` 与 `.github/workflows/managed-agent-gate.yml` 的 YAML 结构
   - `node .github/scripts/check-ci-budget.mjs`
   - `WORKFLOW_SIZE_BASE_SHA=$(git rev-parse origin/main) bash .github/scripts/check-workflow-size.sh`
   - 对所有改动文件执行 Prettier 格式校验。
3. CI 契约元测试验证（于 PR CI 执行）：
   - `scripts/tests/managed-agent-gate-workflow.test.js`
   - `scripts/tests/sdk-java-workflow.test.js`
   - `scripts/tests/sdk-java-workflow.mysql-shards.test.js`
   - `scripts/tests/hosted-process-ci.test.js`
   - `scripts/tests/event-transport-broker-ci.test.js`
   - `scripts/tests/event-transport-multi-node-ci.test.js`
   - `scripts/tests/spotbugs-gate.test.js`
   - `scripts/tests/managed-runtime-release.test.js`
   - `scripts/tests/qwen-triage-workflow.test.js`
   - `.github/scripts/ci-runner-routing.test.mjs`

## 验收标准

- `Managed Agent unit and H2 tests` 拆分为 2 个均衡并行分片（`unit-1`、`unit-2`），覆盖 100% 具体非 broker 单元测试类及 2 个 `broker-native-producer-tests` 类，并由 `managed-agent-gate-unit-shards.mjs verify` 闭环校验。
- 批准触发的全量运行仅在所有非 `.md` 改动文件均落入已证明隔离的白名单时收窄 EventTransport、Hosted 分片及 Hosted failover，对所有共享核心、POM、迁移、工作流、脚本、未知路径以及 `push`、`merge_group`、`schedule`、`workflow_dispatch` 和 `release-sdk-java.yml` 调用始终默认闭环运行全量。
- 工作流体积棘轮（`.size-baseline`）、PR 阶段 CI 预算（`.ci-budget`）、YAML 解析、Shell 语法、Prettier 格式及全部工作流契约测试均通过。
- SpotBugs、Checkstyle、Javadoc 与 runner 路由安全不变量零回归。

## 遗留与开放问题

- 在收集 1–2 周 `unit-1` / `unit-2` 的实际 CI 耗时后，可进一步评估当单测规模继续增长时是否扩展至 3 分片，以及是否将 `dist/cli.js` 打包产物作为制品在 `mysql-integration`、`hosted-harness-mysql`、`hosted-failover-e2e` 与 `event-transport-multi-node` 之间共享以进一步压缩 runner-minutes。
