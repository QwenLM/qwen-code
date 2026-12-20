# Slim Local Server JAR for `qwen serve --managed`

> 中文版本：[2026-12-20-managed-local-slim-server-jar.zh-CN.md](./2026-12-20-managed-local-slim-server-jar.zh-CN.md)

Status: Implemented, 2026-12-20.

## Problem

`qwen serve --managed` previously distributed the full cloud executable JAR (`packages/managed-agent-server/server/target/qwen-managed-agent-server-<version>-exec.jar`, ~92.87 MiB with 127 nested JARs in `BOOT-INF/lib/`). Two cloud-only SDK closures and three non-local Runtime provisioners account for **40.13 MiB (43.2%)** of that executable while never being activated under the `managed-local` Spring profile:

- `org.apache.rocketmq:rocketmq-client-java` (26.52 MiB, 1 shaded uber-JAR) — used only by multi-node event transport (`qwen.managed-agent.event-transport.enabled=true`) and cloud MySQL session resource GC (`qwen.managed-agent.session-resource-gc.enabled=true`).
- `com.aliyun.oss:aliyun-sdk-oss` and its 27 transitive dependencies (13.48 MiB, 28 JARs total, including `bcprov-jdk18on` at 8.18 MiB, `jaxb-*`, `httpclient`/`httpcore`, `jdom2`/`dom4j`/`jettison`, `gson`, `aliyun-java-sdk-*`, and `opentracing-*`) — used only when `qwen.managed-agent.object-storage.enabled=true`.
- `qwen-managed-agent-runtime-external`, `qwen-managed-agent-runtime-ssh`, and `qwen-managed-agent-runtime-static` (0.09 MiB, 3 JARs) — `managed-local` enforces `provisioner=local-process` exclusively.

This excess payload slowed first-time runtime downloads, `jarmode=tools extract`, AppCDS training, and inflated the per-runtime extracted cache directory on local developer machines.

## Goals & Non-Goals

**Goals**

1. Ship a dedicated slim executable JAR for `qwen serve --managed` that omits cloud-only RocketMQ, Aliyun OSS (plus its entire transitive closure including BouncyCastle), and non-local runtime providers (`external`, `ssh`, `static`).
2. Keep the default cloud executable (`server/target/qwen-managed-agent-server-<version>-exec.jar`), Docker image, reference distribution, and Maven Central publication **100% unchanged**.
3. Keep all supported `managed-local` features intact, including:
   - Embedded H2 (default) **and** MySQL 8+ (`mysql-connector-j` + `flyway-mysql`, required for optional local MySQL support).
   - End-to-end OpenTelemetry tracing and OTLP export (`QWEN_MANAGED_AGENT_TELEMETRY_*`).
   - Spring Boot Actuator liveness/readiness, Micrometer/Druid pool metrics, and `spring-boot-jarmode-tools` (`extract` / AppCDS compatibility).
   - Identical release asset naming (`qwen-managed-agent-server-<version>.jar` + `.sha256`) so existing CLI download logic requires zero changes.
4. Fail closed under the `managed-local` profile if cloud-only adapters (`event-transport`, `object-storage`, `session-resource-gc`) are enabled.

**Non-Goals**

- Changing the cloud executable JAR or Maven Central coordinates.
- Dropping MySQL 8+ or OpenTelemetry/OTLP support from `managed-local`.
- Introducing Spring Boot AOT / GraalVM native image builds.

## Design Decisions

| Decision                                    | Choice                                                                                                                                                                                                                                                                   | Rationale                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Packaging mechanism**                     | New zero-source packaging module `packages/managed-agent-server/server-local` (`com.alibaba:qwen-managed-agent-server-local`)                                                                                                                                            | Relies on Maven's native dependency graph mediation with just two root `<exclusions>` (`rocketmq-client-java` and `aliyun-sdk-oss`) instead of a brittle flat `spring-boot-maven-plugin` exclude list. If OSS adds new transitives later they are excluded automatically; if a retained dependency ever starts needing e.g. `gson` or `reactive-streams`, Maven retains it automatically. Also compiles `server` and runs all `verification` tests against the full cloud classpath in the same reactor. |
| **Artifact publishing**                     | `<maven.deploy.skip>true</maven.deploy.skip>` and `central-release` skip overrides matching `verification/pom.xml`                                                                                                                                                       | `server-local` is a runtime packaging artifact distributed via `release-managed-runtime.yml` (OSS + GitHub Releases), not a Maven Central library.                                                                                                                                                                                                                                                                                                                                                       |
| **Shared configuration**                    | `<resources>` references `../server/src/main/resources` (`application*.yml`) and mirrors `server`'s `default-jar` / `standalone-resources` / `repackage` split                                                                                                           | Single source of truth for `application.yml` and `application-managed-local.yml`; plain `qwen-managed-agent-server-local-<version>.jar` remains empty of resources so `verification` can declare a `<scope>test</scope>` dependency on it for Maven reactor ordering without classpath duplication.                                                                                                                                                                                                      |
| **Retaining MySQL & OTel/OTLP**             | Keep `mysql-connector-j`, `flyway-mysql`, `micrometer-registry-otlp`, `micrometer-tracing-bridge-otel`, and `opentelemetry-exporter-otlp`                                                                                                                                | `managed-local` explicitly forwards `QWEN_MANAGED_AGENT_TELEMETRY_*` for local end-to-end tracing and supports optional MySQL 8+ storage (PR #21277). Verified via codebase audit that zero production code references `bcprov`/`bouncycastle` (all crypto uses JDK JCA).                                                                                                                                                                                                                                |
| **Spring classloading & fail-closed guard** | Keep `@ConditionalOnProperty` on `EventTransportConfiguration`, `SessionResourceGcConfiguration`, and `AliyunToolPublicationStorageAutoConfiguration`; add explicit fail-closed check in `ManagedLocalConfiguration`                                                     | Spring Boot evaluates `@ConditionalOnProperty` from ASM metadata without loading cloud adapter classes when disabled. Adding an explicit check in `ManagedLocalConfiguration` rejects `event-transport.enabled`, `object-storage.enabled`, or `session-resource-gc.enabled` with a clear `IllegalStateException` before data-source initialization.                                                                                                                                                      |
| **Pipeline integration**                    | `release-managed-runtime.yml`, `scripts/managed-local-dev.mjs`, and `scripts/run-managed-local-smoke.mjs` select `server-local/target/qwen-managed-agent-server-local-<version>-exec.jar` (with fallback to `server` in release/smoke for older tags and partial builds) | Cuts release download and local dev footprint transparently without breaking legacy release tag replays, cloud Docker builds, or reference distributions. `verify-maven-repo.yml` adds `qwen-managed-agent-server-local` to `STRIP_ARTIFACTS`.                                                                                                                                                                                                                                                           |

## Verification & Acceptance Criteria

1. **Packaging & cloud non-regression (`ManagedAgentPackagingIT`)**:
   - Cloud `server/target/qwen-managed-agent-server-<version>-exec.jar` retains RocketMQ, Aliyun OSS, BouncyCastle, and all 4 runtime provider registrations.
   - Slim `server-local/target/qwen-managed-agent-server-local-<version>-exec.jar` omits all 32 cloud-only JARs, preserves local runtime / H2 / MySQL / Flyway / Actuator / OTel / `spring-boot-jarmode-tools`, is at least 35 MiB smaller than the cloud JAR, extracts cleanly with `-Djarmode=tools extract`, and boots a real `managed-local` process with zero `ClassNotFoundException` / `NoClassDefFoundError` / `TypeNotPresentException` / `ERROR` logs.
2. **Configuration guard (`ManagedLocalConfigurationTest`)**:
   - Rejects `event-transport.enabled=true`, `object-storage.enabled=true`, and `session-resource-gc.enabled=true` under `managed-local` without creating `<dataDir>/database/`.
3. **Static & architecture gates**:
   - All Maven modules pass Checkstyle, SpotBugs, `ClassSizeRatchetTest`, `ModuleArchitectureTest`, and `-Pcentral-release` packaging.
   - Workflow & script tests (`managed-runtime-release.test.js`, `managed-local-dev*.test.js`, `managed-local-smoke.test.js`, `sdk-java-workflow.test.js`, `qwen-triage-workflow.test.js`) pass.
4. **Full-stack `qwen serve --managed` E2E**:
   - Real `qwen serve --managed` in isolated `HOME` + `QWEN_MANAGED_LOCAL_RUNTIME_DIR` boots with the slim JAR, passes `/health`, `/managed/boot`, `/managed/local/ops/status`, `workspaces/query`, `sessions/create`, `sessions/get`, `sessions/query`, exits `0` on `SIGTERM`, and leaves zero error log lines or residual processes.
