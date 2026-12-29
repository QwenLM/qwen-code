# CI Wave 2 快速优化与按 Workspace 粒度的测试结果缓存

[English](2026-12-25-ci-wave2-fast-wins.md) | [简体中文](2026-12-25-ci-wave2-fast-wins.zh-CN.md)

状态：已实现（待 PR #22402 合并后接入 `ci.yml`）
日期：2026-12-25

## 问题陈述

Linux PR 流水线的 CI 运行耗时在三个相互独立的环节存在可避免的冗余开销：

1. **Linux CI 上的冗余 C++ 原生编译**：在依赖安装阶段，
   `packages/audio-capture/install.js` 会在每台 Linux CI runner 上无条件执行
   `node-gyp-build` 编译 `miniaudio` C++ N-API 扩展。无头 CI 任务并不执行麦克风
   录音，且原生扩展缺失时语音输入已自动回退至 SoX/arecord。在 CI 中只有发布预编
   译工作流（`.github/workflows/audio-capture-prebuilds.yml`）真正需要构建 Linux
   原生二进制。
2. **纯非 DOM 单元测试中多余的 `jsdom` 环境初始化**：在
   `packages/web-shell/client/**/*.test.{ts,tsx}` 中，部分纯逻辑与 i18n 词条一致性
   测试虽然既不渲染 React 组件也不访问 DOM/浏览器全局对象，却仍声明了
   `// @vitest-environment jsdom`。在资源紧张的共享 CI runner 上，为每个测试文件
   初始化 `jsdom` 会带来可观的 CPU 与内存开销。
3. **未变更 Workspace 的单元测试重复执行**：虽然 `scripts/ci-build-cache.mjs` 已
   通过按 workspace 计算构建输入哈希来跳过未变更构建，但尚缺少配套模块来计算按
   workspace 粒度的单元测试签名并记录已通过结果，从而在重试、叠提交或修改无关文件
   时安全跳过未受影响的测试套件。

## 目标与范围边界

### 目标

- 在 `packages/audio-capture/install.js` 中，默认在 Linux CI 以及显式设置
  `QWEN_SKIP_AUDIO_CAPTURE_BUILD=1` 时跳过 `node-gyp-build`，同时保留通过
  `QWEN_BUILD_AUDIO_CAPTURE=1` 显式开启编译的能力（并在
  `.github/workflows/audio-capture-prebuilds.yml` 中配置）。
- 审计 `packages/web-shell/client/**/*.test.{ts,tsx}` 中全部带有
  `@vitest-environment jsdom` 的文件，仅在严格证明不依赖 DOM/jsdom 全局对象与
  UI 组件树的测试文件中移除该指令。
- 提供零外部依赖、可复用的按 workspace 测试结果缓存模块
  （`scripts/ci/workspace-test-cache.mjs`）及其纯 `node:test` 单元测试套件
  （`scripts/ci/workspace-test-cache.test.mjs`），使其可在 PR #22402 合并后平滑
  接入 `.github/workflows/ci.yml` 且当前零合并冲突。

### 非目标 / 范围边界

- 本次变更**不修改** `.github/workflows/ci.yml`（避免与 PR #22402 产生冲突；后
  续接入步骤见下文）。
- 除非显式设置 `QWEN_SKIP_AUDIO_CAPTURE_BUILD=1`，否则**不改变** macOS 与 Windows
  在本地及 CI 上的 `audio-capture` 安装行为。
- 任何直接访问 DOM/浏览器/RTL API、渲染 React 组件或传递导入 UI 组件树（`.tsx`
  视图、CSS Modules、`lucide-react`、`vaul` 等）的 `web-shell` 测试文件均**保留**
  `@vitest-environment jsdom`。

## 方案设计

### 1. Linux CI 跳过冗余 `node-gyp-build`（`packages/audio-capture/install.js`）

- 在 `packages/audio-capture/install.js` 中导出
  `getAudioCaptureSkipReason(env, platform)` 与 `runInstall(options)`，并采用与
  `packages/core/scripts/postinstall.js` 一致的基于 `realpathSync` 的符号链接安全
  入口判定。
- 当满足以下任一条件时，跳过调用 `node-gyp-build`，向 stderr 输出清晰的
  `[audio-capture]` 跳过日志并以退出码 `0` 正常结束：
  - `process.env.QWEN_SKIP_AUDIO_CAPTURE_BUILD === '1'`（任意平台显式跳过，优先级
    最高），或
  - `process.env.CI === 'true' && process.platform === 'linux' && process.env.QWEN_BUILD_AUDIO_CAPTURE !== '1'`。
- 在 `.github/workflows/audio-capture-prebuilds.yml` 中启用
  `QWEN_BUILD_AUDIO_CAPTURE: '1'`：
  - 在 `jobs.build.env` 层级配置，使宿主机步骤继承该变量且不破坏
    `scripts/tests/downstream-release-runners.test.js` 对 `Build Linux prebuild`
    步骤级 `env` 的精确断言。
  - 在 Linux 容器构建的 `docker run` 命令中额外透传 `-e QWEN_BUILD_AUDIO_CAPTURE=1`，
    确保容器内构建同样显式开启。
- 同步更新 `.github/workflows/.size-baseline` 中 `audio-capture-prebuilds.yml` 的
  字节数（`8197` -> `8225`）。
- 新增纯 `node:test` 测试文件 `scripts/ci/audio-capture-install.test.mjs`，覆盖全
  部平台/环境变量组合、CLI 退出码行为及工作流配置断言。

### 2. 移除 `packages/web-shell/client` 中多余的 `@vitest-environment jsdom` 指令

- 已验证 `packages/web-shell/client/test/setup.ts` 在 Node 22 的
  `environment: 'node'` 下完全兼容：
  - `Element`、`Range`、`window`、`ResizeObserver` 均已有 `typeof` 防护。
  - Node 22 内置的 `navigator` 对象可扩展，因此 `clipboard` 与 `mediaDevices` 的
    `Object.defineProperty` 均可正常执行（`packages/web-shell/client` 中已有 534
    个测试文件在该 setup 下稳定运行于 `environment: 'node'`）。
- 对 `packages/web-shell/client` 中全部 1,696 个测试文件（其中 1,162 个带有
  `@vitest-environment jsdom`：115 个 `.test.ts` 与 1,047 个 `.test.tsx`）进行了
  直接 DOM/RTL/JSX 扫描及多行传递导入图静态审计。
- 采用 100% 保守策略，仅从 **13** 个严格证明为纯非 DOM 的测试文件（除已有 77 个
  node 环境测试共同导入的 `i18n.tsx` 外 `tsxDeps = 0`、`css = 0`、零直接或模块顶
  层 DOM/jsdom 全局访问）中移除 `// @vitest-environment jsdom`：
  1. `packages/web-shell/client/components/event-inbox/InboxAskDrawer.css.test.ts`
  2. `packages/web-shell/client/utils/linkify.test.ts`
  3. `packages/web-shell/client/daemon/connection-diagnosis.test.ts`
  4. `packages/web-shell/client/components/workflow/session-workflow-model.test.ts`
  5. `packages/web-shell/client/components/workflow/session-workflow-model.index.test.ts`
  6. `packages/web-shell/client/components/managed/managed-local-ops-diagnostics.test.tsx`
  7. `packages/web-shell/client/settings/use-settings-model-management.test.tsx`
  8. `packages/web-shell/client/components/autofixPr/watch-fleet-messages.test.ts`
  9. `packages/web-shell/client/components/context-compression-ux-messages.test.ts`
  10. `packages/web-shell/client/components/dialogs/daemon-ops-messages.test.ts`
  11. `packages/web-shell/client/components/status-actions/pr-messages.test.ts`
  12. `packages/web-shell/client/components/status-actions/pr-bar-direct-actions.test.ts`
  13. `packages/web-shell/client/components/artifacts/readContextInstructionFile.test.ts`
- 对其余 1,149 个文件全部保守**保留** `@vitest-environment jsdom`，其中包括 4 个自
  身未直接调用 DOM 但传递导入了 React UI `.tsx` 组件与 CSS Modules 的 `.test.ts`
  文件（`overview-model.pr-filters.test.ts`、`session-stack.test.ts`、
  `session-family-time.test.ts`、`TranscriptViewport.follow.test.ts`）。

### 3. 按 Workspace 粒度的测试结果缓存（`scripts/ci/workspace-test-cache.mjs`）

- 纯 Node.js 模块，直接复用 `scripts/ci-build-cache.mjs` 的 `hashWorkspaces` 与
  `isTestFile`、`scripts/workspaces.js` 的 `getWorkspacePackageJsonPaths` 以及
  `scripts/lib/entry-point.js` 的 `isEntryPoint`（零外部 npm 依赖，无需拉起
  `corepack pnpm` 子进程）。
- 每个 workspace 的测试签名由以下四部分组合：
  - `buildInputHash`：来自 `hashWorkspaces(workspaces, files, false)`，覆盖全局
    构建输入、workspace 自身非测试文件以及传递依赖的 workspace。
  - `ownTestFilesHash`：workspace 自身测试/规格/快照文件（`isTestFile`）、显式
    声明的跨 workspace 测试输入（`EXTRA_WORKSPACE_TEST_INPUTS`，覆盖
    `packages/cli` 读取的 `docs/users/configuration/settings.md`、`AGENTS.md` 与
    `.qwen/review-context.json`，`packages/serve` 的 `audio-capture` vitest 别
    名，以及 `packages/web-shell` 读取的 `packages/serve` `zh.js`/`zh-TW.js` 语
    料与 `packages/managed-agent-server` OpenAPI 契约）以及
    `EXTRA_WORKSPACE_TEST_DEPS`（当前为 `packages/serve` -> `packages/cli`，在
    `hashWorkspaces()` 完成后混入目标 workspace 的 `buildInputHash`，确保
    `packages/cli` 生产源码变更会使执行 `dist/cli.js` 或扫描 `packages/cli/src`
    的 `packages/serve` 测试失效，同时不在构建图中引入 `cli <-> serve` 循环依赖）
    的 SHA-256。
  - `vitestConfigHash`：仓库级共享 Vitest/排序器/setup 配置
    （`SHARED_VITEST_INPUTS`，包含 `vitest.config.*`、
    `scripts/vitest-global-setup.js`、`scripts/vitest-qwen-home-pin.ts`、
    `scripts/ci/linux-unit-sequencer.ts`、`scripts/ci/linux-unit-weights.json` 与
    `scripts/ci/workspace-test-cache.mjs`）加上该 workspace 自身 `vitest*.config.*`
    的 SHA-256。
  - 运行时上下文（`platform`、`arch`、`nodeVersion` 以及来自
    `QWEN_CI_COVERAGE === '1'` 的 `coverage` 标志）和 `CACHE_SCHEMA_VERSION = 1`。
- 工作区变更准确性：通过 `git ls-files -s -z` 读取暂存区 blob，并叠加未暂存修改/删
  除（`git diff --name-only -z`）及未跟踪非忽略文件
  （`git ls-files --others --exclude-standard -z`），采用与 Git 完全一致的 SHA-1
  blob 编码（`blob <len>\0<bytes>`）。在干净的 CI 检出树上零磁盘文件读取，且与
  `--at HEAD` 按字节完全一致。
- CLI 模式：
  - `node scripts/ci/workspace-test-cache.mjs hash [--at <commit>] [--all] [workspace...]`
  - `node scripts/ci/workspace-test-cache.mjs filter-passed <cache-file> [--at <commit>] [--all] [--json] [workspace...]`
  - `node scripts/ci/workspace-test-cache.mjs record-passed <cache-file> [--at <commit>] [--json] <workspace...>`
- 故障闭环（Fail-Closed）保证：
  - 缓存文件缺失、不可读、JSON 损坏、schema 版本不匹配或运行时上下文不匹配时，将
    全部目标 workspace 视为待执行（宁可重跑绝不误跳过，且不导致 CI 崩溃）。
  - 传入未知 workspace 名称或目录时显式报错并以非零状态退出。
  - `record-passed` 会保留已有同上下文缓存中的通过记录，并通过临时文件 +
    `renameSync` 原子落盘。

## 设计决策与依据

- **使用显式 `QWEN_BUILD_AUDIO_CAPTURE=1` 而非检测 `GITHUB_WORKFLOW`**：工作流名
  称可能调整，显式布尔环境变量语义直观、易于本地单测，也不受工作流重命名影响。
- **在 `audio-capture-prebuilds.yml` 的 `jobs.build.env` 设置变量而非改动
  `Build Linux prebuild` 步骤的 `env`**：在不触发
  `scripts/tests/downstream-release-runners.test.js` 精确 `toEqual` 断言失败的前
  提下，同时通过 `docker run -e QWEN_BUILD_AUDIO_CAPTURE=1` 覆盖容器内构建。
- **将 `ownTestFilesHash` 与 `buildInputHash` 拆分**：修改
  `packages/core/src/foo.test.ts` 仅使 `packages/core` 自身测试签名失效，不会误
  触发下游依赖 workspace（如 `packages/cli`）重跑测试。
- **通过 `scripts/workspaces.js` 发现 workspace 而非调用 `corepack pnpm ls`**：避
  免子进程启动与 corepack 网络/缓存依赖，使 CLI 耗时控制在 ~50 ms 且可直接纳入
  无依赖 CI 辅助测试集合。
- **100% 保守清理 `jsdom`**：仅迁移零 DOM 引用且零 UI `.tsx`/CSS 传递依赖的文
  件，杜绝因环境差异引入间歇性或隐藏性 CI 回归。

## 约束与风险

- **隐藏的跨 workspace 测试文件读取**：若未来某测试在不声明包依赖的情况下直接用
  `fs.readFileSync` 读取其他 workspace 的文件，需要将其加入
  `EXTRA_WORKSPACE_TEST_INPUTS` 或 `EXTRA_WORKSPACE_TEST_DEPS`（或声明为
  workspace `devDependencies`），以确保测试缓存失效判定完备。
- **`main` 分支覆盖率任务**：由于 `coverage` 已计入运行时上下文，未开启覆盖率的
  PR 缓存不会命中开启了 `QWEN_CI_COVERAGE=1` 的 `main` 分支运行。
- **音频预编译产物缓存指纹**：`.github/scripts/audio-prebuilds.mjs` 会将
  `packages/audio-capture/install.js` 与
  `.github/workflows/audio-capture-prebuilds.yml` 纳入指纹，因此本 PR 合并后的首
  次发布将重新编译一次预编译产物以生成新的缓存键。

## 后续接入 `ci.yml` 步骤（待 PR #22402 合并后）

待 PR #22402 合并后，按以下步骤将 `scripts/ci/workspace-test-cache.mjs` 接入
`.github/workflows/ci.yml`：

1. 将 `scripts/ci/workspace-test-cache.test.mjs` 与
   `scripts/ci/audio-capture-install.test.mjs` 注册到 `HELPER_TESTS_DEP_FREE` 与
   `HELPER_TESTS`。
2. 按 runner OS、Node 版本及 PR/分支引用恢复与保存各泳道的测试通过缓存文件（例如
   `.cache/workspace-test-passed.json`），并通过 `restore-keys` 回退到泳道前缀。
3. 在分片运行 workspace 单元测试前，筛选出待执行的 workspace：
   ```bash
   mapfile -t pending < <(
     node scripts/ci/workspace-test-cache.mjs filter-passed \
       .cache/workspace-test-passed.json "${shard_workspaces[@]}"
   )
   ```
4. 每个 workspace 的 `test:ci` 通过后，记录其当前签名：
   ```bash
   node scripts/ci/workspace-test-cache.mjs record-passed \
     .cache/workspace-test-passed.json "$workspace"
   ```

## 验证计划

- `node --check packages/audio-capture/install.js scripts/ci/workspace-test-cache.mjs scripts/ci/workspace-test-cache.test.mjs scripts/ci/audio-capture-install.test.mjs`
- `node --test scripts/ci/audio-capture-install.test.mjs scripts/ci/workspace-test-cache.test.mjs`
- `node --test .github/scripts/check-reusable-workflow-permissions.test.mjs .github/scripts/ci/classify-platform-sensitivity.test.mjs`
- 校验 `.github/workflows/audio-capture-prebuilds.yml` YAML 语法及与
  `.github/workflows/.size-baseline` 的精确字节数一致。
- 在当前仓库上执行 `node scripts/ci/workspace-test-cache.mjs hash` 冒烟验证。
- 发起 PR 后由 CI 运行上述 13 个 `packages/web-shell/client` 测试文件及全部工作流
  元测试的完整 Vitest 校验。

## 验收标准

- [x] `packages/audio-capture/install.js` 在 Linux CI 默认（除非设置
      `QWEN_BUILD_AUDIO_CAPTURE=1`）及 `QWEN_SKIP_AUDIO_CAPTURE_BUILD=1` 时跳过
      `node-gyp-build`，输出清晰日志并以 `0` 退出。
- [x] `.github/workflows/audio-capture-prebuilds.yml` 已配置
      `QWEN_BUILD_AUDIO_CAPTURE: '1'`，且 `.github/workflows/.size-baseline` 字节
      数精确同步。
- [x] 仅从 13 个严格证明为纯非 DOM 的 `packages/web-shell/client` 测试文件中移除了
      `@vitest-environment jsdom`，并已确认 `setup.ts` 兼容 Node 22。
- [x] `scripts/ci/workspace-test-cache.mjs` 复用 `hashWorkspaces` / `isTestFile`
      实现了 `hash`、`filter-passed` 与 `record-passed`，并通过
      `scripts/ci/workspace-test-cache.test.mjs` 的 `node --test` 验证。
- [x] 未触碰 `.github/workflows/ci.yml`（与 PR #22402 零冲突）。
- [x] 中英文设计文档结构、内容与互链完整同步并同批提交。
