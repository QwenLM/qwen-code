# PR CI 针对最新基线分支试合并设计

[English](2026-12-14-pr-ci-trial-merge-base.md) | [简体中文](2026-12-14-pr-ci-trial-merge-base.zh-CN.md)

**状态：** 已提议 / 本 PR 实现  
**日期：** 2026-12-14

## 问题陈述

`QwenLM/qwen-code` 当前每日向 `main` 合入 100+ 个 PR。由于
`.github/workflows/ci.yml` 显式检出 `github.event.pull_request.head.sha`
（以规避 GitHub 异步重建 `refs/pull/<N>/merge` 导致的延迟与归因错乱），且在
日均 100+ PR 与 ~38 分钟单测关键路径下无法启用串行 Merge Queue 或裸
`strict_required_status_checks_policy`，PR CI 长期都在落后 `main` 许多提交的
旧分支树上跑绿。

2026-12-14 抽查近 25 个已合入 PR 发现，25/25 在合入时均落后于 `main`（中位数
落后 15 个提交，最多 52 个）。跨 PR 语义冲突——例如导出被删、函数参数元数变
更、缺失导入、重复 Flyway 迁移号或不兼容契约改动——在旧树上全部通过 PR CI，
合入后直接打红 `main`。

## 目标

1. 让所有 5 个 Linux PR CI 车道（`test_build`、`test`、`lint_and_static`、
   `web_shell_e2e_smoke`、`integration_no_ak`）在不启用串行 Merge Queue、不扩
   展单测 shard 数量的前提下，均在「PR head + CI 启动时最新基线分支 tip」的组
   合树上完成构建、Lint 与测试。
2. 保证同一 workflow run 内**所有 job 看到的源码树逐字节一致**，即便 `main`
   在 `test_build` 与下游测试分片之间继续前进。
3. 维持 `fetch-depth: 1` 浅克隆策略，避免自持 ECS runner 与 squid 出口代理承
   受全历史克隆压力。
4. 保持 PR 级 diff 门禁（`Check test file size`、`Check TypeScript file
sizes`、`Report test growth`、增量 Lint、workflow 体积棘轮）的精确作用域，
   既不把上游 `main` 的改动误算到当前 PR 头上，也不退化为无谓全仓扫描。
5. 遇文本合并冲突时 fail-closed 阻断，避免冲突 PR 在旧树上跑绿。

## 非目标

- 启用 GitHub Merge Queue 或 `strict_required_status_checks_policy: true`。
- 扩展 Linux 单元测试 shard 数量。
- 修改 `macOS` / `Windows` / `integration_cli` 触发条件（这些车道当前不在
  `pull_request` 事件上运行）。

## 方案设计

### 1. 在 `classify_pr` 中一次性锚定 `(merge_base_tip_sha, merge_base_sha)`

在 `pull_request` 运行期间，`classify_pr` 通过 GitHub REST API 一次性解析两
个不可变的 40 位小写十六进制 SHA：

- `merge_base_tip_sha`：`github.event.pull_request.base.ref` 当前最新提交
  （`GET /repos/{owner}/{repo}/branches/{encoded_base_ref}`）。
- `merge_base_sha`：`merge_base_tip_sha` 与 `github.event.pull_request.head.sha`
  的公共祖先
  （`GET /repos/{owner}/{repo}/compare/{tip}...{head}?per_page=1`）。

若 `merge_base_sha == merge_base_tip_sha`（PR 已包含最新基线提交），则输出空
字符串，下游全部跳过试合并（零额外 git fetch）。若 GitHub API 瞬时异常，则打
印 `::warning::` 并输出空串，fail-open 回退为测试 `head.sha`。

### 2. 基于 `git merge-tree` 的确定性 O(1) 试合并

在全部 5 个 Linux PR job（`test_build`、`test`、`lint_and_static`、
`web_shell_e2e_smoke`、`integration_no_ak`）中，紧随
`Verify checkout includes expected head commit` 之后通过内联 `bash` 步骤调用
`.github/scripts/ci/merge-base-tip.sh`（若 PR head 尚未包含该脚本，则先拉取
`BASE_TIP_SHA` 并以 `git show "${BASE_TIP_SHA}:.github/scripts/ci/merge-base-tip.sh" | bash`
引导执行）：

1. 校验 `HEAD_SHA`、`BASE_TIP_SHA`、`MERGE_BASE_SHA` 均为合法 40 位小写 hex
   SHA，并断言当前 `git rev-parse HEAD == HEAD_SHA`。
2. 仅以 `--no-tags --depth=1` 从 `origin` 拉取本地缺失的锚定提交（遇瞬时网络
   波动重试 1 次，仍失败则 fail-closed，确保下游分片绝不与 `test_build` 出现
   树不一致）。
3. 执行 `git merge-tree --write-tree --name-only --messages --merge-base=<merge_base_sha> <head_sha> <base_tip_sha>`：
   - 若存在冲突（非零退出）：以 `::error::` 打印冲突文件清单并失败退出，同时保
     持检出目录干净。
   - 若无冲突：使用固定作者/提交者元数据（`1970-01-01T00:00:00Z`）与双父提交
     `[head_sha, base_tip_sha]` 合成确定性本地 merge commit，并 `git reset
--hard` 切换至此提交。
4. 向 `GITHUB_ENV` 写入 `WORKFLOW_SIZE_BASE_SHA=<base_tip_sha>`，使
   `check-workflow-size.sh` 与 `scripts/tests/workflow-size.test.js` 以合并后的
   基线为参照，避免将 `main` 侧的基线漂移误判到当前 PR。

### 3. 对齐下游缓存与 diff 作用域门禁

- **`test_build` 构建缓存（`BASE_SHA`）**：优先使用 `merge_base_tip_sha`，
  直接命中最新 `main` 的热缓存，而非过期基线提交。
- **`lint_and_static`（`LINT_BASE_SHA`）**：优先使用 `merge_base_tip_sha` 并
  保留 `github.event.pull_request.base.sha` 回退。由于合成合并提交的第二父提交
  即 `merge_base_tip_sha`，`git diff merge_base_tip_sha HEAD` 精确隔离本 PR
  在最新 `main` 之上的改动文件。
- **`Check test file size`（`.github/scripts/check-test-file-size.mjs`）**：将
  默认行读取器从读取磁盘工作树改为 `git show <headSha>:<path>`（与
  `scripts/ts-file-size-ratchet.mjs` 对齐），确保即使工作树已试合并上游提
  交，测试文件体积门禁仍只度量本 PR 的 `headSha`。

## 约束与风险

- **Git 版本要求**：`git merge-tree --write-tree --merge-base` 要求 Git >=
  2.40（`--merge-base` 选项在 Git 2.40.0 引入，`--write-tree` 则更早在 2.38
  引入）；已在 `ubuntu-latest` 与自持 ECS runner（Git 2.53.0）确认支持。
- **并发时间窗**：本方案对齐的是 PR CI 启动时刻的 `main`，而非合入瞬间的
  `main`。同一时段并发跑 CI 的两个冲突 PR 仍存在窄竞争窗口，后续由依赖图重叠
  新鲜度检查与合入后自动二分回滚补齐。
- **Lint 门禁新鲜度**：改动 `ci.yml` 中的 `classify_pr` 与 `lint_and_static`
  会按设计更新 lint gate 切片，促使在途 PR 在同步主干后自动获得更严格的试合并
  门禁。

## 验证计划与验收标准

1. `.github/scripts/ci/merge-base-tip.test.mjs`（同时注册于
   `HELPER_TESTS_DEP_FREE` 与 `HELPER_TESTS`）使用真实 `--depth=1` Git 仓库验证：
   - 正常试合并在两个独立浅克隆中产出完全相同的合并 commit SHA、工作树干净、
     同时包含 PR 与最新 `main` 改动、`WORKFLOW_SIZE_BASE_SHA` 正确写入、且相对
     `base_tip_sha` 的增量 Lint diff 仅含 PR 文件；
   - 已包含最新基线时作为 no-op 跳过；
   - 合并冲突时 fail-closed，输出冲突文件并保持检出树干净；
   - `HEAD` 不匹配或非法 SHA 时 fail-closed；
   - `.github/workflows/ci.yml` 中 5 个 Linux PR job 接线、`BASE_SHA`、
     `LINT_BASE_SHA` 与 helper 测试清单均符合预期。
2. `.github/scripts/check-test-file-size.test.mjs` 验证 `measure()` 按 `headSha`
   而非试合并工作树读取行数。
3. 所有关联 workflow meta-tests（`check-lint-gate-freshness.test.mjs`、
   `ci-platform-lanes.test.js`、`no-ak-integration-ci.test.js`、
   `workflow-size.test.js`、`check-ci-budget.test.mjs`、
   `ci-isolated-workspace.test.js`、`ci-build-cache.test.js`）全部通过。
