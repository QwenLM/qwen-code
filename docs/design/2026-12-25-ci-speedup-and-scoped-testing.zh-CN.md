# 加速 PR CI 与基于受影响范围的增量测试

[English](2026-12-25-ci-speedup-and-scoped-testing.md) | [简体中文](2026-12-25-ci-speedup-and-scoped-testing.zh-CN.md)

## 问题背景

根据 `QwenLM/qwen-code` 在 `2026-12-25` 的线上实测数据，普通 PR 在必选门禁 `Test (ubuntu-latest)` 上需要等待 **42–58 分钟**，`ci.yml` 完整结束需要 **70–113 分钟**，且小范围改动也会触发大量无关重跑：

- **作用域隔离过窄**：`.github/scripts/ci/isolated-workspace.mjs` 仅覆盖 `packages/web-shell/client/` 和 4 个极小叶子包。改动 `packages/cli`、`packages/serve`、任意 channel 适配器、`packages/worker-gateway` / `packages/node-repl` 等叶子包，或仅修改单测文件（`*.test.ts`），都会退化为全量跑 35 个 workspace（约 4,700 个单测文件）、全部 287 个 `scripts/tests` 以及全部 84 个 no-AK 集成测试。
- **业务 PR 重复执行 CI 元测试**：`scripts/tests` 中有 135+ 个用例测的是 GitHub workflow、发布脚本、triage/autofix/verify-pr 机器人与基准脚本（如 `qwen-triage-workflow.test.js` 207s、`qwen-autofix-weakening-workflow.test.js` 192s、`strict-pr-verifier.test.js` 116s），在每个不涉及 `.github/` 或 `scripts/` 的业务 PR 上白白消耗 **7–12 分钟/shard**；`Lint & Static` 中的 `Run .github/scripts helper tests` 每次也消耗 **~74s**。
- **前置构建与打包耗时高**：`Build unit-test tree` 耗时 **7.3–9.6 分钟**并阻塞所有下游 shard。其中 `packages/web-shell` 串行执行 5 个构建步骤占了构建耗时的 74%（约 190s，包含已在 `Lint & Static` 校验过的 `generate:notices`），`XZ_OPT='-3 -T2'` 压缩归档也耗时 **42–53s**。
- **`web-shell E2E Smoke` 串行等待且触发面过宽**：4 个 Playwright shard（约 1,250 个 `@smoke` 用例，单 shard 30–55m）不仅在 `test_ubuntu` 结束后才启动，还会被无关 channel 适配器和纯单测改动触发。

## 设计方案

- **受信任基线的 PR 作用域分类器（`.github/scripts/ci/pr-test-scope.mjs`）**：
  在 `classify_pr` 中复用已拉取的受信任基线 compare 文件列表（不增加额外 GitHub API 调用），对空列表、格式异常或达到 300 条上限的截断列表一律 fail-closed 回退全量。
  - `run_ci_meta_tests`：仅当所有非文档改动均位于 `packages/` 或 `integrations/` 下、未触碰任何 `package.json` / `qwen-extension.json`，且未触碰 CI 元测试显式读取的产品文件（含 `integration-tests/**`、`packages/web-shell/playwright*.config.ts`、`packages/web-shell/client/e2e/visuals/`、`packages/web-shell/client/e2e/utils/sessionListDensityFixture.ts`、Java 目录与卫星包树）时为 `false`。
  - `affected_workspaces` 与 `extra_tests`：当所有代码改动均位于 workspace 源码树（`<dir>/src/`、`packages/web-shell/client/`，以及非 `src/` 的工作区测试/一致性/E2E 目录 `packages/sdk-typescript/test/`、`packages/acp-protocol/conformance/`、`packages/qwen/e2e/`、`packages/cua-driver/typescript/test/`、`integrations/external-context-mem0/test/`）时，基于受信任的 workspace manifest 计算传递反向依赖闭包，并补齐经审计的非 manifest 运行时依赖边（`packages/web-shell -> cli/serve`）。不再将 `packages/core` 放入 `EXTRA_REVERSE_EDGES['packages/web-shell']`（避免 `acp-bridge`、`acp-protocol`、`sdk-typescript`、`channels/*` 与 `web-shell+serve` 传递触发全量单测），改为通过 `extra_tests`（`QWEN_CI_EXTRA_TESTS`）精确触发单文件契约测试 `packages/core:src/managed-runtime/managed-event-envelope.test.ts`。纯单测改动（`*.test.*`、`*.spec.*`、`__snapshots__/`）仅跑被改动测试所在的 workspace。`isolated-workspace.mjs` 与 `pr-test-scope.mjs` 均将 `docs/` 之外的免测 Markdown（如 `packages/web-shell/README.md`）视为无害文档；Java+TS 混合 PR 忽略纯 `java_only` 与卫星目录文件以计算 TS 工作区范围（同时保持 `run_ci_meta_tests: true`）。
  - **Core 生产代码改动**。当改动仅涉及在 `packages/core/src/` 下新增或修改普通 JS/TS 文件时，受信任的分类器将所有提供 `test:ci` 的工作区交给反向导入选择器，覆盖未在 manifest 中声明依赖的使用方，因此这类改动会跳过基于 manifest 的测试通过缓存。选择器还会沿文件路径追踪模糊搜索工作线程、Code Mode 宿主进程、沙箱文件工作线程（`sandbox/file-worker.ts`）和两个沙箱中继进程的启动关系。这些关系仅用于选测，循环依赖检查依据模块导入关系。保留托管事件信封的源码扫描、独立运行时检查和 no-AK 集成测试。根入口、类型声明、资源、删除、重命名、跨包混合生产改动及间接影响 Core 的改动仍运行全量单测。任一 Core 源文件无法映射到测试或选择器执行出错时也运行全量单测。测试初始化依赖、大型运行时循环及命中比例超过 65% 的工作区沿用现有全量回退规则。
  - **Core 循环依赖**。审批模式派生逻辑与扩展生命周期遥测配置已与 `config/config.ts` 解耦，同时打散了 `llm-chat`、`mcp-pool-key` 与 `telemetry/sdk` 剩余循环。CI 对整个 `packages/core` 统一实施 6 文件的循环上限（移除 `config/config.ts` 豁免，并在未扫描到任何 Core 生产文件时 fail-closed 报错），远低于选择器 20 文件的大型循环全量回退阈值。
  - `skip_unit_tests` 与 `skip_no_ak_integration`：为纯 `integration-tests/**` PR（`skip_unit_tests: true`、`run_ci_meta_tests: true`，保留 `test_build` + `integration_no_ak` + `typecheck:integration` + `scripts/tests` + `HELPER_TESTS`）、纯 `packages/web-shell/client/e2e/**`（含 `playwright*.config.ts`）PR（`skip_unit_tests: true`、`skip_no_ak_integration: true`，保留 `test_build` + `web_shell_e2e_smoke`，触及 `playwright.config.ts` 或 `global-setup.ts` 时额外通过 `extra_tests` 运行 `mockDaemon-fixture.test.ts`，触及 `playwright*.config.ts`、`client/e2e/visuals/` 或 `sessionListDensityFixture.ts` 时保持 `run_ci_meta_tests: true`）以及纯 `TEST_READ_MARKDOWN` / helper 读盘 Markdown PR（如 `AGENTS.md` + `CONTRIBUTING.md`、`docs/users/configuration/settings.md` 等，`skip_unit_tests: true`、`skip_no_ak_integration: true`，仅通过 `extra_tests` 定向运行经审计的对应产品 Vitest 用例，并在 `pr-test-scope.test.mjs` 中通过键对齐与全仓 fs-read 漂移守卫防漏——该测试由 `lint_and_static` 的独立步骤在**每个** `full` PR 上运行（承载它的 helper battery 在 `run_ci_meta_tests` 为 false 时跳过，而新增 Markdown 读盘的产品 PR 正是这种情况）——若改动文件被 `HELPER_TESTS` 或 `scripts/tests` 读取则保持 `run_ci_meta_tests: true`）提供轻量路径。作用域内 Markdown 或 web-shell E2E 改动与 `packages/core/src` 直接改动同时出现时不再让 Core 的直接源改动检查失败，从而保留文件选择而不是回退全量。即使映射测试所在工作区已在受影响闭包内，作用域内 Markdown 的映射测试仍保留在 `extra_tests` 中，因为文件选择器可能将该工作区收窄为 `selected` 而非运行完整套件。纯单测 PR 或不涉及 no-AK 集成覆盖包的受影响闭包同样设置 `skip_no_ak_integration: true`。
- **`ci_meta_only` 配置档、收窄 Java 豁免与 `java_only` 静态检查精简（`.github/scripts/ci/classify-profile.mjs` + `ci.yml`）**：
  - 新增严格 fail-closed 的 `ci_meta_only` 配置档，覆盖非核心 CI 的 `.github/workflows/*.yml`（排除 `ci.yml`、`e2e.yml`、`codeql.yml`、`build-*.yml` 及被产品单测读取的 `qwen-autofix.yml`）、非核心 CI 的 `.github/scripts/**`（含纯 PR 分类与选测脚本，因 `classify_pr` 始终执行受信任基线副本且其全部测试位于 `HELPER_TESTS` 与 `scripts/tests`；仍排除 `ci.yml` 的构建/执行/全量门禁脚本及产品单测读取脚本）、不依赖 `dist/` 的 CI 元 `scripts/tests`、仅被 `scripts/tests` / `.github/scripts` 读取的 30 个 `CI_META_READ_MARKDOWN` 文档，以及经审计的独立卫星包目录（`packages/sdk-python/`、排除受 `check-desktop-isolation.js` 校验的 `gradle/wrapper/` 后的 `packages/mobile-shell/`、`packages/desktop/`、`packages/live-host/`、`packages/cua-driver/python/`、`docs-site/`、`deploy/`）。`ci_meta_only` 跳过 `test_build`、单测 shard、`integration_no_ak` 与 `web_shell_e2e_smoke`，在 `lint_and_static` 中执行 ESLint/Prettier/actionlint/shellcheck/yamllint、完整 `HELPER_TESTS` 与关联的 `scripts/tests`（通过 `git diff --name-only --no-renames` 传给 `select-scripts-tests.mjs --ci-meta-for-files`）。
  - 从 `TEST_READ_MARKDOWN` 移除经验证的纯路径字面量误报 README，并强化 `classify-profile.test.mjs` 对各 profile 边界的读盘测试守卫。
  - 将 `JAVA_FILES_READ_BY_TYPESCRIPT` 从整个 `packages/managed-agent-server/contracts/` 收窄为 TS 单测实际读取的精确路径（OpenAPI 资源、`WorkspaceToolProfiles.java`、`DefaultManagedExtensionPermissionPolicy.java`、`ManagedLoopSkill.java` 与 `verification/src/test/resources/`）。
  - 在 `lint_and_static` 中对 `java_only` 跳过纯 JS 检查步骤（依赖审计、lockfile、包边界、i18n、Web Shell/VS Code notices 与 `HELPER_TESTS`），保留 Flyway、schema、契约版本、增量 lint/Prettier 以及 Java 关联 `scripts/tests`（Java 混改受 helper 测试覆盖的 `.github` 文件时 fail-closed 回退 `full`）。
- **产品 PR 与 `ci_meta_only` 共用的 `scripts/tests` 筛选器（`.github/scripts/ci/select-scripts-tests.mjs`）**：
  当 `QWEN_CI_SKIP_WORKFLOW_TESTS=1` 时，`run-unit-test-lanes.sh` 过滤掉 CI/workflow/发布/autofix/triage/verify-pr/Java-CI/基准类元测试，保留全部产品契约测试；在 `ci_meta_only` 下通过 `--ci-meta-for-files` 仅运行与变更文件直接相关的非 `dist` `scripts/tests`（无法计算 diff 时 fail-closed 运行全部 `--ci-meta` 套件）。`Lint & Static` 中的 `Run .github/scripts helper tests` 门禁为 `(full || ci_meta_only) && scripts_unit != 'true' && run_ci_meta_tests != 'false'`。`main` push、`merge_group`、`workflow_dispatch` 及触碰核心 CI 文件的 PR 保持全量校验。
- **`run-unit-test-lanes.sh` 受影响 workspace 并行调度与定向 `extra_tests`**：
  当设置 `QWEN_CI_SKIP_UNIT_TESTS=1` 时跳过全部 workspace 单测，仅按需执行 `QWEN_CI_EXTRA_TESTS` 与 `scripts/tests`。当设置 `QWEN_CI_AFFECTED_WORKSPACES` 时，将重型包（`packages/serve`、`packages/core`）与次级包（`packages/cli`、channel、叶子包）及 `QWEN_CI_EXTRA_TESTS` 定向单测拆分到主/副双泳道并行执行；仅当闭包包含 `cli`/`core`/`serve` 生产代码时才运行 `test:standalone:runtimes:ci`。
- **`packages/web-shell` 构建并行化与更快归档**：
  `packages/web-shell/scripts/build-steps.mjs` 先统一清理 `dist/`，再并行执行应用 Vite 构建、库 Vite 构建、transcript Vite 构建（将库与 transcript 产物暂存到仓库根目录外的 `os.tmpdir()`，避免 `staticCompression` 竞态并防止 `@tailwindcss/vite` 的 Oxide 扫描器扫到其他子构建产出的 JS，确保 `transcript.js` 与串行构建逐字节一致）和 `tsc -p tsconfig.lib.json`，最后合并回 `dist/`；`QWEN_CI_TEST_TREE=1` 时跳过已在 `Lint & Static` 校验的 `generate:notices`。`test_build` 归档改为 `XZ_OPT='-0 -T4'` 提速压缩。
- **`web-shell E2E Smoke` 解除串行等待并收窄触发面**：
  `web_shell_e2e_smoke` 的 `needs` 精简为 `[classify_pr, test_build, lint_and_static]`，在 lint 和构建通过后立即与单测、集成测试并行；`classify-web-shell-smoke.mjs` 排除非浏览器单测，并将 channel 触发范围收敛为 `packages/channels/{base,email,github}/`。

## 验收与验证

- 修改有测试覆盖的 Core 叶子模块时，每个命中的 Core 和下游测试文件在三个分片中恰好执行一次。同一个 PR 再加入无法映射到测试的源文件时，运行全量单测。
- `packages/core` 内所有运行时循环均不超过统一的 6 文件上限（无 `config/config.ts` 例外）；超过上限或未扫描到 Core 生产文件时，CI 检查失败。
- 修改任一沙箱中继进程的状态解析器时，应选中两个后端共用的 Linux 中继测试。修改工作线程（含 `sandbox/file-worker.ts`）或宿主进程的代码时，应沿启动关系直接命中 scoped 单测。
- 为 `pr-test-scope.mjs`、`select-scripts-tests.mjs` 及更新后的 `classify-web-shell-smoke.mjs` 提供单元测试（覆盖 fail-closed 边界）。
- 运行受影响的 CI 契约测试（`ci-platform-lanes.test.js`、`ci-isolated-workspace.test.js`、`web-shell-managed-host-workflow.test.js`、`check-ci-budget.mjs`、`check-workflow-size.sh`）并同步更新 `.size-baseline`。
- `main` 合入后 push、`merge_group` 和手动 `workflow_dispatch` 保持 100% 全量校验不变。
