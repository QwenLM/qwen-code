# Managed Local Spring Boot 3.5 AOT Startup Optimization

[English](2026-12-20-managed-local-spring-aot.md) | [简体中文](2026-12-20-managed-local-spring-aot.zh-CN.md)

Status: Implemented & verified (2026-12-20)

## Problem Statement

After PR #21293 (startup/shutdown optimizations) and PR #21565 (extracted layout + JDK 21 AppCDS + parallel launch), warm startup of `qwen serve --managed` dropped from ~23.5 s to ~2.35 s, leaving the Java control plane (`qwen-managed-agent-server`) as the dominant remaining cost (~1.6–1.8 s warm with AppCDS, ~3.0 s without AppCDS).

During every startup of `ManagedAgentServerApplication`, Spring Boot still performs:

1. Full classpath scanning and ASM bytecode metadata parsing across all server modules.
2. Runtime evaluation of all `@Profile` and `@Conditional*` auto-configuration graphs.
3. Dynamic runtime generation of CGLIB proxy subclasses (`$$SpringCGLIB$$0`) for `@Configuration`, `@Repository`, and `@Transactional` beans — which cannot be stored in JDK 21 AppCDS archives (`[warning][cds] Skipping ...$$SpringCGLIB$$0: Unsupported location`).

## Goals & Non-Goals

### Goals

- Enable Spring Boot 3.5 AOT (`spring-boot:process-aot`) for the `managed-local` profile through an explicit opt-in Maven profile (`-Pmanaged-local-aot`), reducing Java control-plane warm startup latency both standalone and when combined with extracted layout + JDK 21 AppCDS.
- Preserve 100% of default cloud `server.jar` runtime flexibility (multi-profile selection, MySQL 8.0, H2, RocketMQ, OSS, and OpenTelemetry dynamic toggling) with zero regression on default Maven builds (`mvn package` / `mvn verify`).
- Keep the Maven Central library JAR (`qwen-managed-agent-server-<version>.jar`) and `server/target/classes` completely free of AOT-generated classes and `META-INF/native-image/` metadata.
- Automatically and safely enable `-Dspring.aot.enabled=true` in `qwen serve --managed` only when the resolved `server.jar` carries verified `managed-local` AOT artifacts and no dynamic `@ConditionalOnProperty` passthrough flag overrides the build-time graph.

### Non-Goals

- GraalVM Native Image compilation (incompatible with dynamic runtime provider plugins and multi-profile cloud deployments).
- Freezing cloud/multi-profile configurations into AOT artifacts.

## Key Technical Findings & Design Decisions

### 1. Eliminating Spring 6 AOT `@Lazy` + Concrete CGLIB Proxy Collision

First-run AOT testing exposed a deterministic Spring Framework 6.x AOT runtime failure:

```text
ClassCastException: class org.springframework.aop.framework.CglibAopProxy$SerializableNoOp
cannot be cast to class org.springframework.cglib.proxy.Dispatcher
    at JdbcManagedExtensionRecordStore$$SpringCGLIB$$0.setCallbacks(<generated>)
```

- **Root cause**: `JdbcManagedExtensionRecordStore` is a `@Repository` concrete class (CGLIB-proxied at build time as `JdbcManagedExtensionRecordStore$$SpringCGLIB$$0`). Two persistence beans (`JdbcManagedSessionSkills` and `ManagedAgentStore`) broke their circular dependency with `JdbcManagedExtensionRecordStore` by annotating concrete-class injection points with `@Lazy JdbcManagedExtensionRecordStore`. In AOT mode, `ContextAnnotationAutowireCandidateResolver.buildLazyResolutionProxy` reuses the pre-generated `$$SpringCGLIB$$0` class whose callback layout differs from a lazy-resolution proxy.
- **Fix**: Introduce a minimal `ManagedExtensionRecordReader` interface (implemented by `JdbcManagedExtensionRecordStore`) and keep `@Lazy` on the consumer injection points (`JdbcManagedSessionSkills.resources` and `ManagedAgentStore`'s `@Autowired` `configRecords` parameter) typed against `ManagedExtensionRecordReader`. Because the injected type is an interface, Spring uses a JDK dynamic proxy implementing `Advised` instead of CGLIB, cleanly preserving consumer-side lazy resolution (`allowCircularReferences=false`, custom `@Bean` factory overrides such as faulting test stores, and optional bean absence) with zero CGLIB collision.
- **Guardrail**: `ManagedLocalAotCompatibilityTest` scans all 13 compiled production modules with ArchUnit (verifying at least 5 real `@Lazy` injection sites are inspected) to ensure no future `@Lazy` field or parameter targets a concrete class.

### 2. Opt-in Maven Profile (`-Pmanaged-local-aot`) with Isolated Staging

In both `packages/managed-agent-server/server/pom.xml` and `packages/managed-agent-server/server-local/pom.xml` (the slim local runtime artifact introduced by #21587):

- Promote `<mainClass>com.alibaba.qwen.code.managedagent.ManagedAgentServerApplication</mainClass>` to top-level `spring-boot-maven-plugin` configuration so both `repackage` and `process-aot` share a single entry point, and enable `<forceCreation>true</forceCreation>` on the shared `standalone-resources` execution so switching between `-Pmanaged-local-aot` and default builds without `clean` always recreates `-exec.jar`.
- Add an explicit opt-in profile `managed-local-aot` (never active by default):
  1. In `prepare-package`, `maven-clean-plugin:clean` wipes `target/aot-classes` and `maven-resources-plugin:copy-resources` (`overwrite=true`) stages `target/classes` into `target/aot-classes`.
  2. `spring-boot:process-aot` runs against `<classesDirectory>${project.build.directory}/aot-classes</classesDirectory>` with `<profiles><profile>managed-local</profile></profiles>`, `<jvmArguments>-Dspring.application.json={}</jvmArguments>`, explicit command-line `--...` arguments pinning `spring.profiles.active`, config locations, Actuator health/probe exposure (including clearing `management.endpoints.web.exposure.exclude=`), and every `@ConditionalOnProperty` switch (including `qwen.managed-agent.telemetry.enabled=false` and `metrics-export-enabled=false`), and a build-time-only listener in `ManagedAgentServerApplication` (guarded by `AbstractAotProcessor.AOT_PROCESSING`) that removes both `systemEnvironment` and `systemProperties` at `Ordered.HIGHEST_PRECEDENCE` so arbitrary host OS environment variables and JVM `-D` properties injected via `JAVA_TOOL_OPTIONS` / `JDK_JAVA_OPTIONS` / `_JAVA_OPTIONS` (such as `MANAGEMENT_*`, `SPRING_*`, `QWEN_MANAGED_AGENT_*`, or `OTEL_*`) can never contaminate the generated AOT bean graph.
  3. `maven-jar-plugin` (`standalone-resources`, classifier `exec`) packages `target/aot-classes` and writes `Qwen-Managed-Local-Aot: true` to `META-INF/MANIFEST.MF`, which `spring-boot:repackage` preserves.
- **Why stage into `target/aot-classes`**: Writing AOT classes into `target/classes` pollutes the module output directory with bean definitions in sibling packages (`com.alibaba.qwen.code.managedagent.persistence.*`), breaking `ModuleArchitectureTest`'s split-package invariant and leaking generated classes into library JARs. Staging into `target/aot-classes` leaves `server/target/classes` and `qwen-managed-agent-server-<ver>.jar` 100% byte/entry identical to a non-AOT build.
- **Dual-mode executable JAR**: AOT artifacts in `-exec.jar` are dormant unless `-Dspring.aot.enabled=true` is passed. Running the same `-exec.jar` without `-Dspring.aot.enabled=true` executes standard dynamic Spring Boot startup with full cloud profile, MySQL 8.0, H2, RocketMQ, OSS, and OpenTelemetry support.

### 3. Safe Automatic Activation in CLI (`managed-local-aot.ts`)

`packages/cli/src/serve/managed-local-aot.ts` decides whether `runManagedLocalServe` passes `-Dspring.aot.enabled=true`:

1. **Escape hatch**: returns `false` if `QWEN_MANAGED_AGENT_AOT` (any Spring relaxed-binding spelling) is `0`, `false`, `off`, or `no`.
2. **Profile pin**: requires `SPRING_PROFILES_ACTIVE` to equal `managed-local`.
3. **Dynamic `@ConditionalOnProperty` guard**: `managedLocalJavaEnvironment` allows users to pass `QWEN_MANAGED_AGENT_TELEMETRY_*`. Because `qwen.managed-agent.telemetry.enabled` and `qwen.managed-agent.telemetry.metrics-export-enabled` evaluate to `false` at AOT build time, enabling either flag (via env var or `SPRING_APPLICATION_JSON`) automatically falls back to non-AOT mode so `ManagedTelemetryConfiguration.OtelTracing` / `OtelMetrics` beans register normally. Runtime-read properties such as `session-component-timings-enabled`, `server.port`, `approval-mode`, `model-catalog`, `definition-models`, and `QWEN_MANAGED_AGENT_LOCAL_DATA_DIRECTORY` bind dynamically under AOT and remain active.
4. **Bounded ZIP verification**: `hasManagedLocalAotArtifact(serverJarPath)` reads only the ZIP End-of-Central-Directory, Central Directory, and `META-INF/MANIFEST.MF` (no full archive decompression, <1 ms, bounded sizes). It supports both fat-JAR (`BOOT-INF/classes/...`) and `-Djarmode=tools` extracted layouts, requiring both `Qwen-Managed-Local-Aot: true` and `ManagedAgentServerApplication__ApplicationContextInitializer.class`. Older non-AOT JARs and test stubs safely return `false`.

### 4. Build, AppCDS Cache, & Release Integration

- `packages/cli/src/serve/managed-local-serve.ts` & `managed-local-runtime-cache.ts`: when AOT is enabled, prepends `-Dspring.aot.enabled=true` to the Java launch args across all cache modes (`fat-jar`, `extracted`, `cds`) and forwards `aotEnabled: true` to background `startManagedLocalCdsTraining` so pre-generated AOT bean definitions and CGLIB proxies are archived into `application.jsa`.
- `scripts/managed-local-dev.mjs`: passes `-Pmanaged-local-aot` when packaging `server-local` (`qwen-managed-agent-server-local-*-exec.jar`) for local `npm run dev:managed-local` and scrubs host `QWEN_MANAGED_AGENT_*`, `SPRING_*`, `MANAGEMENT_*`, `SERVER_*`, `OTEL_*`, `JAVA_TOOL_OPTIONS`, `JDK_JAVA_OPTIONS`, and `_JAVA_OPTIONS` variables from the Maven build subprocess environment.
- `.github/workflows/release-managed-runtime.yml`: passes `-Pcentral-release,managed-local-aot` on the release verification/packaging command so the published slim `server-local` Managed Runtime JAR includes `managed-local` AOT while keeping the library JAR pure and cloud usage unaffected.

## Verification & Benchmark Results

### 4-Arm A/B Startup Benchmark (Same Baseline, Warm H2 DB, 5 Interleaved Rounds)

Environment: macOS arm64 (Apple Silicon), Zulu JDK 21.0.11, Spring Boot 3.5.16, isolated `0700` data directories, dynamic `SPRING_APPLICATION_JSON` overrides verified on every run.

| Arm                                          | HTTP Liveness Ready Avg | Ready Median | Range [min..max] | Spring `Started in` Avg | JVM `running for` Avg | vs Fat-JAR               | vs Extracted + AppCDS |
| -------------------------------------------- | ----------------------- | ------------ | ---------------- | ----------------------- | --------------------- | ------------------------ | --------------------- |
| 1. Fat-JAR Baseline                          | 3023 ms                 | 3050 ms      | 2849..3171 ms    | 2725 ms                 | 2950 ms               | —                        | —                     |
| 2. Extracted + AppCDS Baseline               | 1772 ms                 | 1744 ms      | 1644..1903 ms    | 1601 ms                 | 1719 ms               | -1251 ms (-41.4%)        | —                     |
| 3. AOT Fat-JAR (`-Dspring.aot.enabled=true`) | 2463 ms                 | 2433 ms      | 2351..2675 ms    | 2180 ms                 | 2396 ms               | -560 ms (-18.5%)         | —                     |
| 4. AOT + Extracted + AppCDS                  | 1323 ms                 | 1304 ms      | 1223..1466 ms    | 1140 ms                 | 1255 ms               | -1700 ms (-56.2%, 2.28x) | -449 ms (-25.3%)      |

Additional measurements:

- **Cold DB init (Flyway V1–V7)**: Extracted + AppCDS 2183 ms → AOT + Extracted + AppCDS **1667 ms** (-516 ms).
- **AOT JAR without `-Dspring.aot.enabled=true`**: 3236 ms cold (identical to baseline 3236 ms, `AOT-processed` absent).
- **Artifact footprint**: `-exec.jar` 93 MB → 94 MB (+1 MB); AppCDS `.jsa` 83.1 MiB → 84.8 MiB (+1.7 MiB); library JAR 0-entry diff.

### Acceptance Criteria Verified

- All 15 `packages/managed-agent-server` modules pass Checkstyle, SpotBugs, `ClassSizeRatchetTest`, `ModuleArchitectureTest`, `ManagedLocalAotCompatibilityTest`, `ManagedLocalConfigurationTest`, `ManagedAgentStoreWiringTest` (9/9), `ManagedAgentStoreFactoryWiringTest` (3/3), persistence regression tests, and `ManagedAgentPackagingIT` (including no-`clean` profile switching in both directions and live AOT boot verifying zero OTLP collector hits even when built under polluted host telemetry env).
- Real MySQL 8.0.46 (`READ-COMMITTED`) cloud compatibility verified on `-Pmanaged-local-aot` `-exec.jar` without `-Dspring.aot.enabled=true` (default profile, Flyway V1–V7 creating 64 tables, `/actuator/health` UP, graceful shutdown).
- Full-stack `qwen serve --managed` E2E verified in isolated `HOME` + `QWEN_RUNTIME_DIR` across 4 scenarios (AOT cold `auto-edit`, AOT warm `default`, telemetry automatic fallback, non-AOT baseline JAR compatibility): `/health`, `/managed/boot`, `/managed/local/ops/status`, `POST /api/agent/web-shell/v1/workspaces/query`, dynamic `approvalMode`/`modelPresets`/`port`, and graceful `SIGTERM` exit 0 with zero leftover processes.
