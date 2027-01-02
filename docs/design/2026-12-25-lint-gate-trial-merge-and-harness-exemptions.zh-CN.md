# 感知 Trial Merge 的 Lint 门禁新鲜度检查与 `harness`/`qwen` 测试规模豁免

[English](2026-12-25-lint-gate-trial-merge-and-harness-exemptions.md) | [简体中文](2026-12-25-lint-gate-trial-merge-and-harness-exemptions.zh-CN.md)

**状态：** 已在 PR 中实现  
**日期：** 2026-12-25

## 问题背景

`Lint & Static` 中有两类门禁误伤，经常导致正常 PR 被迫反复合并 `main`、重跑整套 CI 矩阵或人工补打豁免标签：

1. **Trial Merge 后 Lint 门禁新鲜度检查仍误报过期。** 自
   [2026-12-14-pr-ci-trial-merge-base.zh-CN.md](2026-12-14-pr-ci-trial-merge-base.zh-CN.md)
   落地以来，`lint_and_static` 在 checkout 之后会立即执行
   `Merge latest base branch into checkout`（`.github/scripts/ci/merge-base-tip.sh`），
   在 `Install dependencies`、`Run ESLint` 和 `Run Prettier` 之前，把 `head.sha` 与
   `classify_pr` 锁定的基线尖端提交做一次确定性的三方合并。但
   `Check lint gate freshness`（`.github/scripts/check-lint-gate-freshness.mjs`）
   仍然只拿未合并的 `head.sha` 去比对全部 10 个 `GATE_FILES`。只要 `main` 往
   `eslint.config.js` 里加一条局部路径配置（例如 `2abd0016292a` 仅为
   `managed-agent-server` 增加一条 glob），即使工作区已经通过 trial merge 拿到了最新
   `eslint.config.js`，全仓在途 PR 依然会在这里红灯，连带跳过并拖红后续测试分片，迫使作者手动合并
   `main` 并重跑全部 CI。
2. **`packages/harness` 与 `packages/qwen` 被测试增长和单测文件行数门禁误拦。**
   `.github/scripts/check-test-growth.mjs`（2,000 行告警 / 4,000 行阻断）和
   `.github/scripts/check-test-file-size.mjs`（1,000 行告警 / 2,500 行阻断）会统计
   `packages/` 下的所有包，但：
   - `packages/harness` 是上游仓库的同步镜像，本仓既禁止直接修改
     （`check-harness-direct-edits.mjs`），也不会在 CI 中运行其单测。每次上游同步
     （如 `#22141` 净增 `+35,818` 行测试）必然撞上 4,000 行硬上限，只能手动补打
     `large-test-approved` 标签后重跑。
   - `packages/qwen` 正在独立的 `Harness CI` 体系下快速搭建，且已被
     `scripts/ts-file-size-ratchet.mjs` 与 `scripts/check-folder-shape.mjs` 排除在外。

## 目标

1. 让 `check-lint-gate-freshness.mjs` 对所有工作区门禁文件感知 trial merge 后的基线尖端提交，
   使已经包含最新 `main` lint 配置的 checkout 直接通过，无需手动合并或重跑整套 CI。
2. 保持 `.github/workflows/ci.yml` 始终相对 `head.sha` 校验（绝不被 trial merge 放行），
   因为 GitHub Actions 在 runner 启动前就已从 `head.sha` 加载并固定了 workflow 定义。
3. 在 `check-test-growth.mjs` 与 `check-test-file-size.mjs` 中豁免 `packages/harness` 与
   `packages/qwen`，同时保持其他所有包的检查规则完全不变。

## 范围边界

范围内：

- `.github/scripts/check-lint-gate-freshness.mjs` 与
  `.github/scripts/check-lint-gate-freshness.test.mjs`
- `.github/scripts/check-test-growth.mjs` 与
  `.github/scripts/check-test-growth.test.mjs`
- `.github/scripts/check-test-file-size.mjs` 与
  `.github/scripts/check-test-file-size.test.mjs`

范围外：

- 不修改 `.github/workflows/ci.yml`（直接从 git `HEAD` 识别 trial merge，既避免 workflow
  变更波及全仓，又让已在途的 PR 立即生效）。
- 不修改 `GATE_FILES`、`CI_PLUMBING_STEPS` 或现有的 `ci.yml` 切片收窄逻辑。
- 不修改 `check-harness-direct-edits.mjs` 或生产代码文件行数门禁（后者本来就未包含
  `packages/harness` 和 `packages/qwen`）。

## 方案设计

### 1. 直接从 git `HEAD` 识别 CI trial merge

在 `.github/scripts/check-lint-gate-freshness.mjs` 新增 `detectTrialMergeBaseTip(headSha)`：

- 执行 `git log -1 --format=%H%n%P%n%s HEAD`。
- 当且仅当同时满足以下条件时返回 `parents[1]`（trial merge 合并进来的基线尖端 SHA）：
  - `headSha` 是 40 位小写十六进制 SHA；
  - `HEAD !== headSha`；
  - `HEAD` 恰好有两个父提交，且 `parents[0] === headSha`、`parents[1]` 为 40 位小写十六进制 SHA；
  - 提交标题与 `.github/scripts/ci/merge-base-tip.sh` 生成的
    `CI trial merge ${baseTipSha} into ${headSha}` 完全一致。
- 任意条件不满足或 git 调用失败时保守返回 `null`（fail closed），回退到原有仅基于 `headSha` 的检查。

### 2. 区分工作区门禁文件与 workflow 门禁文件

定义 `WORKFLOW_GATE_FILES = new Set(['.github/workflows/ci.yml'])`。

在 `findStaleGateFiles({ ..., trialMergeBaseTipSha = null })` 中：

- 对 `.github/workflows/ci.yml`（或 `trialMergeBaseTipSha` 为 `null` 时）：保持原有相对
  `headSha` 的包含性比对及切片收窄逻辑不变。
- 对其余 9 个工作区门禁文件，当 `trialMergeBaseTipSha` 有效时：
  - 若 `candidate.sha === trialMergeBaseTipSha`，直接判定已包含（0 次 compare API 调用）；
  - 否则请求 `${candidate.sha}...${trialMergeBaseTipSha}`，状态为 `ahead` 或 `identical` 即判定已包含；
  - 若在本次运行窗口内 `main` 又推进了新提交（`diverged` / `behind`），则直接 fail closed 保持过期状态，
    不再对 `headSha` 做收窄（因为工作区已不是 `headSha`），重跑一次 `Lint & Static` 即可拿到最新基线。

### 3. 在测试规模门禁中豁免 `packages/harness` 和 `packages/qwen`

- 在 `.github/scripts/check-test-growth.mjs` 导出
  `EXEMPT_PACKAGES = new Set(['harness', 'qwen'])`，并在 `tally()` 中跳过属于这两个包的条目。
- 在 `.github/scripts/check-test-file-size.mjs` 导出
  `EXEMPT_PACKAGE_PREFIXES = ['packages/harness/', 'packages/qwen/']`，并在
  `isTrackedTestFile()` 中对匹配前缀的路径返回 `false`。

## 约束与风险

- **workflow 变更仍需合入 `main`。** GitHub Actions 从 `head.sha` 读取 `.github/workflows/ci.yml`，
  工作区 trial merge 不会改变当前运行中的 workflow 步骤，因此必须将 `ci.yml` 保留在
  `WORKFLOW_GATE_FILES` 中。
- **不引入新依赖。** `check-test-growth.mjs` 和 `check-test-file-size.mjs` 继续只依赖
  `node:*` 内置模块以满足 `HELPER_TESTS_DEP_FREE`；`check-lint-gate-freshness.mjs` 不新增任何 import。
- **`packages/qwen` 为阶段性豁免。** 待新 CLI 稳定后，只需移除 `'qwen'` / `'packages/qwen/'`
  即可恢复限制，同时保留 `packages/harness` 的长期豁免。

## 验证计划

1. 运行 `node --test` 验证：
   - `.github/scripts/check-lint-gate-freshness.test.mjs`
   - `.github/scripts/check-test-growth.test.mjs`
   - `.github/scripts/check-test-file-size.test.mjs`
   - `.github/scripts/ci/merge-base-tip.test.mjs`
2. 确认所有既有接线与 workflow 元测试钉子继续通过。
3. 对全部改动文件运行格式化与 ESLint 检查。

## 验收标准

- 当工作区已 trial merge 包含 `eslint.config.js`（或其他任意工作区门禁文件）最新基线提交的
  `trialMergeBaseTipSha` 时，`findStaleGateFiles()` 返回空数组。
- 当 `.github/workflows/ci.yml` 存在未纳入分支的 lint 门禁变更时，即使 `trialMergeBaseTipSha`
  包含该提交，`findStaleGateFiles()` 仍将其判为过期。
- 当基线上的工作区门禁文件在 `trialMergeBaseTipSha` 之后又产生新提交时，检查保守判为过期且不走
  `headSha` 收窄。
- `detectTrialMergeBaseTip()` 能识别 `merge-base-tip.sh` 生成的真实 trial merge 提交，并对未合并
  checkout、普通 merge 提交、父提交不匹配或标题不匹配返回 `null`。
- `check-test-growth.mjs` 与 `check-test-file-size.mjs` 忽略 `packages/harness/` 与
  `packages/qwen/` 下的文件，且对其他所有包的限制完全不受影响。

## 未决问题

无。
