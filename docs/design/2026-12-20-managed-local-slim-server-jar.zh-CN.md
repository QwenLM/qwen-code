# `qwen serve --managed` 精简本地服务器 JAR 设计

> English version: [2026-12-20-managed-local-slim-server-jar.md](./2026-12-20-managed-local-slim-server-jar.md)

状态：已实现，2026-12-20。

## 背景与问题

此前 `qwen serve --managed` 分发的是云端全功能可执行 JAR（`packages/managed-agent-server/server/target/qwen-managed-agent-server-<version>-exec.jar`，约 92.87 MiB，`BOOT-INF/lib/` 含 127 个嵌套 JAR）。其中两个纯云端 SDK 依赖闭包与非本地运行时提供者占用了 **40.13 MiB（43.2%）** 的体积：

- `org.apache.rocketmq:rocketmq-client-java`（26.52 MiB，单个 shaded uber-JAR）——仅在多节点事件传输（`qwen.managed-agent.event-transport.enabled=true`）或云端 MySQL 会话资源回收（`qwen.managed-agent.session-resource-gc.enabled=true`）启用时使用。
- `com.aliyun.oss:aliyun-sdk-oss` 及其 27 个传递依赖（合计 13.48 MiB、28 个 JAR，包含 8.18 MiB 的 `bcprov-jdk18on`、`jaxb-*`、`httpclient`/`httpcore`、`jdom2`/`dom4j`/`jettison`、`gson`、`aliyun-java-sdk-*` 与 `opentracing-*`）——仅在 `qwen.managed-agent.object-storage.enabled=true` 时使用。
- `qwen-managed-agent-runtime-external`、`qwen-managed-agent-runtime-ssh` 与 `qwen-managed-agent-runtime-static`（0.09 MiB、3 个 JAR）——最初在 `managed-local` 强制仅使用 `provisioner=local-process` 时被剔除；现在精简包保留 `runtime-external` 以支持可选的外部工作区 companion 提供者（`QWEN_MANAGED_AGENT_EXTERNAL_WORKSPACE_COMPANION_ENABLED=true`），并继续剔除 `runtime-ssh` 与 `runtime-static`。

这些多余体积拖慢了首次运行时下载、`jarmode=tools extract` 解压与 AppCDS 训练，并放大了本机数据目录中的解压缓存占用。

## 目标与非目标

**目标**

1. 为 `qwen serve --managed` 提供专用的精简可执行 JAR，剔除云端专属的 RocketMQ、Aliyun OSS（及其含 BouncyCastle 在内的完整传递闭包）以及非本地运行时提供者（`ssh`、`static`），同时保留 `runtime-local` 与 `runtime-external`（外部工作区 companion 提供者）。
2. 保持默认云端可执行 JAR（`server/target/qwen-managed-agent-server-<version>-exec.jar`）、Docker 镜像、参考部署发行包以及 Maven Central 发布产物 **100% 不变**。
3. 完整保留 `managed-local` 已支持与规划内的全部能力：
   - 嵌入式 H2（默认）**及**可选 MySQL 8+（保留 `mysql-connector-j` 与 `flyway-mysql`）。
   - 端到端 OpenTelemetry 追踪与 OTLP 导出（`QWEN_MANAGED_AGENT_TELEMETRY_*`）。
   - Spring Boot Actuator 存活/就绪探针、Micrometer/Druid 连接池指标，以及 `spring-boot-jarmode-tools`（兼容 `extract` / AppCDS）。
   - 保持现有发布资产名（`qwen-managed-agent-server-<version>.jar` 与 `.sha256`）不变，CLI 下载逻辑零改动。
4. 在 `managed-local` profile 下若误开启云端适配器（`event-transport`、`object-storage`、`session-resource-gc`），启动期显式 fail-closed 拒绝。

**非目标**

- 改动云端默认可执行 JAR 或 Maven Central 坐标。
- 在 `managed-local` 中移除 MySQL 8+ 或 OpenTelemetry/OTLP 支持。
- 引入 Spring Boot AOT 或 GraalVM 原生镜像构建。

## 设计决策

| 决策项                               | 方案选择                                                                                                                                                                                                                                           | 理由                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **打包机制**                         | 新增零源码纯打包模块 `packages/managed-agent-server/server-local`（`com.alibaba:qwen-managed-agent-server-local`）；其 `standalone-resources` 执行在 `<classifier>exec</classifier>` 旁设置 `<forceCreation>true</forceCreation>`                  | 直接复用 Maven 依赖图仲裁，仅在 `qwen-managed-agent-server` 上声明两条根级 `<exclusions>`（`rocketmq-client-java` 与 `aliyun-sdk-oss`），避免在 `spring-boot-maven-plugin` 中维护脆弱的扁平排除列表：未来 OSS 新增传递依赖会自动剔除，若其他保留模块开始需要 `gson` 或 `reactive-streams` 等共用库也会自动保留。同时 `server` 编译与 `verification` 全量测试在同一 reactor 内继续基于完整云端类路径运行。`forceCreation` 保证增量执行 `mvn -pl server-local -am package` 时刷新精简可执行归档并嵌入最新构建的 `server` 库 JAR，而不会复用陈旧的已重打包归档。 |
| **产物发布策略**                     | 设置 `<maven.deploy.skip>true</maven.deploy.skip>` 并在 `central-release` 中跳过发布/源码/Javadoc/GPG（与 `verification/pom.xml` 一致）                                                                                                            | `server-local` 仅通过 `release-managed-runtime.yml` 分发到 OSS 与 GitHub Releases，不作为 Maven Central 库发布。                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| **配置共享**                         | 通过 `<resources>` 直接引用 `../server/src/main/resources` 的 `application*.yml`，复用 `server` 的 `default-jar` / `standalone-resources` / `repackage` 结构                                                                                       | `application.yml` 与 `application-managed-local.yml` 保持单一真源；空普通 JAR `qwen-managed-agent-server-local-<version>.jar` 不含任何类或配置，`verification` 可通过 `<scope>test</scope>` 依赖钉住 reactor 构建顺序而零类路径污染。                                                                                                                                                                                                                                                                                                                         |
| **保留 MySQL 与 OTel/OTLP**          | 保留 `mysql-connector-j`、`flyway-mysql`、`micrometer-registry-otlp`、`micrometer-tracing-bridge-otel` 与 `opentelemetry-exporter-otlp`                                                                                                            | `managed-local` 显式透传 `QWEN_MANAGED_AGENT_TELEMETRY_*` 支持本地端到端追踪，并支持可选 MySQL 8+ 存储（PR #21277）。全量源码审计确认生产代码零引用 `bcprov`/`bouncycastle`（加密与签名全部基于 JDK 原生 JCA）。                                                                                                                                                                                                                                                                                                                                              |
| **Spring 类加载与 fail-closed 守卫** | 保持 `EventTransportConfiguration`、`SessionResourceGcConfiguration` 与 `AliyunToolPublicationStorageAutoConfiguration` 的 `@ConditionalOnProperty`；在 `ManagedLocalConfiguration` 中增加显式拒绝检查                                             | Spring Boot 通过 ASM 字节码元数据求值 `@ConditionalOnProperty`，关闭时不会加载云端适配器类；`ManagedLocalConfiguration` 在初始化数据源前显式拒绝 `event-transport.enabled`、`object-storage.enabled` 与 `session-resource-gc.enabled`，抛出清晰 `IllegalStateException`。                                                                                                                                                                                                                                                                                     |
| **构建与发布流水线接入**             | `release-managed-runtime.yml`、`scripts/managed-local-dev.mjs` 与 `scripts/run-managed-local-smoke.mjs` 优先使用 `server-local/target/qwen-managed-agent-server-local-<version>-exec.jar`（发布与冒烟保留回退到 `server` 以兼容旧 tag 与局部构建） | 透明缩减发行下载与本地开发体积，同时不破坏旧版发布 tag 回放、云端 Docker 镜像与参考部署包。`verify-maven-repo.yml` 在 `STRIP_ARTIFACTS` 中同步登记 `qwen-managed-agent-server-local`。                                                                                                                                                                                                                                                                                                                                                                        |

## 验证与验收标准

1. **打包与云端非回归（`ManagedAgentPackagingIT`）**：
   - 云端 `server/target/qwen-managed-agent-server-<version>-exec.jar` 继续包含 RocketMQ、Aliyun OSS、BouncyCastle 以及全部 4 个运行时提供者注册。
   - 精简 `server-local/target/qwen-managed-agent-server-local-<version>-exec.jar` 剔除云端专属 JAR 与 SSH/static 提供者，保留本地运行时、外部工作区 companion 提供者（`runtime-external`）、H2 / MySQL / Flyway / Actuator / OTel / `spring-boot-jarmode-tools`，内嵌 `BOOT-INF/lib/qwen-managed-agent-server-<version>.jar` 与最新构建的 `server` 库 JAR 逐字节一致，体积比云端包至少减少 35 MiB，支持 `-Djarmode=tools extract` 解压，并在真实 `managed-local` 子进程下无 `ClassNotFoundException` / `NoClassDefFoundError` / `TypeNotPresentException` / `ERROR` 日志干净启动与优雅退出。
2. **配置守卫（`ManagedLocalConfigurationTest`）**：
   - 在 `managed-local` 下开启 `event-transport.enabled=true`、`object-storage.enabled=true` 或 `session-resource-gc.enabled=true` 均被 fail-closed 拒绝，且不创建 `<dataDir>/database/`。
3. **静态与架构门禁**：
   - 全部 Maven 模块通过 Checkstyle、SpotBugs、`ClassSizeRatchetTest`、`ModuleArchitectureTest` 与 `-Pcentral-release` 打包。
   - 工作流与脚本单元测试（`managed-runtime-release.test.js`、`managed-local-dev*.test.js`、`managed-local-smoke.test.js`、`sdk-java-workflow.test.js`、`qwen-triage-workflow.test.js`）全部通过。
4. **全栈 `qwen serve --managed` 端到端验证**：
   - 在隔离 `HOME` 与 `QWEN_MANAGED_LOCAL_RUNTIME_DIR` 下用真实精简包启动 `qwen serve --managed`，验证 `/health`、`/managed/boot`、`/managed/local/ops/status`、`workspaces/query`、`sessions/create`、`sessions/get`、`sessions/query`、`SIGTERM` 退出码 0、日志零异常及零残留进程。
