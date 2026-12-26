# Wave 2 CI 接入与按需 Lint 依赖安装设计

[English](2026-12-26-ci-wave2-wiring-and-demand-install.md) | [简体中文](2026-12-26-ci-wave2-wiring-and-demand-install.zh-CN.md)

- **状态**：已实现
- **日期**：2026-12-26
- **范围**：`.github/workflows/ci.yml`、`.github/scripts/ci/`、`scripts/tests/ci-platform-lanes.test.js`

## 问题背景

Wave 2 已在 `main` 上合入了四个独立的 CI 加速基础设施，但尚未接入 `.github/workflows/ci.yml`：

1. `#22423` 为 Web Shell Playwright E2E 烟测增加了可选的 `vite preview` 模式（`WEB_SHELL_E2E_USE_PREVIEW=1`），但 `web_shell_e2e_smoke` 尽管已经从 `unit-test-tree.tar.xz` 解压了 `packages/web-shell/dist/`，仍在每个分片上启动 `vite dev`。
2. `#22422` 增加了按 workspace 粒度的单测通过摘要缓存（`scripts/ci/workspace-test-cache.mjs`），但 `test` 与 `.github/scripts/ci/run-unit-test-lanes.sh` 尚未在 `main` 上写入缓存标记，也未在 PR 上跳过未变更 workspace。
3. `#22444` 增加了独立的仅值反向导入测试选择器（`scripts/ci/select-affected-tests.mjs`），但 `test` 仍运行受影响 workspace 中的全部测试文件。
4. `#22424` 在 `packages/serve/vitest.config.ts` 中增加了可选的已构建 core Vitest 别名快路径（`QWEN_CI_USE_BUILT_CORE=1`），但 `test` 在解压新鲜 `dist/` 后尚未开启该开关。

此外，`lint_and_static` 在所有 `docs_only` 和 `github_ci_only` PR 上仍会执行完整的 `corepack pnpm install --frozen-lockfile`（约 90–120 秒），仅仅是为了给 `Run Prettier`、`Check lint gate freshness` 和 `Run lint gate freshness tests` 提供 `prettier` 与 `yaml`，即便 ESLint 没有任何待检查文件。

## 目标与非目标

### 目标

- 在 `.github/workflows/ci.yml` 与 `.github/scripts/ci/run-unit-test-lanes.sh` 中以严格 fail-closed 方式接入 `#22423`、`#22422`、`#22444` 和 `#22424`。
- 严格执行 workspace 测试缓存的信任边界：`push` 到 `refs/heads/main` 始终运行完整测试且是唯一写入方；`pull_request`（含 fork PR）严格只读。
- 确定性处理少量受影响测试文件（`M < SHARD_TOTAL`）的 Vitest 分片边界情况，避免高分片因 Vitest "No test files found" 报错退出。
- 让 `lint_and_static` 的依赖安装变为按需驱动（不硬编码 `.md` 等后缀规则），在仅需锁定的零依赖 `prettier` 和 `yaml` 时跳过完整 `pnpm install`。

### 非目标

- 改变 `push: main` 或 `merge_group` 的测试完整性（两者继续运行完整未跳过套件）。
- 修改 `qwen-autofix.yml` 或其他运行在未构建 checkout 上的 workflow。
- 在 lint 安装判定中硬编码 `.md` 或路径扩展名列表。

## 设计决策

### 1. Web Shell E2E Preview 模式（`#22423`）

- `test_build` 会构建 `packages/web-shell`（`dist/index.html`、`sw.js`、`assets/*`），并通过 `node scripts/ci-build-cache.mjs paths` 打包进 `unit-test-tree.tar.xz`。
- `web_shell_e2e_smoke` 在 `Run web-shell browser smoke` 之前解压 `unit-test-tree.tar.xz`。
- 在 `Run web-shell browser smoke` 上设置 `WEB_SHELL_E2E_USE_PREVIEW: '1'`，当 `packages/web-shell/dist/index.html` 存在时启用 `vite preview`，禁用生产 Service Worker 缓存，并通过 `createE2eHarnessPreviewMiddleware` 按需为 `/e2e/*` 夹具提供服务；若 `dist/index.html` 缺失，`playwright.config.ts` 自动回退到 `npm run dev`。

### 2. 按 Workspace 粒度的单测缓存（`#22422`）

- **按分片隔离的跨架构 `v2` 缓存键与工作区相对路径**：每个分片（`matrix.shard` / `2`）使用键 `qwen-unit-test-cache-v2-${{ runner.os }}-shard-${{ matrix.shard }}-of-2-<sha>`，并将缓存文件存放在工作区相对路径 `.qwen-unit-test-cache/passed.json`（已加入 `.gitignore`，且在 `scripts/ci/workspace-test-cache.mjs` 的 `collectRepoFiles()` 与签名计算中显式排除），使 `actions/cache` v4 在所有自托管 ECS runner 槽位上计算出一致的路径版本哈希。
- **跨架构共享与原生包 fail-closed 隔离**：Actions 缓存键与全局运行时上下文校验均不再按 `runner.arch` 一刀切拒绝（全局仍严格校验 `platform`、`nodeMajor`、`shard` 与 `coverage`），使 Linux X64 `push: main` 运行能为承载不可信 fork PR 的 Linux ARM64 `ecs-qwen-ephemeral` runner 预热纯 JS/TS workspace 的测试摘要（`main` 与可信 PR 的单元测试分片都跑在 X64 `ecs-qwen` 机群上）。会编译或加载原生二进制/插件的 workspace（`ARCH_SENSITIVE_WORKSPACES`：`packages/audio-capture`、`packages/core`、`packages/cua-driver/typescript`、`packages/harness/cli`、`packages/harness/core`、`packages/node-repl`、`packages/qwen-live`）仍将 `process.arch` 严格计入各自签名，跨架构时 fail-closed 重新执行；其中 `packages/core` 入选是因为其单测会真实执行所依赖的预编译 `sharp`/libvips 与 `@lydell/node-pty` 二进制。
- **可信写入方（仅 `push` 到 `refs/heads/main`）**：
  - 始终运行完整单测（绝不设置 `QWEN_CI_TEST_CACHE_FILE`）。
  - 仅在 `steps.unit_tests.outcome == 'success'` 后，`Record workspace test cache` 以 `QWEN_CI_COVERAGE=''` 与 `UNIT_TEST_SHARD='${{ matrix.shard }}/2'` 调用 `workspace-test-cache.mjs record-passed`（确保运行时上下文与 PR 运行匹配，而 `main` 实际执行了带覆盖率的超集），并由 `Save workspace test cache` 通过 `actions/cache/save` 写入缓存。
- **只读消费方（仅 `pull_request`）**：
  - `Restore workspace test cache` 使用 `actions/cache/restore`（`continue-on-error: true`、`timeout-minutes: 2`）；`ci.yml` 绝不在 `pull_request` 上保存测试缓存。
  - 仅在 `github.event_name == 'pull_request'` 且 `restore_test_cache` 命中缓存键时才将 `QWEN_CI_TEST_CACHE_FILE` 设为 `.qwen-unit-test-cache/passed.json`。
  - `run-unit-test-lanes.sh` 中的 `filter_cached_workspaces` 再次校验 `GITHUB_EVENT_NAME == 'pull_request'`，校验 `workspace-test-cache.mjs filter-passed --json` 的 `cacheValid === true`，对已验证跳过的 workspace 输出 `[cache-hit] <workspace>`，若当前 lane 全部命中则直接返回 `0`（绝不误触发根 `npm run test:ci`），遇到任意错误或不匹配则 fail-closed 运行全部 workspace。

### 3. 仅值反向导入受影响测试选择与分片（`#22444`）

- **仅限 PR 的选择步骤**：`Select affected unit tests` 仅在 `pull_request` 且 `ci_profile == 'full'`、`affected_workspaces != ''`、`skip_unit_tests != 'true'` 时执行。
- **可信 diff 来源**：
  - 在 `classify_pr` 中，三点式 GitHub Compare API（`repos/$GITHUB_REPOSITORY/compare/$SCOPE_BASE...$SCOPE_HEAD`）始终返回两端 SHA 锚定的 `merge_base(base, head)..head` 变更文件列表。由于下游作业已通过 `merge-base-tip.sh` 试合并最新基线，`classify_pr` 校验 `.merge_base_commit.sha` 为合法 40 位十六进制 SHA 且 `.files` 为数组（而非要求 `base_commit.sha == merge_base_commit.sha`），使落后于 `main` 的 PR 仍能正常生效 `isolated_workspace`、`affected_workspaces` 与 `run_ci_meta_tests` 裁剪，同时在异常或缺失响应时 fail-closed 返回 `[]`。
  - 在 `Select affected unit tests` 中，当 `merge-base-tip.sh` 已将 `BASE_TIP_SHA` 试合并到 `HEAD` 时，执行 `node scripts/ci/select-affected-tests.mjs --base "${BASE_TIP_SHA}" --head HEAD --workspaces "${AFFECTED_WORKSPACES}" --timings`。
  - 否则（PR head 已包含最新基线或跳过试合并），通过可信三点式 GitHub Compare API（`repos/${GITHUB_REPOSITORY}/compare/${SCOPE_BASE}...${SCOPE_HEAD}`）将变更文件列表传入 `select-affected-tests.mjs`，并以 jq `error(...)` 作为纵深防御校验 `.merge_base_commit.sha` 为合法 40 位十六进制 SHA 且 `.files` 为非空数组（`select-affected-tests.mjs` 自身对 `[]` 也会 fail-closed）；任意失败均会保持 `affected_tests_file` 未设置（`QWEN_CI_AFFECTED_TESTS_FILE` 为空），从而使该 lane 回退运行完整 workspace 单测套件。
- **确定性分片划分（`.github/scripts/ci/resolve-affected-shard.mjs`）**：
  - 将仓库相对路径（`packages/cli/src/foo.test.ts`）转换为 workspace 相对路径（`src/foo.test.ts`），遇到路径穿越或前缀不匹配时 fail-closed 回退为 `FULL`。
  - 当 `mode === 'selected'` 且 `files.length === 0` 时，**仅当**该 workspace 的 `test:ci` 脚本是单一纯 Vitest 命令（`isPlainVitestTestCi`）才直接跳过该 workspace（输出 `[affected-tests] <ws>: 0 affected test files (skipping)`）；若 `test:ci` 包含非 Vitest 前置步骤（例如 `typecheck:public-surface` 或 `npm run build`），`resolve-affected-shard.mjs` 会 fail-closed 回退为 `FULL`。
  - 当 `files.length > 0` 且启用 `--shard=K/N` 时，按排序去重后的索引轮询分配（`idx % N === K - 1`）。分配到 0 个文件的分片直接跳过而不启动 Vitest；分配到非空列表的分片以 `run_suite npm run test:ci --workspace=<ws> -- <files...> <non-shard-args...>` 运行（保留 `--passWithNoTests`、`--retry`、RPC 重试能力，并通过 `report_workspace_times` 将首次 Vitest 耗时上报到 `$GITHUB_STEP_SUMMARY`，不再二次传 `--shard`）。
  - 任意异常、畸形 JSON、缺失 workspace 项或 `mode !== 'selected'` 均 fail-closed 回退到完整 workspace `test:ci`。所有模式下均完整保留 `QWEN_CI_EXTRA_TESTS`。

### 4. 已构建 Core Vitest 别名快路径（`#22424`）

- `test` 作业中的 `Run tests and generate reports` 在解压新鲜 `unit-test-tree.tar.xz` 后设置 `QWEN_CI_USE_BUILT_CORE: '1'`。
- `packages/serve/vitest.config.ts` 按包检测 `dist/` 哨兵文件，缺失时按包自动回退到 `src/`。未构建 checkout 的 workflow（如 `qwen-autofix.yml`）不设置此变量。

### 5. `lint_and_static` 按需 `need_node_modules` 判定

- `.github/scripts/ci/lint-needs-install.mjs`（严格仅使用 Node 内置模块及同样零外部依赖的 `scripts/lint-scope.js`）计算 `need_node_modules`：
  - **仅当** `eventName === 'pull_request'`、`ciProfile` 为 `docs_only` 或 `github_ci_only`、`pnpm-lock.yaml` 明确解析出根 `devDependencies` 中 `prettier` 与 `yaml` 的锁定版本，且在 `github_ci_only` 下 `getLintScope()` 返回 `!scope.full && scope.eslint.length === 0` 时，才返回 `false`。
  - 在 `full`、`ci_meta_only`、`java_only`、`push`、`merge_group`、`workflow_dispatch`、存在任何 ESLint 目标、全量 lint 回退或任意异常时，一律 fail-closed 返回 `true`。
- 当 `need_node_modules == 'false'` 时，`Provision lightweight lint tools`（`continue-on-error: true`）仅安装 lockfile 锁定的零依赖 `prettier` 与 `yaml`（`--ignore-scripts`，在可信持久 runner 上缓存于 `XDG_DATA_HOME`，在临时/托管 runner 上位于当次运行 `RUNNER_TEMP`），软链 `node_modules/{prettier,yaml,.bin/prettier}`，并校验 ESM 导入与版本。
- `Install dependencies` 的条件为 `need_node_modules != 'false' || steps.lightweight_lint_tools.outcome != 'success'`，确保轻量安装任意失败时自动 fail-closed 回退至完整 `corepack pnpm install --frozen-lockfile`。

## 约束与风险

- **安全与缓存污染防护**：Fork PR 绝不写入单测缓存，也绝不共享 `XDG_DATA_HOME` 中的轻量 lint 工具目录（`Create isolated HOME` 仅在可信持久池上导出 `XDG_DATA_HOME`）。
- **Workflow 体积与预算**：改动不增加作业数或超时预算（符合 `.ci-budget`），并在 `ci.yml` 字节数超过 4,096 字节容差时同步更新 `.github/workflows/.size-baseline`。
- **Lint 门禁新鲜度**：新增的两个 `lint_and_static` 步骤不加入 `CI_PLUMBING_STEPS`，因此按需安装逻辑的任何改动都会继续受新鲜度门禁校验。

## 验证计划

- 纯 Node 单元测试：
  - `node --test .github/scripts/ci/lint-needs-install.test.mjs`
  - `node --test .github/scripts/ci/run-unit-test-lanes.test.mjs`
  - 既有零依赖 `.github/scripts/ci/*.test.mjs` 与 `scripts/ci/*.test.mjs` 套件
- 静态与 workflow 门禁：
  - 对所有新增/修改的 `.mjs` 文件运行 `node --check`
  - `bash -n .github/scripts/ci/run-unit-test-lanes.sh`
  - `shellcheck -x --check-sourced --enable=all --exclude=SC2002,SC2129,SC2310 --severity=warning .github/scripts/ci/run-unit-test-lanes.sh`
  - `yamllint -c .yamllint.yml .github/workflows/ci.yml`
  - `actionlint`
  - `bash .github/scripts/check-workflow-size.sh`
  - `node .github/scripts/check-ci-budget.mjs`

## 验收标准

1. `web_shell_e2e_smoke` 在解压 `unit-test-tree.tar.xz` 后设置 `WEB_SHELL_E2E_USE_PREVIEW: '1'`。
2. `test` 在 `pull_request` 上只读恢复 workspace 测试缓存，且仅在 `push` 到 `refs/heads/main` 测试全部通过后写入缓存；`run-unit-test-lanes.sh` 在 PR 上输出 `[cache-hit]` 并跳过未变更 workspace，在 `push`/`merge_group` 上绝不跳过。
3. `test` 在受影响范围 PR 上运行受影响单测选择并确定性划分小文件列表分片，避免 Vitest 空分片失败，遇错 fail-closed 回退全量。
4. `test` 设置 `QWEN_CI_USE_BUILT_CORE: '1'`。
5. `lint_and_static` 在 `docs_only` 与无 ESLint 目标的 `github_ci_only` PR 上跳过完整 `pnpm install`，使用锁定零依赖 `prettier` + `yaml`，遇错或存在 ESLint 目标时 fail-closed 回退完整安装。
6. 所有纯 Node 测试、workflow 体积/预算门禁、`yamllint`、`shellcheck` 与 `actionlint` 全部通过。
