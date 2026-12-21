# Managed Server Runtime 原子化发布设计（`release.yml` P1）

> English version: [2026-12-21-managed-runtime-atomic-release.md](./2026-12-21-managed-runtime-atomic-release.md)

状态：已实现（P1），2026-12-21。

## 背景与问题

此前，`release.yml` 在发布 npm 包 `@qwen-code/qwen-code` 并公开创建 GitHub Release `v<ver>` 时，并未构建或附带 Managed Server Runtime JAR（`qwen-managed-agent-server-<ver>.jar` 与 `.sha256`），而是由 `.github/workflows/release-managed-runtime.yml` 通过 `on: release: types: [published]` 异步触发构建上传：

1. **每次发版均存在可用性空窗**：`release-managed-runtime.yml` 仅在 CLI 已经对外公开后才开始构建，导致用户升级新版 CLI 后至少有 ~1.5 小时窗口运行 `qwen serve --managed` 时在 Aliyun OSS 与 GitHub Releases 双双遇到 403/404。
2. **连续多个版本运行时缺失**：`release-managed-runtime.yml` 在出包阶段以 `-DforkCount=1 -DreuseForks=false` 串行重跑 `verification` 模块全部约 8,370 条回归测试，耗时 87–90+ 分钟；连续多个版本（`v0.30.5`、`v0.30.6`、`v0.30.8`、`v0.30.9`、`v0.30.9-nightly`）发生超时或测试/快照失败，直接造成 `v0.30.8` 与 `v0.30.9` 官方 Managed runtime 完全缺失。
3. **缺少红 `main` 切版阻断**：`release.yml` 的 `prepare` 阶段未检查目标提交在 `main` 上 `Managed Agent gate`（`.github/workflows/managed-agent-gate.yml`）的运行状态（例如 `v0.30.8` 在破坏快照的提交合入 `main` 仅数分钟后即被切出）。

本地实测（JDK 21.0.11、Maven 3.9.11）表明：同源构建 `packages/sdk-java/qwencode`、以 `-Pcentral-release` 打包并校验 `packages/managed-agent-server` 全部 14 个生产模块（Checkstyle、Javadoc doclint、sources、SpotBugs、云端 `server` 可执行 JAR 与精简 `server-local` 可执行 JAR），再执行快速出包与契约门禁（`ManagedSurfaceCaptureTest` + `ManagedAgentPackagingIT` + `JarLauncher` manifest 校验），全流程仅耗时 **约 5.6 分钟（339 秒）**，较原先提速约 16 倍，可完全并行于 `release.yml` 的质量/集成测试阶段，不增加发版关键路径时长。

## 目标与非目标

**目标**

1. **原子可用性**：在 `qwen-managed-agent-server-<ver>.jar` 与 `.sha256` 完成构建校验、上传 Aliyun OSS（`releases/qwen-code/v<ver>/`）并通过公网 HTTPS 字节校验、且上传至 Draft GitHub Release 并完成逐字节完整性校验之前，绝不执行 npm 发布，也绝不对外公开 GitHub Release `v<ver>`。
2. **切版前 `Managed Agent gate` 门禁**：对正式非 dry-run 发布阻断从红 `main`、进行中或缺失 gate 记录的 `main` 提交切版，同时妥善放行 dry-run、fork、非 `main` 热修复分支、`main` 上的 `[skip ci]` 提交以及运维显式 `force_skip_tests=true` 紧急覆盖，绝不制造死锁。
3. **快慢验证分离**：在 `release.yml` 内只保留快速且关键的出包验证（~6 分钟，与 CLI 质量/集成测试完全并行），将 87 分钟全量回归继续留在 PR/`main`/定期 `sdk-java.yml` 与应急补发路径。
4. **严格守住安全与信任边界**：将不受信任的 Maven 构建与 OIDC、`CI_BOT_PAT`、npm Trusted Publishing 及 Aliyun STS 凭证彻底隔离，所有发布辅助脚本均从 `github.workflow_sha` 钉死的 `.release-workflow` 检出目录加载执行。
5. **保留应急补发入口**：保留 `.github/workflows/release-managed-runtime.yml` 作为应急补发与手工全量验证入口（并行推进期间由 P0 维护，本变更不修改该文件以避免冲突）。

**非目标**

- 在本次变更中修改 `.github/workflows/release-managed-runtime.yml`、`.github/workflows/ci.yml`、`ManagedAgentAcpIntegrationTest.java` 或 CLI 运行时下载逻辑（`packages/cli/src/serve/managed-local-*.ts`）——上述文件归属并行推进的 P0/P2 轨道。
- 将 87 分钟串行 `verification` 全量回归搬入 `release.yml`。
- 在 `release.yml` 中发布 Maven Central 产物。

## 架构设计

### 1. 流水线拓扑

```text
prepare（对正式非 dry-run 发布执行 main 上 Managed Agent gate 前置校验）
  ├── quality_* -> quality
  ├── integration_none / integration_docker
  ├── audio_capture_prebuilds / macos_native_helpers
  ├── build_release（ECS，可选）──► publish_renderer（ECS，可选）
  └── build_managed_runtime（ubuntu-latest，contents: read，timeout 45m）
        │  构建同源 qwencode-sdk 与 server-local 精简可执行 JAR
        │  执行 -Pcentral-release Javadoc/Checkstyle/SpotBugs +
        │  ManagedSurfaceCaptureTest + ManagedAgentPackagingIT + JarLauncher 校验
        │  上传不可变 artifact `managed-runtime`（保留 3 天）
        ▼
publish（ubuntu-latest，environment: production-release，按渠道并发串行）
  1. 恢复/准备 release 分支 + push-release-branch（版本未发布与续跑守卫）
  2. 构建 bundle / 独立归档 + verify-archives（外写前完成校验）
  3. 按精确 `artifact_id` 下载 `managed-runtime` + 校验本地 SHA-256 与 JarLauncher
  4. 导出渲染器 OSS 发布（hosted 回退路径）
  5. OIDC -> publish-managed-runtime-oss（--check-oss 预检、仅传缺失文件、公网 HTTPS 校验）
     [立即从 GITHUB_ENV 与进程环境擦除全部 9 个 Aliyun STS 变量]
  6. 自动标注内部 CI PR + stage-github-release-draft（确认同 tag 下无非本工作流归属的草稿，
     仅清理归属 workflow/target/source 全部匹配的旧草稿，创建 --draft 一次附带全部资产：
     cli.js、standalone/*、SHA256SUMS、managed runtime .jar 与 .sha256；校验完整资产名集合、
     状态、大小及 SHA-256 摘要（优先读取 GitHub digest 字段，缺失时流式下载核验），并落盘
     钉死 SHA-256 的资产清单）
  7. npm 发布前再次校验导出渲染器（--verify-only）
  8. Publish npm packages（npm publish --provenance + pnpm -r publish）
  9. 重新钉死 .release-workflow + Create GitHub Release and Tag（复核草稿归属标记、完整资产集、
     每个资产的 ID/大小/摘要与 npm 前钉死清单一致后，以 CI_BOT_PAT 原子执行 PATCH draft=false）
 10. verify-managed-runtime-channels（对 OSS 与 GitHub Releases 双公网 HTTPS 通道做逐字节校验）
 11. 触发 ECS runner qwen 更新（仅 latest）
```

### 2. 快慢验证分离

| 层次             | 运行位置                                                                                                                | 覆盖范围与职责                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | 典型耗时                                       |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| **切版前置门禁** | `release.yml`（`prepare`）                                                                                              | 校验目标提交在 `main` 上 `managed-agent-gate.yml` 已通过（若 `HEAD` 为 `[skip ci]` 提交，则校验 `main` 最新一次 `push` gate 运行）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | < 5 秒                                         |
| **快速出包门禁** | `release.yml`（`build_managed_runtime`）                                                                                | 同源 `qwencode-sdk` `clean install`（单测 + Checkstyle + Javadoc）；`managed-agent-server` `-pl '!verification' -Pcentral-release -DskipTests -Dgpg.skip=true clean install`（全部 14 个生产模块：编译、Checkstyle、Javadoc doclint、sources、SpotBugs、云端 `server` 可执行 JAR、精简 `server-local` 可执行 JAR）；`verification` 运行 `ManagedSurfaceCaptureTest`（API 表面快照一致性）与 `surefire:test@artifact-packaging`（`ManagedAgentPackagingIT`：JAR 内容、>=35 MiB 精简收益、`-Djarmode=tools extract`、真实 `managed-local` 进程启动与 `/actuator/health/liveness`）；`META-INF/MANIFEST.MF` 精确 `JarLauncher` 校验 | 本地 ~5.6 分钟（`ubuntu-latest` 约 6–10 分钟） |
| **慢速全量回归** | `managed-agent-gate.yml` / `sdk-java.yml`（PR、`main`、审批后的 `full` 档）及 `release-managed-runtime.yml`（手工补发） | `verification` 全量 ~8,370 条测试、MySQL/MariaDB 持久化、RocketMQ EventTransport、Hosted 故障切换与注入门禁                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | 20–90+ 分钟（不进入发版关键路径）              |

### 3. `prepare` 前置门禁语义（`check-managed-agent-gate`）

在阻断红 `main` 切版的同时，确保不会在合法运维场景中制造死锁：

| 场景                                                                                                                                                                            | 行为                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `is_dry_run == 'true'`                                                                                                                                                          | 跳过 `prepare` 历史 gate 检查（dry-run 仍会执行 `build_managed_runtime`）。                                                                                                                                                                                                                                                                                                                                                                                                      |
| `github.repository != 'QwenLM/qwen-code'`（fork）                                                                                                                               | 跳过前置检查（fork 无官方 `main` gate 记录）。                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `force_skip_tests == 'true'`                                                                                                                                                    | 输出 `::warning::` 并跳过 `prepare` 历史 gate 检查；`build_managed_runtime` **仍会执行**并在失败时阻断 `publish`。                                                                                                                                                                                                                                                                                                                                                               |
| `RELEASE_SHA` 存在 `managed-agent-gate.yml` 运行记录                                                                                                                            | 取最新一次运行（优先 `main` 上的 `push` 事件）。非 `completed` + `success` 立即 **fail-closed**。若该运行实际执行了 `SDK Java (fast\|full)` 则放行；若该运行跳过了 Java 检查（`tier=none`，例如无关提交），则沿 `RELEASE_SHA` 的第一父链继续核查 `main` 上最近一次涉及 Java 的 `push` gate（超过 30 个提交时回查最近修改 `packages/managed-agent-server` 或 `packages/sdk-java` 的提交），要求其同样为 `completed` + `success`，避免后续无关提交掩盖仍在运行或失败的 Java 检查。 |
| `RELEASE_SHA` 无记录，且 `ref` 为非 `main` 分支/tag（如热修复分支）                                                                                                             | 输出 `::notice::` 并放行；由 `build_managed_runtime` 在 `RELEASE_SHA` 上继续做打包与表面快照校验（旧版单模块分支若无 `verification/pom.xml` 则省略 `-pl '!verification'`，并在普通 `.jar` 前补查 `packages/managed-agent-server/target/qwen-managed-agent-server-<ver>-exec.jar`）。                                                                                                                                                                                             |
| `RELEASE_SHA` 无记录，`ref` 为 `main`，且提交信息包含 `[skip ci]` / `[ci skip]` / `[no ci]` / `[skip actions]` / `[actions skip]`（例如合入的 `chore(release): ... [skip ci]`） | 沿 `RELEASE_SHA` 的第一父链在 `main` 上核查继承的 `managed-agent-gate.yml` Java 门禁（跳过中间 `tier=none` 与 `[skip ci]` 提交），仅当 `completed` + `success` 放行，否则 **fail-closed**。                                                                                                                                                                                                                                                                                      |
| `RELEASE_SHA` 无记录，`ref` 为 `main`，且非 skip-CI 提交                                                                                                                        | **fail-closed**（CI 尚未触发或异常缺失）。                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| GitHub API 在 3 次有界重试后仍失败                                                                                                                                              | **fail-closed**（绝不将 API 故障静默视作通过）。                                                                                                                                                                                                                                                                                                                                                                                                                                 |

### 4. 安全边界（OIDC、Secrets 与脚本钉死）

1. **`build_managed_runtime` 最小权限**：
   - 运行在一次性 `ubuntu-latest` 上，仅声明 `permissions: { contents: 'read' }`。
   - 不绑定 `environment`、不申请 `id-token`、不接触任何 `secrets.*`、`OPENAI_*`、Aliyun/npm/GPG/Maven Central 凭证。
   - 检出 `needs.prepare.outputs.release_sha` 时设置 `persist-credentials: false`，所有辅助脚本仅从 `github.workflow_sha` 钉死的 `.release-workflow` 加载。
   - `scripts/managed-runtime-release.js` 仅用 Node 内置能力完成精确 SemVer 校验（不依赖 `node_modules` / `semver` 包），因此独立干净 runner 无需执行 `pnpm install`。
   - 通过不可变 `artifact_id` 与 `asset_sha256` 作业输出交接产物；`publish` 按精确 `artifact_id` 下载并重新核验 SHA-256 与 `JarLauncher` 后才允许上传。
2. **Aliyun OIDC STS 隔离**：
   - OIDC 角色扮演（`aliyun/configure-aliyun-credentials-action`）仅运行于 `publish`（`environment: production-release`、`github.repository == 'QwenLM/qwen-code'`、`is_dry_run == 'false'`），且位于 `push-release-branch` 成功之后。
   - `publish-managed-runtime-oss` 在私有 `mktemp -d` 中下载经 SHA-256 校验的 `ossutil 1.7.19`，在 `umask 077` 下写入 `.ossutilconfig`，并在调用 Node/上传前**立即将全部 9 个 `ALIBABA_CLOUD_*` / `ALICLOUD_*` / `ALIBABACLOUD_*` 别名从 `GITHUB_ENV` 与当前进程环境中擦除**，退出时经 `EXIT` trap 删除临时目录。后续 `Publish npm packages` 绝不继承 Aliyun 凭证。
   - 上传前缀严格限定为 `releases/qwen-code/${RELEASE_TAG}`（落入 `production-release` RAM 策略白名单前缀 `releases/qwen-code/` 内）。
3. **`CI_BOT_PAT` 最小化**：
   - `Stage Draft GitHub Release` 使用作业级 `github.token`（`contents: write`），因为创建草稿不会触发下游 `release: published` 工作流。
   - `CI_BOT_PAT` 仍仅限定在 `Conditionally push release branch`、`Create GitHub Release and Tag`（必须触发 `finalize-release.yml` 与 `sync-release-to-oss.yml` 的原子 `PATCH draft=false`）与 `Trigger ECS runner qwen update` 三个步骤中。
4. **受信任脚本重钉死**：
   - 凡执行或调用含 `npm` 的步骤（`Build Bundle and Prepare Package`、`Build Standalone Archives`、`Verify Standalone Archives`、`Publish npm packages`）之后，均先执行 `*reset_release_workflow_scripts` + `*checkout_release_workflow_scripts` 从 `github.workflow_sha` 重建 `.release-workflow`，防止目标分支代码污染受信任发布脚本。

### 5. Draft-then-Publish 失败语义、可续跑性与回滚/补发边界

| 失败位置                                                             | 外部副作用                                                                                                                                                                                                                                                                                                                                                                         | 恢复 / 回滚策略                                                                                                                                                                                                                                        |
| -------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `prepare`（`check-managed-agent-gate`）或 `build_managed_runtime`    | 零外部写入（无分支、无 OSS、无 GitHub Release、无 npm）。                                                                                                                                                                                                                                                                                                                          | 修复 `main` 或运行时构建后重跑。                                                                                                                                                                                                                       |
| `verify-archives` 或 `verify-managed-runtime-artifact`               | 仅推送了 `release/v<ver>` 分支（无 OSS、无 GitHub Release、无 npm）。                                                                                                                                                                                                                                                                                                              | 修复后重跑（因未发 npm 且无公开 Release，可安全续跑）。                                                                                                                                                                                                |
| `publish-managed-runtime-oss`（预检字节不一致或上传/HTTPS 校验失败） | 未发 npm、未建 GitHub Release。OSS 上已有完全一致字节时幂等跳过；字节不一致则 fail-closed（`refusing overwrite`）。                                                                                                                                                                                                                                                                | 偶发 OSS 故障可直接 Re-run failed jobs（幂等跳过已传文件）；若报字节不一致则需人工核查，严禁静默覆盖不可变版本坐标。                                                                                                                                   |
| `stage-github-release-draft`（资产上传或草稿 SHA-256 校验失败）      | OSS 已具备校验通过的字节；GitHub Release 仍为不可见草稿（或未创建）；**未发 npm**、未建 tag、未触发 `release: published`。                                                                                                                                                                                                                                                         | Re-run failed jobs：`push-release-branch` 在 `isDraft != false` 时允许续跑，`stage-github-release-draft` 仅清理归属标记（`workflow=release.yml`、`target`、`source`）完全匹配的旧草稿；遇到归属不明或维护者手写草稿则保留并 fail-closed 提示人工确认。 |
| `Publish npm packages`（npm 偶发 5xx）                               | OSS（CLI 第一主通道）已就绪并通过公网校验；GitHub Release 仍为 **Draft**（`isDraft: true`，`push-release-branch` 允许续跑）。                                                                                                                                                                                                                                                      | Re-run failed jobs：自动跳过已发布 npm 包与已存在的同字节 OSS 文件，重建草稿，补齐剩余 npm 包，原子公开草稿并完成双通道校验。                                                                                                                          |
| `Create GitHub Release and Tag` 或 `verify-managed-runtime-channels` | 在调用 `PATCH draft=false` 前，`create-github-release` 会重新核验草稿归属标记、完整资产集（`cli.js`、独立归档、`SHA256SUMS`、运行时 `.jar`/`.sha256`）以及每个资产的 ID、大小与 SHA-256 摘要是否与 npm 前钉死清单完全一致，随后通过单次原子 `PATCH draft=false` 令所有已校验资产同时公开（0 秒缺失窗口）。若公开后公网下载校验失败，`publish` 标红并立即经 `notify_failure` 告警。 | 排查 GitHub Release / OSS 状态；针对历史版本或单通道应急补发，手动通过 `workflow_dispatch` 触发 `.github/workflows/release-managed-runtime.yml`。                                                                                                      |

### 6. 可复现单渠道补发与 P0 / P2 合并衔接边界

- 在 P0、P1、P2 并行实施期间，本变更刻意**不修改**由 P0 负责的 `.github/workflows/release-managed-runtime.yml`。
- **共享可复现构建时间戳**：`commit_release_version` 在创建 `chore(release): v<ver>` 版本提交时保留源提交的提交者时间戳（`GIT_COMMITTER_DATE="$(git show -s --format=%cI HEAD)"`）。由此，`release-managed-runtime.yml`（从 tag 提交的 `%cI` 计算 `BUILD_TIMESTAMP`）与 `release.yml` 的 `build_managed_runtime`（从 `release_sha` 的 `%cI` 计算 `BUILD_TIMESTAMP`）得到完全一致的 `project.build.outputTimestamp`，在 JDK 21 + Maven 3.9.11 下实测两种 profile 产出**逐字节完全一致**的 `qwen-managed-agent-server-<ver>.jar`。因此，无论 OSS 完好而 GitHub 缺失、还是 GitHub 完好而 OSS 缺失，手动单渠道补发都会在完好通道命中 `present` 并仅补传缺失通道，绝不会触发 `refusing overwrite`。
- **合入后精简**：待 P0 与 P1 均合入后，可在后续小 PR 中移除 `.github/workflows/release-managed-runtime.yml` 的 `on: release: types: [published]` 触发器，消除多余的发版后重复构建并保留 `workflow_dispatch` 作为手动单渠道补发与全量验证入口；即使在移除前的过渡期内，自动触发也会因重建出逐字节一致的产物而在双通道命中 `present` 幂等跳过，不会破坏线上制品或误报红灯。

## 验证与验收标准

1. **快速 Maven 出包与验证实测**：在 JDK 21 + Maven 3.9.11 下通过同源 `qwencode-sdk` `clean install`、`managed-agent-server` `-pl '!verification' -Pcentral-release -DskipTests -Dgpg.skip=true clean install`、`verification` 的 `ManagedSurfaceCaptureTest` 与 `surefire:test@artifact-packaging`（`ManagedAgentPackagingIT`）以及 `JarLauncher` manifest 校验。
2. **工作流与脚本静态门禁**：
   - `actionlint`（使用仓库 lint 参数）与 `shellcheck -x` 通过 `.github/scripts/run-release-step.sh` 及 `release.yml` 抽取出的全部 `run:` 块检查。
   - 更新 `.github/workflows/.size-baseline` 后，`/opt/homebrew/bin/bash .github/scripts/check-workflow-size.sh` 与 `node .github/scripts/check-ci-budget.mjs` 通过。
   - 所有修改的 YAML、JS 与 Markdown 文件通过 `prettier --check`。
3. **工作流元测试与单元测试**：
   - 所有解析 `release.yml` 与 `run-release-step.sh` 的既有测试套件全部通过（`release-workflow.test.js`、`release-workflow.handoff.test.js`、`release-workflow.batch0-credentials.test.js`、`release-workflow.reconcile.test.js`、`release-branch-retry.test.js`、`release-fanout-workflows.test.js`、`publish-export-renderer-oss.test.js`、`upload-aliyun-oss-assets.test.js`、`install-script.test.js`、`macos-native-helpers.test.js`、`ai-release-notes-workflow.test.js`、`managed-runtime-release.test.js`、`audio-prebuilds.test.js`、`runtime-archive-cache.test.js`、`package-scripts.test.js`）。
   - 新增 P1 专项测试覆盖：`build_managed_runtime` 最小权限与安全边界、`check-managed-agent-gate` 各分支语义、`verify-managed-runtime-artifact` 完整性拒绝、`publish-managed-runtime-oss` 预检/擦除 STS/公网校验、Draft-then-Publish 草稿清理/资产 SHA-256 校验/原子 `PATCH draft=false`、`verify-managed-runtime-channels` 双通道校验以及 `notify_failure` / `reconcile_failure` 接线。
