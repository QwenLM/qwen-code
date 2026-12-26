# SDK 发布构建与发布凭证隔离设计（Batch 4 — Slice 1）

[English](2026-12-24-sdk-release-credential-isolation.md) | [简体中文](2026-12-24-sdk-release-credential-isolation.zh-CN.md)

状态：已实现（#19346 Batch 4 Slice 1；关联 #20564）
日期：2026-12-24

## 问题背景

`.github/workflows/release-sdk.yml`（TypeScript SDK）与 `.github/workflows/release-sdk-python.yml`（Python SDK）此前均为单个单体 job（`release-sdk` 与 `release-sdk-python`），直接运行在 `production-release` 环境中并同时持有 `contents: write`、`id-token: write`、`pull-requests: write`、`issues: write`（TypeScript 还包含 `packages: write`）及 `secrets.CI_BOT_PAT`。该单体 job 在持有生产 npm/PyPI OIDC 签发权限与 `CI_BOT_PAT` 的同一台 runner 上执行 `pnpm install`、`pip install`、`npm run build`、`npm run bundle`、单测与集成测试（含 `OPENAI_API_KEY`）、Docker 沙箱构建和打包流程。

## 目标与范围边界

### 范围内

- 将 `.github/workflows/release-sdk.yml` 与 `.github/workflows/release-sdk-python.yml` 统一拆分为托管 `ubuntu-latest` 上的三个 job：
  - **`build`**：仅声明 `permissions: contents: read`，不进入 `production-release` 环境，不持有 `id-token: write`、`CI_BOT_PAT` 或任何正式发布操作。完成依赖安装、构建、单测/集成测试与打包，输出解析后的候选提交 `release_sha`、版本元数据及 `SHA256SUMS` 摘要（`artifact_sha256`），上传构建产物，并在不进入 `production-release` 环境的前提下完成 dry-run 校验。
  - **`publish`**：声明 `needs: ['build']` 与 `environment: production-release`，仅在 `needs.build.outputs.is_dry_run == 'false'` 时执行，持有最小发布权限（`contents: write`、`id-token: write`、`pull-requests: write`，TypeScript 另含 `packages: write`；不含 `issues: write` 与 `OPENAI_API_KEY`）。校验候选 SHA 与元数据格式，直接检出精确的 `needs.build.outputs.release_sha` 并校验 `HEAD == release_sha`，下载产物后校验文件集合与 `SHA256SUMS` 摘要（`sha256sum -c`，TypeScript 同时执行 `sdk-release-package.mjs validate`），在不运行任何仓库构建/测试/安装命令的前提下直接发布预构建产物，并完成发布分支、GitHub Release 与自动合并 PR 编排。
  - **`report-failure`**：声明 `needs: ['build', 'publish']` 与 `permissions: issues: write`，当非 dry-run 运行中 `build` 或 `publish` 任一失败时使用 `GITHUB_TOKEN` 创建告警 issue。
- 更新既有 SDK 发布元测试（`scripts/tests/release-sdk-workflow.test.js`、`scripts/tests/downstream-release-runners.test.js`、`scripts/tests/release-handoff.test.js`），并新增 Batch 4 契约与行为验证测试（`scripts/tests/release-sdk-credential-isolation.test.js`）。

### 范围外

- 使用独立 GitHub App 替代 `CI_BOT_PAT`，或为 preview 与 production 配置独立 GitHub Environments 与云 IAM 角色：需外部平台配置，继续在 #20564 与 #19346 下推进。
- 拆分 `desktop-release.yml`、`live-host-release.yml` 与 `finalize-release.yml` 中的签名与发布编排：作为 #20564 后续 Batch 4 切片推进。

## 设计决策与依据

1. **`build` 与 `publish` 均保持托管 `ubuntu-latest`**：延续 `downstream-release-runners.test.js` 维护的约定——SDK 构建与 npm/PyPI provenance 发布保持在一次性 GitHub 托管 runner 上，避免引入自托管 release-host，同时通过独立 VM 实现构建与发布凭证边界隔离。
2. **候选 SHA 与产物摘要强绑定**：`build` 一次性解析 `release_sha` 并生成确定性 `SHA256SUMS` 清单，将清单自身的 SHA-256 经 job outputs（`artifact_sha256`）传递；`publish` 直接检出 `release_sha`（不再解析可变分支），校验 `HEAD == release_sha`，确认下载目录不含意外多余文件，校验 `SHA256SUMS` 与 `artifact_sha256` 一致，并对每个产物执行 `sha256sum -c` 后才触达 npm、PyPI 或远端分支。
3. **Dry-run 永不进入 `production-release`**：以 `needs.build.outputs.is_dry_run == 'false'` 门控 `publish`，确保 dry-run 触发在 `build` 内完成完整打包与校验，绝不触发 `production-release` 审批、OIDC 令牌签发或 `CI_BOT_PAT` 读取。
4. **`publish` 内零构建与零生命周期脚本**：TypeScript 发布从 `github.workflow_sha` 拉取 `.github/scripts/sdk-release-package.mjs` 校验 `sdk.tgz`，从已校验压缩包提取 `package/package.json`，以 `npm publish "$tarball" --ignore-scripts --provenance` 发布；Python 发布仅用内联标准库 Python 更新 `packages/sdk-python/pyproject.toml` 并直接将已校验的 `dist` 目录交由 `pypa/gh-action-pypi-publish` 发布。

## 约束与残余风险

- **构建产物信任边界**：由于 `publish` 消费 `build` 产出的压缩包，若 `build` 阶段本身被攻破仍可能影响候选提交的产物字节；但构建 VM 已彻底丧失签发生产 npm/PyPI OIDC 令牌、窃取 `CI_BOT_PAT` 以及直接推送分支/标签/Release 的能力。
- **Preview 与 Production 环境分离**：在 #20564 下完成独立 preview 环境与独立令牌配置前，非 dry-run 的稳定版与 preview/nightly 发布仍共用现有 `production-release` 环境。

## 验证与验收标准

- `scripts/tests/release-sdk-credential-isolation.test.js` 全部通过，覆盖 `build` 只读权限与无发布凭证、`publish` 候选 SHA/摘要绑定与零构建测试执行、`report-failure` 独立权限，以及针对篡改产物与意外多余文件的真实 bash fail-closed 测试。
- 既有测试套件（`scripts/tests/release-sdk-workflow.test.js`、`scripts/tests/downstream-release-runners.test.js`、`scripts/tests/release-handoff.test.js`、`scripts/tests/workflow-size.test.js`）保持通过。
- `.github/scripts/check-workflow-size.sh`、`.github/scripts/check-ci-budget.mjs`、`.github/scripts/check-reusable-workflow-permissions.test.mjs` 与 `actionlint` 在两个修改后的工作流上全部通过。
