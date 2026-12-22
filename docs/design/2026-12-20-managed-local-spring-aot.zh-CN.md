# Managed Local Spring Boot 3.5 AOT 启动优化

[English](2026-12-20-managed-local-spring-aot.md) | [简体中文](2026-12-20-managed-local-spring-aot.zh-CN.md)

状态：已实现并完成验证（2026-12-20）

## 问题陈述

在 PR #21293（启动/停机提速）与 PR #21565（解压布局 + JDK 21 AppCDS + 并行启动）之后，`qwen serve --managed` 的温启耗时已从约 23.5 秒降至约 2.35 秒，此时 Java 控制面（`qwen-managed-agent-server`）成为最主要残余耗时（AppCDS 下约 1.6–1.8 秒，无 AppCDS 约 3.0 秒）。

每次启动 `ManagedAgentServerApplication` 时，Spring Boot 仍需重复执行：

1. 跨全部服务端模块的 classpath 扫描与 ASM 字节码元数据解析。
2. 全量 `@Profile` 与 `@Conditional*` 自动装配条件图的运行期求值。
3. 为 `@Configuration`、`@Repository`、`@Transactional` Bean 动态生成 CGLIB 代理子类（`$$SpringCGLIB$$0`）——这些运行期动态生成的类无法进入 JDK 21 AppCDS 归档（`[warning][cds] Skipping ...$$SpringCGLIB$$0: Unsupported location`）。

## 目标与非目标

### 目标

- 通过显式 opt-in 的 Maven profile（`-Pmanaged-local-aot`）为 `managed-local` profile 启用 Spring Boot 3.5 AOT（`spring-boot:process-aot`），在独立模式以及与解压布局 + JDK 21 AppCDS 组合模式下均显著降低 Java 控制面温启耗时。
- 100% 保留默认云端 `server.jar` 的运行时灵活性（多 profile 切换、MySQL 8.0、H2、RocketMQ、OSS 与 OpenTelemetry 动态开关），确保默认 Maven 构建（`mvn package` / `mvn verify`）零回归。
- 保持 Maven Central 库 JAR（`qwen-managed-agent-server-<version>.jar`）以及 `server/target/classes` 完全不含 AOT 生成类与 `META-INF/native-image/` 元数据。
- 在 `qwen serve --managed` 中仅当已解析的 `server.jar` 经核实包含 `managed-local` AOT 产物、且没有任何动态 `@ConditionalOnProperty` 透传开关覆盖构建期条件图时，才自动安全地传入 `-Dspring.aot.enabled=true`。

### 非目标

- GraalVM Native Image 原生镜像编译（与动态运行时提供者插件及云端多 profile 部署不兼容）。
- 将云端多 profile 配置固化进 AOT 产物。

## 关键技术发现与设计决策

### 1. 消除 Spring 6 AOT 的 `@Lazy` 与具体类 CGLIB 代理名称碰撞

首次 AOT 实测暴露了一处确定性的 Spring Framework 6.x AOT 运行时故障：

```text
ClassCastException: class org.springframework.aop.framework.CglibAopProxy$SerializableNoOp
cannot be cast to class org.springframework.cglib.proxy.Dispatcher
    at JdbcManagedExtensionRecordStore$$SpringCGLIB$$0.setCallbacks(<generated>)
```

- **根因**：`JdbcManagedExtensionRecordStore` 是带有 `@Repository` 的具体类（AOT 构建期已预先生成 CGLIB 代理类 `JdbcManagedExtensionRecordStore$$SpringCGLIB$$0`）。两个持久层 Bean（`JdbcManagedSessionSkills` 与 `ManagedAgentStore`）通过在具体类注入点标注 `@Lazy JdbcManagedExtensionRecordStore` 来打破循环依赖。在 AOT 模式下，`ContextAnnotationAutowireCandidateResolver.buildLazyResolutionProxy` 复用了预生成的 `$$SpringCGLIB$$0` 类，但延迟解析代理的 callback 布局与 `@Repository` 代理不一致，导致 `setCallbacks` 抛出 `ClassCastException`。
- **修复**：引入极简的 `ManagedExtensionRecordReader` 接口（由 `JdbcManagedExtensionRecordStore` 实现），将 `@Lazy` 保留在消费侧注入点（`JdbcManagedSessionSkills.resources` 与 `ManagedAgentStore` 的 `@Autowired` `configRecords` 参数）并改为接口类型 `ManagedExtensionRecordReader`。由于注入目标为接口，Spring 使用实现 `Advised` 的 JDK 动态代理而非 CGLIB，在彻底消除 AOT CGLIB 碰撞的同时完整保留消费侧延迟解析语义（兼容 `allowCircularReferences=false`、自定义 `@Bean` 故障注入工厂与可选 Bean 缺省场景）。
- **架构守卫**：新增 `ManagedLocalAotCompatibilityTest`，使用 ArchUnit 扫描全部 13 个已编译生产模块（并断言至少巡检 5 个真实 `@Lazy` 注入位点），确保未来任何 `@Lazy` 字段或参数均只指向接口。

### 2. 隔离暂存的 opt-in Maven Profile（`-Pmanaged-local-aot`）

在 `packages/managed-agent-server/server/pom.xml` 与 `packages/managed-agent-server/server-local/pom.xml`（#21587 引入的精简本地运行时模块）中：

- 将 `<mainClass>com.alibaba.qwen.code.managedagent.ManagedAgentServerApplication</mainClass>` 提升至 `spring-boot-maven-plugin` 顶层 `<configuration>`，由 `repackage` 与 `process-aot` 共享唯一主类声明；同时在共享的 `standalone-resources` 执行中启用 `<forceCreation>true</forceCreation>`，确保不执行 `clean` 在 `-Pmanaged-local-aot` 与默认构建间来回切换时始终重建 `-exec.jar`。
- 新增显式 opt-in profile `managed-local-aot`（默认绝不激活）：
  1. 在 `prepare-package` 阶段，先由 `maven-clean-plugin:clean` 清空 `target/aot-classes`，再由 `maven-resources-plugin:copy-resources`（`overwrite=true`）将 `target/classes` 暂存复制到 `target/aot-classes`。
  2. 以 `<classesDirectory>${project.build.directory}/aot-classes</classesDirectory>`、`<profiles><profile>managed-local</profile></profiles>`、`<jvmArguments>-Dspring.application.json={}</jvmArguments>` 以及显式命令行 `--...` 参数执行 `spring-boot:process-aot`，钉死 `spring.profiles.active`、配置路径、Actuator 健康探针暴露配置（含清空 `management.endpoints.web.exposure.exclude=`）与全部 `@ConditionalOnProperty` 开关（含 `qwen.managed-agent.telemetry.enabled=false` 与 `metrics-export-enabled=false`）；同时在 `ManagedAgentServerApplication` 中挂载仅在 `AbstractAotProcessor.AOT_PROCESSING` 为真时生效的 `Ordered.HIGHEST_PRECEDENCE` 监听器，在构建期同时移除 `systemEnvironment` 与 `systemProperties`，从根源上杜绝任何宿主机环境变量及通过 `JAVA_TOOL_OPTIONS` / `JDK_JAVA_OPTIONS` / `_JAVA_OPTIONS` 注入的 JVM `-D` 属性（如 `MANAGEMENT_*`、`SPRING_*`、`QWEN_MANAGED_AGENT_*`、`OTEL_*`）污染生成的 AOT Bean 图。
  3. `maven-jar-plugin`（`standalone-resources`，classifier `exec`）从 `target/aot-classes` 打包并在 `META-INF/MANIFEST.MF` 写入 `Qwen-Managed-Local-Aot: true`，随后 `spring-boot:repackage` 原样保留该条目。
- **为何隔离暂存至 `target/aot-classes`**：若直接让 `process-aot` 写入 `target/classes`，生成的 BeanDefinition 会落在其他模块的包名下（如 `com.alibaba.qwen.code.managedagent.persistence.*`），破坏 `ModuleArchitectureTest` 的包独占不变量并污染库 JAR。暂存至 `target/aot-classes` 后，`server/target/classes` 与 `qwen-managed-agent-server-<ver>.jar` 与非 AOT 构建保持 100% 条目一致。
- **双模可执行 JAR**：`-exec.jar` 中的 AOT 产物在未传 `-Dspring.aot.enabled=true` 时完全休眠。不带该参数运行同一份 `-exec.jar` 时，Spring Boot 按标准动态模式启动，完整支持云端多 profile、MySQL 8.0、H2、RocketMQ、OSS 与 OpenTelemetry。

### 3. CLI 侧安全自动启用（`managed-local-aot.ts`）

`packages/cli/src/serve/managed-local-aot.ts` 决定 `runManagedLocalServe` 是否传入 `-Dspring.aot.enabled=true`：

1. **逃生开关**：若宿主机环境中 `QWEN_MANAGED_AGENT_AOT`（含 Spring 宽松绑定写法）为 `0`、`false`、`off` 或 `no`，返回 `false`。
2. **Profile 钉死**：要求 `SPRING_PROFILES_ACTIVE` 严格等于 `managed-local`。
3. **动态 `@ConditionalOnProperty` 守卫**：`managedLocalJavaEnvironment` 允许透传 `QWEN_MANAGED_AGENT_TELEMETRY_*`。由于 `qwen.managed-agent.telemetry.enabled` 与 `qwen.managed-agent.telemetry.metrics-export-enabled` 在 AOT 构建期求值为 `false`，一旦用户在环境变量或 `SPRING_APPLICATION_JSON` 中任一开启它们，CLI 自动回退为非 AOT 模式，确保 `ManagedTelemetryConfiguration.OtelTracing` / `OtelMetrics` Bean 正常注册。而 `session-component-timings-enabled`、`server.port`、`approval-mode`、`model-catalog`、`definition-models`、`QWEN_MANAGED_AGENT_LOCAL_DATA_DIRECTORY` 等运行期读取属性在 AOT 下均正常动态绑定。
4. **有界 ZIP 探测**：`hasManagedLocalAotArtifact(serverJarPath)` 仅读取 ZIP 末尾 EOCD、中央目录与 `META-INF/MANIFEST.MF`（不解压整包，耗时 <1 ms，带严格字节上限），同时兼容胖包（`BOOT-INF/classes/...`）与 `-Djarmode=tools` 解压布局，要求同时具备 `Qwen-Managed-Local-Aot: true` 与 `ManagedAgentServerApplication__ApplicationContextInitializer.class`。旧版非 AOT JAR 与测试桩均安全返回 `false`。

### 4. 构建、AppCDS 缓存与发布集成

- `packages/cli/src/serve/managed-local-serve.ts` 与 `managed-local-runtime-cache.ts`：启用 AOT 时，在所有缓存模式（`fat-jar`、`extracted`、`cds`）下均为 Java 启动参数前置 `-Dspring.aot.enabled=true`，并向后台 `startManagedLocalCdsTraining` 传入 `aotEnabled: true`，使预生成的 AOT BeanDefinition 与 CGLIB 代理一并归档进 `application.jsa`。
- `scripts/managed-local-dev.mjs`：本地 `npm run dev:managed-local` 打包精简模块 `server-local`（`qwen-managed-agent-server-local-*-exec.jar`）时传入 `-Pmanaged-local-aot`，并在传给 Maven 的子进程环境中剥离宿主机 `QWEN_MANAGED_AGENT_*`、`SPRING_*`、`MANAGEMENT_*`、`SERVER_*`、`OTEL_*`、`JAVA_TOOL_OPTIONS`、`JDK_JAVA_OPTIONS` 与 `_JAVA_OPTIONS` 环境变量。
- `.github/workflows/release-managed-runtime.yml`：发布校验/打包步骤使用 `-Pcentral-release,managed-local-aot`，使发布的精简 `server-local` Managed Runtime JAR 开箱携带 `managed-local` AOT 产物，同时保持库 JAR 纯净与云端用法零影响。

## 验证与基准实测结果

### 4 臂真实 A/B 启动基准（同基线、温 H2 库、5 轮交替采样）

环境：macOS arm64（Apple Silicon）、Zulu JDK 21.0.11、Spring Boot 3.5.16、隔离 `0700` 数据目录，每轮均核实动态 `SPRING_APPLICATION_JSON` 覆盖与核心接口响应。

| 实验臂                                        | HTTP Liveness 就绪均值 | 就绪中位数 | 区间 [min..max] | Spring `Started in` 均值 | JVM `running for` 均值 | 对比 Fat-JAR             | 对比 Extracted + AppCDS |
| --------------------------------------------- | ---------------------- | ---------- | --------------- | ------------------------ | ---------------------- | ------------------------ | ----------------------- |
| 1. Fat-JAR 基线                               | 3023 ms                | 3050 ms    | 2849..3171 ms   | 2725 ms                  | 2950 ms                | —                        | —                       |
| 2. Extracted + AppCDS 基线                    | 1772 ms                | 1744 ms    | 1644..1903 ms   | 1601 ms                  | 1719 ms                | -1251 ms (-41.4%)        | —                       |
| 3. AOT Fat-JAR（`-Dspring.aot.enabled=true`） | 2463 ms                | 2433 ms    | 2351..2675 ms   | 2180 ms                  | 2396 ms                | -560 ms (-18.5%)         | —                       |
| 4. AOT + Extracted + AppCDS                   | 1323 ms                | 1304 ms    | 1223..1466 ms   | 1140 ms                  | 1255 ms                | -1700 ms (-56.2%, 2.28x) | -449 ms (-25.3%)        |

补充观测：

- **冷库初始化（含 Flyway V1–V7 迁移）**：Extracted + AppCDS 2183 ms → AOT + Extracted + AppCDS **1667 ms**（-516 ms）。
- **AOT JAR 未开 `-Dspring.aot.enabled=true`**：冷启 3236 ms（与基线 3236 ms 一致，日志无 `AOT-processed`）。
- **产物体积**：`-exec.jar` 93 MB → 94 MB（+1 MB）；AppCDS `.jsa` 83.1 MiB → 84.8 MiB（+1.7 MiB）；库 JAR 零条目差异。

### 已验证的验收标准

- `packages/managed-agent-server` 全部 15 个模块通过 Checkstyle、SpotBugs、`ClassSizeRatchetTest`、`ModuleArchitectureTest`、`ManagedLocalAotCompatibilityTest`、`ManagedLocalConfigurationTest`、`ManagedAgentStoreWiringTest`（9/9）、`ManagedAgentStoreFactoryWiringTest`（3/3）、持久层回归单测以及 `ManagedAgentPackagingIT`（含无 `clean` 双向 profile 切换以及污染宿主环境变量构建后 AOT 活体启动的回环 OTLP 零上报验证）。
- 真 MySQL 8.0.46（`READ-COMMITTED`）云端兼容性实测通过：使用 `-Pmanaged-local-aot` 构建的 `-exec.jar` 在不传 `-Dspring.aot.enabled=true` 时以默认 profile 启动，完成 Flyway V1–V7 迁移（建表 64 张）、`/actuator/health` 返回 `UP` 并优雅停机。
- 隔离 `HOME` + `QWEN_RUNTIME_DIR` 下真实 `qwen serve --managed` 全栈 4 场景端到端验证通过（AOT 冷启 `auto-edit`、AOT 温启 `default`、telemetry 自动回退、非 AOT 基线 JAR 向后兼容）：`/health`、`/managed/boot`、`/managed/local/ops/status`、`POST /api/agent/web-shell/v1/workspaces/query`、动态 `approvalMode`/`modelPresets`/`port` 及 `SIGTERM` 优雅退出码 0（零残留进程）。
