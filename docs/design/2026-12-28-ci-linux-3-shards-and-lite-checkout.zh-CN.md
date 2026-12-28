# CI Linux 单元测试 3 分片扩展与 `docs_only` 轻量检出

> 语言：[English](./2026-12-28-ci-linux-3-shards-and-lite-checkout.md) | 中文

## 背景与问题

`.github/workflows/ci.yml` 中存在两个协同的 PR 耗时瓶颈：

1. **Linux 单元测试（`test`）仅使用 2 个分片**：在资源竞争的自托管 ECS runner 和全量测试场景下，每个 1/2 分片需运行约一半的 `packages/cli`、`packages/serve`、`packages/core` 以及其余 workspace 测试，耗时逼近 60 分钟单步上限。将矩阵从 2 分片扩展到 3 分片可减少约 1/3 单分片工作量，同时避免回退到历史 8 分片的高基础设施开销。
2. **`docs_only` PR 在 `lint_and_static` 中仍执行 16,600+ 文件全量检出**：尽管 `docs_only` PR 已跳过 `test_build`、`test`、`integration_no_ak`、`web_shell_e2e_smoke` 及全量 `pnpm install`（通过 `lint-needs-install.mjs`），`lint_and_static` 仍会拉取并落盘整个仓库树（包含 10,000+ `packages/` 与 `integrations/` 文件），导致 `Checkout` 与 `Merge latest base branch into checkout` 占据了任务大部分时间（P50 约 134 秒）。

## 设计方案

### A 部分：将 Linux 单元测试从 2 分片扩展到 3 分片

1. **矩阵与分片配置（`.github/workflows/ci.yml`）**：
   - 将 `jobs.test.strategy.matrix.shard` 从 `[1, 2]` 扩展为 `[1, 2, 3]`。
   - 将 `jobs.test.name` 更新为 `Linux unit tests (shard ${{ matrix.shard }}/3)`。
   - 在 `Run tests and generate reports` 与 `Record workspace test cache` 中将 `UNIT_TEST_SHARD` 更新为 `${{ matrix.shard }}/3`。
   - 在 `Restore workspace test cache` 与 `Save workspace test cache` 中将 `v2` 缓存 `key` 与 `restore-keys` 从 `-of-2-` 更新为 `-of-3-`，避免不同分片数之间的缓存键冲突。
   - 保持仅在 1 号分片执行的任务（`QWEN_CI_SKIP_STANDALONE_RUNTIMES`、`Package and scan Chrome extension artifacts`）继续绑定在 `matrix.shard == 1`。
2. **基于历史耗时的分片均衡器（`scripts/ci/linux-unit-sequencer.ts`）**：
   - 将 `LinuxUnitSequencer.shard()` 的守卫从 `shard?.count !== 2` 泛化为 `!shard || shard.count < 2`。
   - 按历史耗时降序（路径字典序兜底）以每 `count = shard.count` 个文件为一组，按当前总耗时升序（分片序号兜底）将较慢文件分配给较轻分片。2 分片结果完全不变，3 分片兼顾文件数与耗时均衡。
3. **预算、周报与权重脚本**：
   - 更新 `.github/workflows/.ci-budget` 中 `ci.yml` 的展开矩阵任务数：`24` → `25`（+1 个测试分片）。
   - 更新 `scripts/ci/weekly-report.py`（`SHARDS`）与 `scripts/ci/refresh-unit-weights.py`，适配 `1/3`、`2/3`、`3/3` 分片。
4. **受影响测试分片（`resolve-affected-shard.mjs` 与 `run-unit-test-lanes.sh`）**：
   - 现有实现已支持任意 `K/N` 轮询分片，在选定文件场景下移除 `--shard`，并在 `M < 3` 时让分配到 0 个文件的分片干净跳过。

### B 部分：`lint_and_static` 的 `docs_only` 轻量检出

1. **严格 Fail-Closed 的双分支检出**：
   - 保留原有 `Checkout` 步骤，覆盖所有非 `docs_only` profile（`full`、`ci_meta_only`、`java_only`、`github_ci_only`）以及所有非 PR 事件（`push`、`merge_group`、`workflow_dispatch`）：
     `needs.classify_pr.outputs.skip_ci != 'true' && !(github.event_name == 'pull_request' && needs.classify_pr.outputs.ci_profile == 'docs_only')`
   - 新增互斥步骤 `Checkout (docs-only sparse)`，仅在以下条件成立时运行：
     `needs.classify_pr.outputs.skip_ci != 'true' && github.event_name == 'pull_request' && needs.classify_pr.outputs.ci_profile == 'docs_only'`
   - 使用 `fetch-depth: 1`、`filter: 'blob:none'`、`sparse-checkout-cone-mode: false` 及显式白名单，覆盖 `docs_only` 所有活跃步骤会读取的文件：
     - `/.github/actions/`、`/.github/scripts/`、`/.github/workflows/`（本地 action、workflow 体积检查、CI 预算、lint gate 新鲜度、测试增长/文件大小守卫、试合并脚本）
     - `/docs/` 与根目录文档文件（`/*.md`、`/*.txt`、`/*.rst`、`/README*`、`/CONTRIBUTING*`、`/CHANGELOG*`、`/LICENSE*`、`/SECURITY*`、`/CODE_OF_CONDUCT*`、`/SUPPORT*`、`/NOTICE*`）
     - `/scripts/lint*.js`、`/scripts/check-*.js`
     - 根目录 lint/包配置及回退安装所需的 workspace 清单（`/.editorconfig`、`/.gitattributes`、`/.gitignore`、`/.npmrc`、`/.pnpmfile.mjs`、`/.prettierignore`、`/.prettierrc*`、`/package.json`、`/pnpm-lock.yaml`、`/pnpm-workspace.yaml`、`/patches/`、`/packages/**/package.json`、`/integrations/**/package.json`），确保即便轻量工具安装失败回退到 `corepack pnpm install` 也能正常完成。
2. **试合并（Trial Merge）兼容性**：
   - 保持 `Verify checkout includes expected head commit` 与 `Merge latest base branch into checkout`（`merge-base-tip.sh`）不变；在 `filter: 'blob:none'` + 非 cone 稀疏检出下，`git merge-tree --write-tree` 与 `git reset --hard` 仅在工作区落盘白名单内文件，同时仍能完整检测仓库级合并冲突。

## 约束与验收标准

- `node .github/scripts/check-ci-budget.mjs` 与 `.github/scripts/check-workflow-size.sh` 均通过。
- `run-unit-test-lanes.test.mjs` 覆盖 3 分片轮询（`1/3`、`2/3`、`3/3`）及 `M < 3` 空分片跳过，并锁定 `UNIT_TEST_SHARD: '${{ matrix.shard }}/3'` 与 `-of-3-` 缓存键。
- `merge-base-tip.test.mjs` 验证在 blobless 非 cone 稀疏检出上的试合并行为。
- `ci-platform-lanes.test.js` 锁定 `matrix.shard: [1, 2, 3]`、Fail-Closed 的 `Checkout` 条件与 `Checkout (docs-only sparse)` 白名单。
- `linux-unit-sequencer.test.js` 验证 3 分片确定性耗时均衡。
