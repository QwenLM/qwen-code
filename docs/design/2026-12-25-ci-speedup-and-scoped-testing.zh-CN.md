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
  - `run_ci_meta_tests`：仅当所有非文档改动均位于 `packages/`、`integrations/` 或 `integration-tests/` 下、未触碰任何 `package.json` / `qwen-extension.json`，且未触碰 CI 元测试显式读取的产品文件时为 `false`。
  - `affected_workspaces`：当所有代码改动均位于 workspace 源码树（`<dir>/src/` 或 `packages/web-shell/client/`）时，基于受信任的 workspace manifest 计算传递反向依赖闭包，并补齐经审计的非 manifest 运行时依赖边（`packages/web-shell -> cli/serve/core`）。触及 `packages/core` 生产源码的改动保持全量单测；纯单测改动（`*.test.*`、`*.spec.*`、`__snapshots__/`）仅跑被改动测试所在的 workspace。
  - `skip_no_ak_integration`：仅对纯单测 PR，或受影响闭包完全不涉及 no-AK 集成测试覆盖包的 PR 为 `true`。
- **产品 PR 专用的 `scripts/tests` 筛选器（`.github/scripts/ci/select-scripts-tests.mjs`）**：
  当 `QWEN_CI_SKIP_WORKFLOW_TESTS=1` 时，`run-unit-test-lanes.sh` 过滤掉 CI/workflow/发布/autofix/triage/verify-pr/Java-CI/基准类元测试，保留全部产品契约测试；`Lint & Static` 中的 `Run .github/scripts helper tests` 同样以 `run_ci_meta_tests != 'false'` 为门禁。`main` push、`merge_group`、`workflow_dispatch` 以及触碰 `.github/`、`scripts/`、manifest 或 CI 引用文件的 PR 仍执行完整元测试与 helper 套件。
- **`run-unit-test-lanes.sh` 受影响 workspace 并行调度**：
  当设置 `QWEN_CI_AFFECTED_WORKSPACES` 时，将重型包（`packages/serve`、`packages/core`）与次级包（`packages/cli`、channel、叶子包）拆分到主/副双泳道并行执行；仅当闭包包含 `cli`/`core`/`serve` 生产代码时才运行 `test:standalone:runtimes:ci`。
- **`packages/web-shell` 构建并行化与更快归档**：
  `packages/web-shell/scripts/build-steps.mjs` 先统一清理 `dist/`，再并行执行应用 Vite 构建、库 Vite 构建、transcript Vite 构建（将库与 transcript 产物暂存到仓库根目录外的 `os.tmpdir()`，避免 `staticCompression` 竞态并防止 `@tailwindcss/vite` 的 Oxide 扫描器扫到其他子构建产出的 JS，确保 `transcript.js` 与串行构建逐字节一致）和 `tsc -p tsconfig.lib.json`，最后合并回 `dist/`；`QWEN_CI_TEST_TREE=1` 时跳过已在 `Lint & Static` 校验的 `generate:notices`。`test_build` 归档改为 `XZ_OPT='-0 -T4'` 提速压缩。
- **`web-shell E2E Smoke` 解除串行等待并收窄触发面**：
  `web_shell_e2e_smoke` 的 `needs` 精简为 `[classify_pr, test_build, lint_and_static]`，在 lint 和构建通过后立即与单测、集成测试并行；`classify-web-shell-smoke.mjs` 排除非浏览器单测，并将 channel 触发范围收敛为 `packages/channels/{base,email,github}/`。

## 验收与验证

- 为 `pr-test-scope.mjs`、`select-scripts-tests.mjs` 及更新后的 `classify-web-shell-smoke.mjs` 提供单元测试（覆盖 fail-closed 边界）。
- 运行受影响的 CI 契约测试（`ci-platform-lanes.test.js`、`ci-isolated-workspace.test.js`、`web-shell-managed-host-workflow.test.js`、`check-ci-budget.mjs`、`check-workflow-size.sh`）并同步更新 `.size-baseline`。
- `main` 合入后 push、`merge_group` 和手动 `workflow_dispatch` 保持 100% 全量校验不变。
