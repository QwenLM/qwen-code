# Live Host、VS Code 扩展与 Chrome 扩展发布凭据隔离设计（Batch 4 — Slice 3）

[English](2026-12-30-batch4-live-host-and-extension-isolation.md) | [简体中文](2026-12-30-batch4-live-host-and-extension-isolation.zh-CN.md)

状态：已实现（#19346 Batch 4 Slice 3；承接 #22242 与 #23312；关联 #20564）
日期：2026-12-30

## 问题背景

三条下游分发发布工作流仍存在在发布作业内执行工作区构建，或缺少候选 SHA 锁定与产物 SHA-256 摘要校验的问题：

1. **`.github/workflows/live-host-release.yml`** 在导入 Apple 签名证书与公证密钥的同一个 macOS `build` 作业中执行 `npm test`，在持有 `NPM_TOKEN` 与 `id-token: write` 的 `publish` 作业内直接执行 `actions/checkout`、`pnpm install` 与 6 个工作区构建，且 `publish` 未受 `production-release` 环境门控、未对下载产物做 SHA-256 清单校验。
2. **`.github/workflows/release-vscode-companion.yml`** 在 dry-run 时也会进入 `environment: production-release`，在 `publish` 中检出可变 ref（且带 `issues: write`），并在向 Microsoft Marketplace 与 OpenVSX 上传 VSIX 前未校验候选提交 SHA 与分目标 SHA-256 摘要。
3. **`.github/workflows/release-chrome-extension.yml`** 在换取 Google OAuth token 并上传 `chrome-extension-store.zip` 前，未锁定 `release_sha`，也未校验 `SHA256SUMS` 摘要及文件白名单/非软链。

## 目标与范围边界

### 范围内

- **`.github/workflows/live-host-release.yml`**：
  - 在 `prepare` 锁定不可变 `release_sha`，下游检出均校验 `HEAD == release_sha`。
  - 在 `build` 前拆出只读 `test_live_host`（零 Apple 签名与公证凭据），确保类型检查与单测不运行在持签名证书的 VM 上。
  - 拆出只读托管 `build_qwen_live`（`permissions: contents: read`、零 `NPM_TOKEN`、零 `id-token`），执行依赖安装、6 个工作区链式构建与 `npm pack`，产出 `qwen-live.tgz` 及 `SHA256SUMS` 清单（`qwen-live-npm`）。
  - 保持 `qwen-live-host-macos` 仅含 `sync-live-host-to-oss.yml` 期望的 5 个 macOS 资产，同时通过独立 `qwen-live-host-macos-manifest` 产物传递 `SHA256SUMS`。
  - `publish` 迁入 `environment: production-release`，移除全部 `actions/checkout`、`pnpm install` 与工作区构建；按名称显式下载产物并 fail-closed 校验 macOS 与 `qwen-live` 两套 `SHA256SUMS`（拒绝额外文件与软链），基于 `release_sha` 创建 GitHub Release，使用 `npm publish --ignore-scripts` 发布预打包 tarball。
- **`.github/workflows/release-vscode-companion.yml`**：
  - 在 `prepare` 锁定 `release_sha`，`build` 矩阵严格检出该精确 SHA（`persist-credentials: false`）并附带 `SHA256SUMS-<target>.txt`。
  - 新增只读 `collect-dry-run` 承接 dry-run 聚合上传，使 `publish` 严格受 `is_dry_run == 'false'` 门控且 dry-run 永不进入 `production-release`；移除 `publish` 中的 `actions/checkout` 与 `issues: write`，在触达 `VSCE_PAT`/`OVSX_TOKEN` 前 fail-closed 校验全部 5 个目标的 VSIX 文件名、非软链常规文件与 SHA-256 摘要。
- **`.github/workflows/release-chrome-extension.yml`**：
  - 在 `build` 锁定 `release_sha` 并为 `chrome-extension-store.zip` 生成 `SHA256SUMS` 与 `artifact_sha256`。
  - 在 `publish` 换取 Google OAuth token 前新增 fail-closed 校验（候选 SHA、文件白名单、非软链与 `sha256sum -c`）。
- 新增独立结构化与真实 bash fail-closed 校验测试 `scripts/tests/release-live-host-and-extension-isolation.test.js`，同步更新 `live-host-oss-workflow.test.js`、`browser-use-assets.test.js` 与 `.github/workflows/.size-baseline`。

### 范围外

- Desktop 多平台签名分离（`desktop-release.yml`）：在 #20564 下作为独立切片推进。
- 独立 `preview-release` GitHub Environment、preview 凭据与 preview 阿里云 RAM OIDC 角色的外部配置：在 #23313（`status/ready-for-human`）跟踪。

## 设计决策与依据

1. **独立的 `qwen-live-host-macos-manifest` 保持 `sync-live-host-to-oss.yml` 零改动**：`sync-live-host-to-oss.yml` 直接下载 `qwen-live-host-macos` 上传 OSS，将 `SHA256SUMS` 放入独立清单产物既不污染 OSS 资产目录，又为 `publish` 提供完整 fail-closed 摘要校验。
2. **预打包 `qwen-live.tgz` 将全部工作区构建移出 `publish`**：把 `pnpm install` 与 6 个工作区构建移入只读 `build_qwen_live`，彻底消除持有 `NPM_TOKEN` 与 `id-token: write` 的 `production-release` 作业内的仓库代码执行。
3. **只读 `collect-dry-run` 让 VS Code 扩展 dry-run 永不进入 `production-release`**：既保留 dry-run 聚合产物体验，又避免 dry-run 触达发布环境与审批门控，同时保持既有 `report-failure` / `reconcile-failure` 契约不变。

## 约束与残余风险

- Live Host macOS `build` 仍需在 macOS runner 内由 electron-builder 在打包流程中完成 codesign/notarization；单测与类型检查已隔离至 `test_live_host`，且 `publish` 彻底零仓库构建。
- Preview 与 production 环境拆分待 #23313 完成外部配置后接入。

## 验证计划与验收标准

- `scripts/tests/release-live-host-and-extension-isolation.test.js` 覆盖三条工作流的结构断言及篡改归档、额外文件、软链等真实 bash fail-closed 用例。
- 既有套件（`live-host-oss-workflow.test.js`、`browser-use-assets.test.js`、`release-fanout-workflows.test.js`、`release-concurrency-groups.test.js`、`downstream-release-runners.test.js`、`release-workflow.test.js`、`workflow-size.test.js`）全部通过。
- `actionlint`、`yamllint`、`.github/scripts/check-workflow-size.sh`、`.github/scripts/check-ci-budget.mjs` 与 `.github/scripts/check-reusable-workflow-permissions.test.mjs` 全部通过。
