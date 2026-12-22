# 发版链路固化 Managed Runtime 清单与纯 TS 发版复用（`release.yml` P3）

[English](2026-12-22-managed-runtime-manifest-pinning.md) | [简体中文](2026-12-22-managed-runtime-manifest-pinning.zh-CN.md)

状态：已实现（P3），2026-12-22。

## 背景与问题

P0（#21667）、P1（#21679 / #21835）与 P2（#21678）已经分别落地了 Schema 不可变门禁、Managed Agent Server JAR 的 Draft-then-Publish 原子发布，以及 CLI 内嵌清单（`packages/cli/src/serve/managed-runtime-manifest.json`）与固化 SHA-256 信任根校验。

但 `.github/workflows/release.yml` 在打包每一次 CLI 发版时仍未写入 `packages/cli/src/serve/managed-runtime-manifest.json`（仍保持 `runtimeVersion: null`、`serverSha256: null`），留下两项关键缺口：

1. **内嵌 SHA-256 信任根在生产发版中尚未激活**：正式发出的 CLI 不含固化 `serverSha256`，首次下载与启动校验仍依赖远端 `.sha256` 文件，而非随 npm/独立安装包一并签发的内嵌摘要。
2. **纯 TypeScript / WebShell 发版仍被迫重建并失效 53 MB Java 运行时**：即便自上一个已发布版本以来未修改任何 Java 代码、协议版本或 Java 构建配方，`release.yml` 仍在 `build_managed_runtime` 中耗费 5–10 分钟重编 Spring Boot JAR、重复上传 53 MB 制品到新 GitHub Release 与 OSS，并导致所有终端用户的本机缓存与 AppCDS 全部失效重来。

## 目标与非目标

### 目标

1. **在每次含 Managed 能力的 CLI 发版中固化 `managed-runtime-manifest.json`**：无论本次运行时 JAR 是全新构建还是复用既往版本，均在 `build-package` 与 `build-archives` 之前将已核验的 `runtimeVersion` 与 `serverSha256` 写入 `packages/cli/src/serve/managed-runtime-manifest.json`，并在构建后严格校验 `packages/cli/dist/` 产物与 `dist/` 代码分割 bundle 均已内嵌精确一致的固化值，否则 fail-closed 中止发布。
2. **纯 TS 发版自动复用已验证的已发布 Managed 运行时**：在 `prepare` 阶段检测全部影响运行时的输入（`packages/managed-agent-server`、`packages/sdk-java/qwencode`、`protocolVersion`、`scripts/managed-runtime-release.js` 以及 `.github/scripts/run-release-step.sh` 的 `build-managed-runtime` 配方）是否与某个符合通道策略的已发布 GitHub Release 逐字节一致，且该版本的 JAR 与 `.sha256` 在 GitHub Releases 与阿里云 OSS 双通道均实时可用且一致；验证通过则跳过 `build_managed_runtime` 及重复的 OSS/GitHub JAR 上传。
3. **复用探测 fail-open 回落全新构建，密码学与双通道校验严格 fail-closed**：`prepare` 中遇到任何候选不匹配、通道等级不足、配方变更或临时网络/API 异常，均干净回落为常规 `build_managed_runtime` 全新构建（绝不阻断发版）；一旦进入 `publish`，所有摘要、ZIP 魔数、bundle 内嵌检查与双通道校验一律严格 fail-closed。
4. **保持 `release/<tag>` 重试续作语义与历史 ref 兼容**：在 `push-release-branch` 之后再写入清单，保证发布分支重试续作的树对比完全确定；若当前 `RELEASE_TAG` 已存在携带 JAR 的 draft（重试续作），拒绝切换为复用模式；不含 `packages/managed-agent-server/pom.xml` 或清单文件的历史 ref 维持向后兼容。

### 非目标

- 不将固化的 `runtimeVersion`/`serverSha256` 提交回 `main` 或 `release/<tag>`（源码仓库继续保持未固化态，便于本地开发与发布分支确定性续作）。
- 不调整 P2（#21678）已落地的 CLI 运行时解析语义与 `--reset-local-storage` 行为。
- 不调整 `release-managed-runtime.yml` 的纯手动应急补发入口（#21835）。
- 不回溯修改历史已发布的 Release（如 `v0.30.8`、`v0.30.9`）。

## 架构与详细设计

### 1. 核心无依赖脚本（`.github/scripts/managed-runtime-manifest.mjs`）

全部 P3 逻辑收口在 `.github/scripts/` 下的单个零外部依赖 Node ESM 脚本中（已由 `release.yml` 受信任 `.release-workflow` 稀疏检出自动覆盖），提供四个子命令：

- `resolve-reuse`：在 `prepare` 中运行（只读、`continue-on-error: true`）。
- `pin-manifest`：在 `publish` 中位于 `push-release-branch` 之后、`build-package` 之前执行。
- `verify-pinned-bundle`：在 `publish` 中位于 `build-package`（及受信任 `.release-workflow` 重检出）之后、`build-archives` 之前执行。
- `verify-reused-channels`：在复用路径的 `publish` 中执行两次——构建前对双通道执行全量流式 JAR SHA-256 与 ZIP 魔数校验（彻底消除 `prepare` 到 `publish` 之间的 TOCTOU 窗口），发布后再复验公共下载通道健康。

### 2. 运行时输入指纹与候选复用准入规则

仅当以下条件**全部成立**时，`RELEASE_SHA` 才允许复用既往 Managed 运行时：

1. 未设置 `force_rebuild_managed_runtime == 'true'`。
2. `RELEASE_SHA` 同时存在 `packages/managed-agent-server/pom.xml` 与 `packages/cli/src/serve/managed-runtime-manifest.json`。
3. `RELEASE_SHA` 上的 `managed-runtime-manifest.json` 满足 `schemaVersion === 1`、`protocolVersion` 为正整数且尚未手动固化（`runtimeVersion === null && serverSha256 === null`，绝不静默覆盖人工提交的固化配置）。
4. 不存在 `tag_name === RELEASE_TAG` 且已附加 `qwen-managed-agent-server-<RELEASE_VERSION>.jar` 或 `.sha256` 的 draft GitHub Release（防止先前已建包并半发布中断的重试流程切回旧版运行时并删掉 draft 中的 JAR）。
5. 候选已发布 GitHub Release `v<V_prev>` 满足全部条件：
   - `draft === false` 且 `tag_name` 为 `v<精确语义版本>`。
   - **通道稳定性上限**：
     - `npm_tag === 'latest'`（稳定版）**仅**允许复用非预发布稳定版（`!prerelease` 且无 `-` 预发布后缀）。
     - `npm_tag === 'preview'` 仅允许复用稳定版或 `-preview` 版本（绝不复用 `-nightly`）。
     - `npm_tag === 'nightly'` 允许复用稳定版、preview 或 nightly。
   - 同时附加 `qwen-managed-agent-server-<V_prev>.jar`（`size > 0`）与 `qwen-managed-agent-server-<V_prev>.jar.sha256`（`0 < size <= 1024`）。
   - 通过无 blob 浅拉取 tag（`git fetch --no-tags --filter=blob:none --depth=1 origin refs/tags/v<V_prev>:refs/tmp/managed-runtime-candidate`）计算的输入指纹与 `RELEASE_SHA` 完全一致，覆盖：
     - `packages/managed-agent-server` 的 `git ls-tree` 树对象 OID（全目录递归 Merkle 哈希），
     - `packages/sdk-java/qwencode` 的 `git ls-tree` 树对象 OID，
     - `packages/cli/src/serve/managed-runtime-manifest.json` 中的 `protocolVersion`，
     - `scripts/managed-runtime-release.js` 的 SHA-256（对照 `.release-workflow/scripts/managed-runtime-release.js`），
     - `.github/scripts/run-release-step.sh` 中 `build-managed-runtime)` 分支体的 SHA-256（对照 `.release-workflow/.github/scripts/run-release-step.sh`）。
   - 实时通道初检确认 GitHub Releases（及 `VERIFY_OSS_CHANNEL=true` 时的阿里云 OSS）返回完全一致的 `<64-hex>  qwen-managed-agent-server-<V_prev>.jar` 校验文件，GitHub 资产带 `digest` 字段时严格匹配，且双通道 `HEAD` 返回 HTTP 200 且 `Content-Length === asset.size`。

按最新优先最多检查 5 个带 JAR 资产的合格候选版本。纯 TS 复用版本本身不重复挂载 JAR，会被天然跳过而不产生链式回溯。任何不匹配或临时异常均输出空结果，自动回落为 `build_managed_runtime` 全新构建。

### 3. `.github/workflows/release.yml` 编排流程

1. **`workflow_dispatch.inputs`**：新增可选布尔输入 `force_rebuild_managed_runtime`（默认 `false`），供维护者在输入未变时强制触发全新 Java 构建。
2. **`prepare`**：在 `Get the version` 之后运行 `Resolve reusable Managed runtime`（`continue-on-error: true`，仅只读 `GITHUB_TOKEN`，零密钥），输出 `managed_runtime_reuse_version`、`managed_runtime_reuse_sha256`、`managed_runtime_reuse_size`。
3. **`build_managed_runtime`**：新增 `if: "${{ needs.prepare.outputs.managed_runtime_reuse_version == '' }}"`。被复用跳过时，`publish` 门禁仅在三项复用输出（`version`、`sha256`、`size`）全部非空时才放行 `needs.build_managed_runtime.result == 'skipped'`。
4. **`publish` 执行顺序**：
   - `Prepare release branch` → `Conditionally push release branch`（保持 `release/<tag>` 树对重试续作完全确定）。
   - 音频预构建产物与签名 macOS 原生辅助工具。
   - **全新构建路径**（`needs.build_managed_runtime.outputs.has_runtime == 'true'`）：`Download Managed runtime artifact`（按不可变 `artifact_id`）→ `Verify Managed runtime artifact`（校验 SHA-256、`.sha256` 与 `JarLauncher`）。
   - **复用路径**（`needs.prepare.outputs.managed_runtime_reuse_version != ''`）：`Verify reused Managed runtime channels (pre-build)` 对 GitHub Releases 与阿里云 OSS（官方仓启用 `VERIFY_OSS_CHANNEL=true`）执行实流式 JAR 校验，核对 ZIP 魔数 `504b0304`、精确字节数、精确 SHA-256 及 `.sha256` 文件内容。
   - **`Pin Managed runtime manifest`**（双路径共用）：将已核验的 `runtimeVersion` 与 `serverSha256` 写入 `packages/cli/src/serve/managed-runtime-manifest.json`（保留 `schemaVersion` 与 `protocolVersion`）；若文件已存在冲突的非空固化值则 fail-closed 报错，历史预 P2 ref 缺失该文件时无副作用跳过。
   - **`Build Bundle and Prepare Package`**（`build-package`）：编译 `packages/cli/dist/` 并打包内嵌固化清单的 `dist/`。
   - `*reset_release_workflow_scripts` + `*checkout_release_workflow_scripts`（沿用现有受信任脚本重检出）。
   - **`Verify pinned Managed runtime manifest`**：校验 `packages/cli/dist/src/serve/managed-runtime-manifest.json` 与 `dist/` 代码分割 JS chunk 均内嵌精确的 `runtimeVersion`、`serverSha256` 与 `protocolVersion`，且不存在任何残留未固化 `runtimeVersion:null,serverSha256:null` 的 bundle chunk。
   - `Build Standalone Archives` → `Verify Standalone Archives`（独立安装包直接继承已验证的固化 `dist/`）。
   - `Publish export renderer to Aliyun OSS`。
   - `Authenticate to Aliyun via OIDC for Managed runtime` + `Publish Managed runtime to Aliyun OSS`（仅全新构建且非 dry-run 执行）。
   - `Stage Draft GitHub Release`（仅全新构建路径 `HAS_MANAGED_RUNTIME='true'` 挂载 JAR；复用路径不再重复挂载 53 MB 资产）→ `Publish npm packages` → `Create GitHub Release and Tag`。
   - **`Verify Managed runtime public download channels`**：全新构建路径沿用 `managed-runtime-release.js` 对 `RELEASE_TAG` 的本地对照校验；复用路径调用 `managed-runtime-manifest.mjs verify-reused-channels` 复验 `v<REUSE_VERSION>`。

## 约束、安全性与风险

- **固化 SHA-256 禁用回退（P2 不变量）**：由于 P2 在 `serverSha256` 固化时严格禁用兼容缓存回退，npm 发布前必须确保 GitHub Releases 与阿里云 OSS 双通道均可提供精确字节。全新构建由 P1 Draft-then-Publish 保证，复用路径由 P3 构建前实流式双通道校验保证。
- **`prepare` 与 `build_managed_runtime` 零高危凭据**：`resolve-reuse` 仅用只读 `github.token` 与公开 HTTPS；OIDC/STS 仍严格收敛在 `publish`，且纯 TS 复用发版完全跳过 Managed runtime 的 OIDC 认证与上传。
- **Workflow 体积棘轮**：核心逻辑下沉至 `.github/scripts/managed-runtime-manifest.mjs` 与 `.github/scripts/run-release-step.sh`，使 `.github/workflows/release.yml` 保持在 `.github/workflows/.size-baseline` 预算内。
- **冷启动与回落安全**：P3 合入后的首次发版（或任何修改了 Java / 构建配方 / 协议版本的发版）自然无匹配候选，自动执行全新构建并固化新生成的 `runtimeVersion` 与 `serverSha256`。

## 验证计划与验收标准

1. **单元与行为测试（`scripts/tests/managed-runtime-manifest.test.js`）**：
   - `isCandidateVersionAllowedForChannel` 覆盖 `latest`、`preview`、`nightly` 与非法通道矩阵。
   - `computeManagedRuntimeInputKey` 验证无关 TS/`package.json`/无关 shell 改动保持指纹不变，改动 `packages/managed-agent-server`、`packages/sdk-java/qwencode`、`protocolVersion`、`scripts/managed-runtime-release.js` 或 `build-managed-runtime)` 配方立即失效。
   - 基于真实本地临时 Git 仓库与本地回环双通道 HTTP 服务测试 `resolveReusableManagedRuntime`：选中最新匹配已发布版本、跳过无 JAR 的纯 TS 版本与低稳定性通道、存在带 JAR 的 `RELEASE_TAG` draft 时拒绝复用、拒绝篡改 `.sha256` / `Content-Length` / `digest` / 已手动固化清单、遵守 `forceRebuild`、API 异常时 fail-open 返回空。
   - 测试 `verifyReusedRuntimeChannels` 流式模式：校验真实 ZIP JAR 字节与 SHA-256，拒绝同长度篡改字节、非 ZIP 魔数、错误 `.sha256`、非 HTTPS URL，并在限定时间窗内重试瞬时 404。
   - 测试 `pinManagedRuntimeManifest` 与 `verifyPinnedManagedRuntimeBundle`：保留 `protocolVersion` 写入固化值、同值幂等、冲突手工固化 fail-closed、缺失清单兼容跳过，以及检出缺失/错配 `dist` 清单和未固化/错配的 `dist/chunks/*.js`。
2. **Workflow 元测试**：更新并通过 `scripts/tests/release-workflow.managed-runtime.test.js`、`scripts/tests/release-workflow.handoff.test.js` 及全部引用 `release.yml` / `run-release-step.sh` 的 `scripts/tests/` 套件。
3. **静态与工作流门禁**：通过 `actionlint`、`shellcheck -x`、`.github/scripts/check-workflow-size.sh`、`node .github/scripts/check-ci-budget.mjs`、`prettier --check`、`eslint` 与 `oxlint`。
4. **本地真实环境端到端实测**：在真实工作区执行 `pin-manifest` + 真实 `npm run build` + `DEV=true npm run bundle` + `verify-pinned-bundle`，并调用编译产物的 `resolveManagedLocalRuntime` 验证固化 SHA-256 生效，测试后还原未固化源码状态。
