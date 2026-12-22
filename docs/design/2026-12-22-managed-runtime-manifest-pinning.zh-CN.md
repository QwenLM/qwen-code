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
2. **纯 TS 发版自动复用已验证的已发布 Managed 运行时**：在 `prepare` 阶段检测全部影响运行时的输入（`packages/managed-agent-server`、`packages/sdk-java/qwencode`、`protocolVersion`、`scripts/managed-runtime-release.js` 以及 `.github/scripts/run-release-step.sh` 的 `build-managed-runtime` 配方）是否与某个符合通道策略的已发布 GitHub Release 发布正文中记录的目标指纹一致，且该版本的 JAR 与 `.sha256` 在 GitHub Releases 与阿里云 OSS 双通道均实时可用且一致；验证通过则跳过 `build_managed_runtime` 及重复的 OSS/GitHub JAR 上传。
3. **复用探测 fail-open 回落全新构建，密码学与双通道校验严格 fail-closed**：`prepare` 中遇到任何候选不匹配、通道等级不足、配方变更或临时网络/API 异常，均干净回落为常规 `build_managed_runtime` 全新构建。源码中人工提交的非空固化值绝不覆盖：探测阶段跳过复用，全新构建发版在 `build-managed-runtime` 阶段 Maven 运行前明确报错 fail-fast，直到人工固化被撤销。一旦进入 `publish`，所有摘要、ZIP 魔数、CLI 体积上限、bundle 内嵌检查、draft 冲突守卫与双通道校验一律严格 fail-closed。
4. **保持 `release/<tag>` 重试续作语义与历史 ref 兼容**：在 `push-release-branch` 之后再写入清单，保证发布分支重试续作的树对比完全确定；复用运行时期间拒绝删除或替换已携带当版 JAR 的 draft；不含 `packages/managed-agent-server/pom.xml` 或清单文件的历史 ref 维持向后兼容。

### 非目标

- 不将固化的 `runtimeVersion`/`serverSha256` 提交回 `main` 或 `release/<tag>`（源码仓库继续保持未固化态，便于本地开发与发布分支确定性续作）。
- 不调整 P2（#21678）已落地的 CLI 运行时解析语义与 `--reset-local-storage` 行为。
- 不调整 `release-managed-runtime.yml` 的纯手动应急补发入口（#21835）。
- 不回溯修改历史已发布的 Release（如 `v0.30.8`、`v0.30.9`）。

## 架构与详细设计

### 1. 核心无依赖脚本（`.github/scripts/managed-runtime-manifest.mjs`）

全部 P3 逻辑收口在 `.github/scripts/` 下的单个零外部依赖 Node ESM 脚本中（已由 `release.yml` 受信任 `.release-workflow` 稀疏检出自动覆盖），提供九个子命令：

- `resolve-reuse`：在 `prepare` 中运行（只读、`continue-on-error: true`），输出 `managed_runtime_reuse_version`、`managed_runtime_reuse_sha256`、`managed_runtime_reuse_size` 与 `managed_runtime_reuse_input_key`。
- `assert-unpinned`：在 `build-managed-runtime` 开头、Maven 运行前拒绝源码中的人工固化清单，实现 fail-fast。
- `compute-input-key`：在 `build-managed-runtime` 暂存完成后记录真实构建期输入指纹（`managed_runtime_input_key`）。
- `pin-manifest`：在 `publish` 中位于 `push-release-branch` 之后、`build-package` 之前执行；全新构建与复用双路径均先使用 `publish` 任务的 `contents: write` token 执行权威草稿 pin 一致性检查。
- `check-draft-pin`：在 `stage-github-release-draft` 删除任何工作流自有草稿前执行，与 `pin-manifest` 共用 `assertDraftsCompatibleWithRuntimePin`，确保全新或复用续跑均不会静默切换或漂移先前暂存的 pin。
- `pin-marker`：通过 `buildRuntimePinMarker` 构造 `<!-- qwen-managed-runtime-pin: ... -->` 的单一事实源，供 `stage-github-release-draft` 与 `create-github-release` 统一调用。
- `max-jar-bytes`：输出 `MAX_INSTALLABLE_JAR_BYTES`（`268435456`），确保 `build-managed-runtime` 与 `verify-managed-runtime-artifact` 的 shell 体积上限检查与 JS 常量保持同步。
- `verify-pinned-bundle`：在 `publish` 中位于 `build-package`（及受信任 `.release-workflow` 重检出）之后、`build-archives` 之前执行。
- `verify-reused-channels`：在复用路径的 `publish` 中执行两次（构建前与发布后），均在双通道启用全量流式 JAR SHA-256 与 ZIP 魔数校验（`STREAM_JAR=true`）。

### 2. 运行时输入指纹与候选复用准入规则

仅当以下条件**全部成立**时，`RELEASE_SHA` 才允许复用既往 Managed 运行时：

1. 未设置 `force_rebuild_managed_runtime == 'true'`。
2. `RELEASE_SHA` 同时存在 `packages/managed-agent-server/pom.xml` 与 `packages/cli/src/serve/managed-runtime-manifest.json`。
3. `RELEASE_SHA` 上的 `managed-runtime-manifest.json` 满足 `schemaVersion === 1`、`protocolVersion` 为正整数且尚未手动固化（`runtimeVersion === null && serverSha256 === null`）。源码中人工提交的固化值绝不覆盖：探测阶段跳过复用，`build-managed-runtime` 在 Maven 运行前执行 `assert-unpinned` 明确报错 fail-fast，避免耗费一次 Java 构建后才在发布阶段失败。
4. `RELEASE_TAG` 的既有 draft GitHub Release 与本次运行的 runtime pin 无冲突。由于 GitHub 对只读 token 隐藏 draft，`prepare` 阶段的草稿检查仅为尽力而为（当可见草稿携带当版 JAR/校验文件或非法/全新构建 pin 时跳过复用；当可见草稿已记录复用 pin 时锁定探测结果至精确的 `(version, jar-sha256)`）。权威守卫在具备 `contents: write` 的 `publish` 阶段对**全新构建与复用双路径**同时生效——既在 `pin-manifest`（`build-package`/OSS/npm 之前），也在 `stage-github-release-draft` 发出 `DELETE` 之前：
   - 草稿正文存在任何畸形或重复的 `<!-- qwen-managed-runtime-pin: ... -->` 注释时一律 fail-closed 保留草稿。
   - 既有草稿 pin marker 记录的 `(version, jar-sha256)` 与本次运行不同时（包括复用续跑选到其他候选、复用与全新构建互相切换，或强刷重建产出字节不同的 SHA-256），一律 fail-closed 保留草稿，防止已发布 npm 包与 GitHub/独立归档分裂。
   - 既有草稿携带当版 JAR 或 `.sha256` 资产但缺乏与本次全新构建匹配的已核验 SHA-256（或复用路径遇到任意当版运行时资产）时，一律 fail-closed 保留草稿且绝不发出 `DELETE`。
5. 候选已发布 GitHub Release `v<V_prev>` 满足全部条件：
   - `draft === false` 且 `tag_name` 为 `v<精确语义版本>`。
   - **通道稳定性上限**（显式预发布前缀白名单）：
     - `npm_tag === 'latest'`（稳定版）**仅**允许复用非预发布稳定版（`!prerelease` 且无 `-` 预发布后缀）。
     - `npm_tag === 'preview'` 仅允许复用稳定版或显式 `-preview` / `-preview.*` 版本（绝不复用 `-nightly` 或 `-x-preview.1`、`-rc.1` 等任意预发布后缀）。
     - `npm_tag === 'nightly'` 仅允许复用稳定版、显式 `-preview` / `-preview.*` 或显式 `-nightly` / `-nightly.*` 版本（绝不复用 `-rc.1`、`-beta.2` 等任意预发布后缀）。
   - 同时附加 `qwen-managed-agent-server-<V_prev>.jar`（`0 < size <= 268,435,456` 字节，与 CLI 的 256 MiB 下载上限一致）与 `qwen-managed-agent-server-<V_prev>.jar.sha256`（`0 < size <= 1024`）。
   - 发布正文（release body）包含且仅包含一条记录真实构建来源的固化标记：
     `<!-- qwen-managed-runtime-pin: version=<candidateVersion> input-key=<64-hex> jar-sha256=<64-hex> -->`
     其中：
     - `input-key` 与目标指纹完全一致，目标指纹由 `RELEASE_SHA` 的 `packages/managed-agent-server` 与 `packages/sdk-java/qwencode` `git ls-tree` 树对象 OID、`protocolVersion`、`scripts/managed-runtime-release.js` 的 SHA-256，以及 `.github/scripts/run-release-step.sh` 中 `build-managed-runtime)` 分支体的 SHA-256（取实际由 `github.workflow_sha` 检出的 `.release-workflow` 脚本）计算得到；
     - `jar-sha256` 与已发布 `.sha256` 文件内容一致。
       标记缺失、格式错误、重复或不匹配均跳过候选走全新构建；绝不使用候选 tag 自身源码树中的脚本推断其 JAR 是如何构建的。经 `release-managed-runtime.yml`（使用 `-Pcentral-release,managed-local-aot` 且不写该标记）手动补发的 Release 因此会被跳过。
   - 实时通道初检确认 GitHub Releases（及 `VERIFY_OSS_CHANNEL=true` 时的阿里云 OSS）返回完全一致的 `<64-hex>  qwen-managed-agent-server-<V_prev>.jar` 校验文件，GitHub 资产带 `digest` 字段时严格匹配，且双通道 `HEAD` 返回 HTTP 200 且 `Content-Length === asset.size`。

按最新优先最多检查 5 个带 JAR 资产的合格候选版本。纯 TS 复用版本本身不重复挂载 JAR，会被天然跳过而不产生链式回溯。任何不匹配或临时异常均输出空结果，自动回落为 `build_managed_runtime` 全新构建。复用流式校验在限定等待预算内重试瞬时 HTTP 404/429/5xx、网络异常及响应体中途断流，而大小、ZIP 魔数与 SHA-256 不符均立即失败。

### 3. `.github/workflows/release.yml` 编排流程

1. **`workflow_dispatch.inputs`**：新增可选布尔输入 `force_rebuild_managed_runtime`（默认 `false`），供维护者在输入未变时强制触发全新 Java 构建。
2. **`prepare`**：在 `Get the version` 之后运行 `Resolve reusable Managed runtime`（`continue-on-error: true`，仅只读 `GITHUB_TOKEN`，零密钥），输出 `managed_runtime_reuse_version`、`managed_runtime_reuse_sha256`、`managed_runtime_reuse_size` 与 `managed_runtime_reuse_input_key`。
3. **`build_managed_runtime`**：新增 `if: "${{ needs.prepare.outputs.managed_runtime_reuse_version == '' }}"`。该任务在 Maven 运行前通过 `assert-unpinned` 拒绝人工固化源码清单，经 `managed-runtime-manifest.mjs max-jar-bytes` 强制 256 MiB 暂存 JAR 体积上限，输出 `asset_size`，通过 `compute-input-key` 计算并输出真实构建期 `input_key`，并将 `asset_size`/`input_key` 暴露为任务输出。被复用跳过时，`publish` 门禁仅在四项复用输出（`version`、`sha256`、`size`、`input_key`）全部非空时才放行 `needs.build_managed_runtime.result == 'skipped'`。
4. **`publish` 执行顺序**：
   - `Prepare release branch` → `Conditionally push release branch`（保持 `release/<tag>` 树对重试续作完全确定）。
   - 音频预构建产物与签名 macOS 原生辅助工具。
   - **全新构建路径**（`needs.build_managed_runtime.outputs.has_runtime == 'true'`）：`Download Managed runtime artifact`（按不可变 `artifact_id`）→ `Verify Managed runtime artifact`（校验 SHA-256、`.sha256`、源自 `max-jar-bytes` 的 256 MiB 体积上限与 `JarLauncher`）。
   - **复用路径**（`needs.prepare.outputs.managed_runtime_reuse_version != ''`）：`Verify reused Managed runtime channels (pre-build)` 对 GitHub Releases 与阿里云 OSS（官方仓启用 `VERIFY_OSS_CHANNEL=true`）执行实流式 JAR 校验，核对 ZIP 魔数 `504b0304`、精确字节数（≤256 MiB）、精确 SHA-256 及 `.sha256` 文件内容；校验和与 JAR 流的中途断流按瞬时网络错误重试，完整性不符立即失败。
   - **`Pin Managed runtime manifest`**（双路径共用）：接收具备写权限的 `GITHUB_TOKEN`、`RELEASE_TAG`、`RELEASE_VERSION`、`REUSE_RUNTIME_VERSION`、`RUNTIME_VERSION`、`RUNTIME_SHA256` 与 `RUNTIME_SIZE`。在**全新构建与复用双路径**上均先调用 `assertNoDraftRuntimeConflict`（`assertDraftsCompatibleWithRuntimePin`）检查既有草稿，凡发现草稿锁定了不同的 `(version, sha256)` 或携带未核验/冲突的当版运行时资产，均在构建包、上传 OSS 与发 npm 前中止且不删除草稿；随后校验 `runtimeVersion`、`serverSha256` 与 `assetSize <= 256 MiB`，将固化值写入 `packages/cli/src/serve/managed-runtime-manifest.json`（保留 `schemaVersion` 与 `protocolVersion`）；冲突 fail-closed，历史预 P2 ref 缺失清单时无副作用跳过。
   - **`Build Bundle and Prepare Package`**（`build-package`）：编译 `packages/cli/dist/` 并打包内嵌固化清单的 `dist/`。
   - `*reset_release_workflow_scripts` + `*checkout_release_workflow_scripts`（沿用现有受信任脚本重检出）。
   - **`Verify pinned Managed runtime manifest`**：校验 `packages/cli/dist/src/serve/managed-runtime-manifest.json` 与 `dist/` 代码分割 JS chunk 均内嵌精确的 `runtimeVersion`、`serverSha256` 与 `protocolVersion`，且不存在任何残留未固化 `runtimeVersion:null,serverSha256:null` 的 bundle chunk。bundle 匹配正则依赖 esbuild 压缩产物连续键顺序，已在代码与测试夹具中注明。
   - `Build Standalone Archives` → `Verify Standalone Archives`（独立安装包直接继承已验证的固化 `dist/`）。
   - `Publish export renderer to Aliyun OSS`。
   - `Authenticate to Aliyun via OIDC for Managed runtime` + `Publish Managed runtime to Aliyun OSS`（仅全新构建且非 dry-run 执行）。
   - `Stage Draft GitHub Release`（仅全新构建路径 `HAS_MANAGED_RUNTIME='true'` 挂载 JAR；复用路径不再重复挂载 53 MB 资产）：在删除任何陈旧工作流自有 draft 之前，通过 `managed-runtime-manifest.mjs check-draft-pin` 核对既有草稿列表，确保无论是复用还是全新续跑都不会删除与当前 pin 或已暂存 JAR 不一致的草稿；当源码存在清单且为**全新构建或复用**运行时，经 `managed-runtime-manifest.mjs pin-marker` 生成 `<!-- qwen-managed-runtime-pin: version=... input-key=... jar-sha256=... -->`，追加到草稿发布说明并在暂存草稿上校验。→ `Publish npm packages` → `Create GitHub Release and Tag` 在 `PATCH draft=false` 前经 `pin-marker` 重新生成并核对与 `MANAGED_RUNTIME_INPUT_KEY`、`MANAGED_RUNTIME_SHA256` 匹配的精确固化标记。
   - **`Verify Managed runtime public download channels`**：全新构建路径沿用 `managed-runtime-release.js` 对 `RELEASE_TAG` 的本地对照校验；复用路径调用 `managed-runtime-manifest.mjs verify-reused-channels` 并启用 `STREAM_JAR=true` 复验 `v<REUSE_VERSION>`。

## 约束、安全性与风险

- **固化 SHA-256 禁用回退（P2 不变量）**：由于 P2 在 `serverSha256` 固化时严格禁用兼容缓存回退，npm 发布前必须确保 GitHub Releases 与阿里云 OSS 双通道均可提供精确字节。全新构建由 P1 Draft-then-Publish 保证，复用路径由 P3 构建前实流式双通道校验保证。
- **CLI 体积上限对齐**：发版校验在固化前对全新构建与复用路径均强制与 CLI 下载器一致的 256 MiB（`268,435,456` 字节）上限，刚好达到上限允许、超出 1 字节即 fail-closed 拒绝。
- **记录真实构建来源而非凭 tag 推算**：输入指纹由实际检出的 `release_sha` 源码树与来自 `github.workflow_sha` 的真实 `.release-workflow` 脚本计算，并与 JAR SHA-256 一起记录在已发布 Release 正文的固化标记中；复用时绝不通过候选 tag 自身脚本推断来源，标记缺失或不匹配（包括经 `release-managed-runtime.yml` 使用 `managed-local-aot` 手动补发的 JAR）均回落全新构建。
- **draft 可见性与续作安全**：`prepare` 使用无法列出 draft 的只读 token，因此草稿 pin 一致性保护在具备 `contents: write` 的 `publish` 阶段对全新构建与复用双路径权威执行（固化前与删除草稿前各一道）；凡发现冲突草稿（包括复用切换候选或全新重编 SHA-256 漂移）均保留不删并中止发版，防止已发布 npm 包与 GitHub/独立归档分裂。
- **`prepare` 与 `build_managed_runtime` 零高危凭据**：`resolve-reuse` 仅用只读 `github.token` 与公开 HTTPS；OIDC/STS 仍严格收敛在 `publish`，且纯 TS 复用发版完全跳过 Managed runtime 的 OIDC 认证与上传。
- **Workflow 体积棘轮**：核心逻辑下沉至 `.github/scripts/managed-runtime-manifest.mjs` 与 `.github/scripts/run-release-step.sh`，使 `.github/workflows/release.yml` 保持在 `.github/workflows/.size-baseline` 基线内。
- **冷启动与回落安全**：P3 合入后的首次发版（或任何修改了 Java / 构建配方 / 协议版本的发版）自然无匹配候选，自动执行全新构建、固化新生成的 `runtimeVersion` 与 `serverSha256` 并记录本次输入指纹标记。
- **手动固化策略**：源码 `managed-runtime-manifest.json` 中人工提交的非空固化值绝不覆盖；自动发版在 `build-managed-runtime` 阶段 fail-fast 明确报错，维护者必须先显式撤销手动固化后才能执行常规发版。

## 验证计划与验收标准

1. **单元与行为测试（`scripts/tests/managed-runtime-manifest.test.js`、`scripts/tests/managed-runtime-manifest.fixes.test.js`、`scripts/tests/managed-runtime-manifest.resume.test.js`）**：
   - `isCandidateVersionAllowedForChannel` 覆盖 `latest`、`preview`、`nightly`、任意预发布后缀（`-x-preview.1`、`-rc.1`、`-beta.2`）与非法通道矩阵。
   - `computeManagedRuntimeInputKey` 验证无关 TS/`package.json`/无关 shell 改动保持指纹不变，改动 `packages/managed-agent-server`、`packages/sdk-java/qwencode`、`protocolVersion`、`scripts/managed-runtime-release.js` 或 `build-managed-runtime)` 配方立即失效。
   - `buildRuntimePinMarker` / `inspectRuntimePinMarker` / `parseRuntimePinMarker` 严格单测（忽略普通散文提及；重复、畸形、版本不符标记均拒绝）。
   - 基于真实本地临时 Git 仓库测试 `resolveReusableManagedRuntime`：候选发布正文标记的 `input-key` 与目标一致且 `jar-sha256` 与 `.sha256` 一致方选中最新版本，草稿可见时锁定既有复用草稿 pin，自动跳过无 JAR 纯 TS 版本、低稳定性通道、缺失/错配标记、超限候选及篡改 `.sha256`/`digest`；当前 `RELEASE_TAG` 存在带 JAR 的 draft 时拒绝复用；遵守 `forceRebuild`；API HTTP 500、非数组及非法 JSON 响应均 cleanly fail-open 返回空。
   - `verifyReusedRuntimeChannels` 流式与 HEAD 模式：校验真实 ZIP JAR 字节、SHA-256 与 `.sha256`，覆盖 256 MiB 刚好允许与 256 MiB + 1 字节拒绝；拒绝同长度篡改字节、非 ZIP 魔数（`waitSeconds: 30` 下不重试）、流/HEAD 大小不符、`Content-Length` 不符与非 HTTPS/带凭据 URL；对瞬时 404 及校验和/JAR 流中途断流进行重试，而完整性错误不重试。
   - `assertDraftsCompatibleWithRuntimePin` / `assertNoDraftRuntimeConflict` / `assertUnpinnedRuntimeManifest`：验证全新、复用及无标记旧草稿的跨续跑权威 pin 一致性检查、token 要求、API 错误处理与手工源码固化拒绝。
   - `pinManagedRuntimeManifest` 与 `verifyPinnedManagedRuntimeBundle`：保留 `protocolVersion` 写入固化值、同值幂等、强制 256 MiB 体积边界、冲突手工固化 fail-closed、缺失清单兼容跳过，并检出缺失/错配 `dist` 清单、bundle 缺失固化字面量、空 bundle 目录及未固化/错配 `dist/chunks/*.js`（兼容带引号键名）。
2. **Workflow 元测试与行为测试**：更新并通过 `scripts/tests/release-workflow.managed-runtime.test.js`、`scripts/tests/release-workflow.managed-runtime-pinning.test.js`（手工固化在 Maven 前 fail-fast、输入指纹/体积输出、复用模式下保留带 JAR 草稿且不发出 DELETE、draft 固化标记写入/校验）、`scripts/tests/release-workflow.managed-runtime-resume.test.js`（复用与全新构建续跑 pin 一致性、`FORCE_REBUILD_MANAGED_RUNTIME` spawn 贯通及构建/校验双处 `max-jar-bytes` 动态边界）、`scripts/tests/release-workflow.handoff.test.js` 及全部引用 `release.yml` / `run-release-step.sh` 的其余 `scripts/tests/` 套件。
3. **静态与工作流门禁**：通过 `actionlint`、`shellcheck -x`、`.github/scripts/check-workflow-size.sh`、`node .github/scripts/check-ci-budget.mjs`、`prettier --check`、`eslint` 与 `oxlint`。
4. **本地真实环境端到端实测**：在真实工作区执行 `pin-manifest` + 真实 `npm run build` + `DEV=true npm run bundle` + `verify-pinned-bundle`，并调用编译产物的 `resolveManagedLocalRuntime` 验证固化 SHA-256 生效，测试后还原未固化源码状态。
