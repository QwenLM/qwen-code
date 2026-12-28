# `packages/serve` Vitest 加速与慢测试文件拆分设计

[English](2026-12-25-serve-vitest-speedup.md) | [简体中文](2026-12-25-serve-vitest-speedup.zh-CN.md)

- **日期**：2026-12-25
- **状态**：已实现（本地分支 `perf/serve-vitest-speedup`；CI 工作流接线待 PR #22402 合并后接入）
- **范围**：`packages/serve/**`、`scripts/tests/unit-vitest-configs.test.ts`

## 问题背景与基线数据

`packages/serve` 在 Linux CI 单元测试通道（`run-unit-test-lanes.sh`，2 分片）中运行 1,305 个单元与进程测试文件。当前有两个结构性瓶颈主导其端到端耗时与 runner 分钟消耗：

1. **Worker 模块收集开销（累计 `collect` 约 1,889s）**：`packages/serve/vitest.config.ts` 将 53 个工作区别名——包括 `@qwen-code/qwen-code-core`（包根、`omni`、16 个具名子路径和 `/*`）、`@qwen-code/acp-bridge`（21 个具名子路径）、`@qwen-code/settings/*`、`@qwen-code/acp-protocol/*` 与 `@qwen-code/network-policy`——直接指向未编译的 TypeScript 源码（`../core/src/**/*.ts` 等），同时配置了 `test.server.deps.inline: [/@qwen-code\/qwen-code-core/]`。这导致每个 worker 都需要对 459 个被导入的 core 模块说明符（3,855 条导入语句）及其传递工作区依赖执行 Vite/esbuild TypeScript 转译和 `.js` -> `.ts` 文件系统回退解析。
2. **四个 >95s 单体测试文件的长尾延迟**：Vitest 以文件为粒度调度任务。四个串行执行的超大文件会在同分片其余文件结束后长期拖尾占用单个 worker：
   - `packages/serve/src/server/worktree-orphan-cleanup.test.ts`：**162.7s**，1,924 行，36 个 `it`/`it.each` 调用（43 个运行时用例）
   - `packages/serve/src/hosted-workspace-tool-turn.test.ts`：**144.7s**，16,392 行，332 个 `it`/`it.each` 调用（657 个运行时用例）
   - `packages/serve/src/server/worktree-retention.test.ts`：**104.3s**，3,459 行，68 个 `it`/`it.each` 调用（88 个运行时用例）
   - `packages/serve/src/managed-runtime-session-worker.process.test.ts`：**99.2s**，503 行，6 个 `it`/`it.each` 调用（7 个运行时用例）

## 根因分析与 `vi.mock` 安全性审计

在修改 `packages/serve/vitest.config.ts` 之前，我们结合 Vitest 3.2.7（`vite-node` 3.2.4）与 `packages/core/package.json` 的 `exports` 字段，对 `packages/serve/src/` 下全部 `@qwen-code/*` 导入及 `vi.mock` / `vi.doMock` 调用进行了逐项审计：

- **Core 导入说明符审计**：`packages/serve/src/` 与 `packages/serve/test-setup.ts` 共引用 **459** 个不同的 `@qwen-code/qwen-code-core` 说明符，其中 **12** 个为 `packages/core/package.json` `exports` 声明的具名导出，**447** 个为匹配 `packages/core/dist/src/*.js` 的 `.js` 子路径导入，不存在任何 `.test.` 或未导出的非 `.js` 说明符。`packages/serve/vitest.config.ts` 中全部 17 个 core 具名别名与 `packages/core/package.json` `exports` 下的 `dist/src/*.js` 一一对应。
- **其余工作区依赖审计**：`@qwen-code/settings`（33 个说明符）、`@qwen-code/acp-protocol`（2 个说明符）、`@qwen-code/network-policy` 以及全部 21 个已配置别名的 `@qwen-code/acp-bridge/*` 子路径均与各自编译产物 `dist/*.js` 一一对应。`@qwen-code/sdk` 保持源码别名，因为 `packages/sdk-typescript/package.json` 未为 `./daemon/types` 与 `./daemon/ui/transcript` 导出运行时 JS 入口。
- **为什么必须保留 `server.deps.inline: [/@qwen-code\/qwen-code-core/]`**：审计 `packages/serve/src/**/*.test.ts` 共发现 **164** 处针对 **62** 个 `@qwen-code/qwen-code-core` 说明符的 `vi.mock` / `vi.doMock` 调用。将 `@qwen-code/qwen-code-core` 外置为原生 Node ESM（`import()`）会在三个具体场景下导致破坏：
  1. **Core 内部相互导入绕过 mock 拦截**：外置后的 `packages/core/dist/**` 内部相对导入由原生 Node ESM 直接加载，不经过 `VitestExecutor.dependencyRequest()`，从而使 `vi.mock()` 无法拦截 core 内部对被 mock 模块的调用：
     - `utils/debugLogger.js`（serve 中 mock 10 次，被 364 个 core 生产文件导入）
     - `config/storage.js`（serve 中 mock 6 次，被 118 个 core 生产文件导入）
     - `managed-runtime/managed-session-records.js`（serve 中 mock 11 次，被 84 个 core 生产文件导入）
     - `utils/atomicFileWrite.js` / `atomicFileWrite`（serve 中 mock 4 次，被 79 个 core 生产文件导入）
     - `utils/no-follow-open.js` / `noFollowOpen`（serve 中 mock 1 次，被 41 个 core 生产文件导入）
     - `telemetry/session-tracing.js`（mock 2 次，含 `hosted-harness-session.approval-parking.test.ts` 中的 `{ spy: true }`，被 7 个 core 生产文件导入）
  2. **跨包 `acp-bridge -> core` mock 依赖**：`packages/serve/src/workspace-service/__tests__/facade.test.ts` 明确依赖对 `@qwen-code/qwen-code-core` 的 mock，使 `@qwen-code/acp-bridge/status` 能加载到被桩化的 `SkillError`。
  3. **复用 worker 间的单例状态泄漏**：Vitest 会在多个测试文件之间复用 worker 进程；`isolate: true` 仅重置 `vite-node` 的模块缓存，无法清空 Node 原生 ESM 模块缓存。`packages/serve` 中有 20 多个测试文件修改进程级 `Storage.setRuntimeBaseDir(...)` 及 core 单例状态；外置 core 会导致跨文件状态污染，或是在部分外置时产生 `AsyncLocalStorage` 双实例分裂问题。

## 目标与范围边界

### 目标

- 在 `packages/serve/vitest.config.ts` 中提供零回归、显式开启的 CI 快速路径（`QWEN_CI_USE_BUILT_CORE=1`），在编译产物存在时将工作区依赖别名（`core`、`acp-protocol`、`settings`、`network-policy`、`acp-bridge`）指向预编译的 `dist/*.js`，消除 Vite/esbuild TypeScript 转译和 `.js` -> `.ts` 双重 `stat` 解析开销，同时 100% 保持 `vi.mock` 同一性与测试隔离。
- 将 `packages/serve/src/` 中四个 >95s 单体测试文件按主题拆分为均衡的 `kebab-case.test.ts` 同级文件，确保拆分后的每一个测试文件都低于 `.github/scripts/check-test-file-size.mjs` 的 1,000 行绿线阈值，并保持用例数量与行为 100% 等价。
- 在 `scripts/tests/unit-vitest-configs.test.ts` 中固化新配置契约。

### 非目标 / 范围边界

- 不修改 `.github/workflows/ci.yml`（待 PR #22402 合并后再接线，避免工作流合并冲突）。
- 不修改 `scripts/ci/linux-unit-weights.json`（分片调度器对未收录新文件默认按权重 `0` 处理并自动忽略旧键，可在合并后刷新权重表）。
- 不修改 `packages/web-shell/**` 或 `packages/cli/vitest.config.ts`。

## 方案设计

### 1. 显式开启的编译产物别名快速路径（`packages/serve/vitest.config.ts`）

`packages/serve/vitest.config.ts` 导出 `resolveServeWorkspaceAliases({ env, existsSync })`，并基于单一事实来源表（`CORE_NAMED_SUBPATH_ALIASES`、`ACP_BRIDGE_NAMED_SUBPATH_ALIASES`）构建 `resolve.alias`：

- **开启条件**：仅在 `QWEN_CI_USE_BUILT_CORE === '1'` 时激活。每个工作区包（`core`、`acp-protocol`、`settings`、`network-policy`、`acp-bridge`）独立通过 `existsSync(...)` 检查各自的 `dist/` 编译入口，若缺失则安全回退到 `src/*.ts`。
- **Mock 规范路径同一性**：具名导出（如 `@qwen-code/qwen-code-core/atomicFileWrite`）与子路径导出（如 `@qwen-code/qwen-code-core/utils/atomicFileWrite.js`）均解析到完全相同的物理文件（`packages/core/dist/src/utils/atomicFileWrite.js`），保证两种写法下的 Vitest `vi.mock()` 同一性。
- **兼容全局前置守卫**：保留字面量引号键 `'@qwen-code/...':`，确保 `scripts/vitest-global-setup.js` 的词法解析函数 `aliasedSpecifiers()` 提取出完全一致的别名集合。
- **保留内联策略**：无条件保留 `test.server.deps.inline: [/@qwen-code\/qwen-code-core/]`，确保全部 164 处 core mock 与 `isolate: true` 隔离重置完好无损。

### 2. 慢测试单体文件拆分

每个单体套件保留原文件名承载首个主题切片，将共享的非 mock 夹具逻辑抽离至同目录的 `__tests__/*-fixture.ts`（已被 `scripts/ts-file-size-ratchet.mjs` 与 `.github/scripts/check-test-file-size.mjs` 排除），仅在真正需要 mock 的切片文件顶层保留 `vi.mock()` 提升声明，并原样迁移每一条 `it` / `it.each` / `it.skipIf` / `describe` 用例。

| 原单体文件                                                          | 基线耗时 | 基线行数 | 基线 `it`/`test` 调用数（运行时用例数） | 共享夹具 / Mock 辅助模块                                                                     | 拆分后文件（均 <= 1,000 行）                                                                        | 用例一致性           |
| ------------------------------------------------------------------- | -------: | -------: | --------------------------------------: | -------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- | -------------------- |
| `packages/serve/src/managed-runtime-session-worker.process.test.ts` |    99.2s |      503 |                                   6 (7) | `src/__tests__/managed-runtime-session-worker-fixture.ts`（新增 `descendantArgs`）           | 3 个文件：`.process`、`.cancel.process`、`.post-hook.process`                                       | 6 调用（7 用例）     |
| `packages/serve/src/server/worktree-orphan-cleanup.test.ts`         |   162.7s |    1,924 |                                 36 (43) | `src/server/__tests__/worktree-orphan-cleanup-fixture.ts`                                    | 3 个文件：主文件、`.carry-overlay`、`.capture-and-sparse`                                           | 36 调用（43 用例）   |
| `packages/serve/src/server/worktree-retention.test.ts`              |   104.3s |    3,459 |                                 68 (88) | `src/server/__tests__/worktree-retention-fixture.ts`、`worktree-retention-mocks.ts`          | 4 个文件：主文件、`.ownership-and-protection`、`.binding-and-capture`、`.tasks-and-reconfiguration` | 68 调用（88 用例）   |
| `packages/serve/src/hosted-workspace-tool-turn.test.ts`             |   144.7s |   16,392 |                               332 (657) | `src/__tests__/hosted-workspace-tool-turn-fixture.ts`、`hosted-workspace-tool-turn-mocks.ts` | 19 个主题文件：主文件 + 18 个 `hosted-workspace-tool-turn.<topic>.test.ts` 同级文件                 | 332 调用（657 用例） |

## 设计决策与取舍理由

1. **为什么使用显式 `QWEN_CI_USE_BUILT_CORE=1` 而不是在 `CI=true` 时自动开启？**
   `.github/workflows/qwen-autofix.yml` 会向 `run-autofix-review-verification.sh` 显式透传 `CI=true`，而该门禁在运行分离检出的预修改基线与 bite-check 分支时仅回退源码 `src/`，gitignored 的 `dist/` 仍保留本轮编译产物。若仅凭 `CI=true` 自动切换 `dist/`，会把本轮修改后的 `packages/core/dist/` 泄漏到基线检查中。采用显式开关 `QWEN_CI_USE_BUILT_CORE=1` 既规避了该隐患，又允许 `ci.yml` 在刚解包新鲜 `unit-test-tree.tar.xz` 的测试任务中安全开启。
2. **为什么保留 `server.deps.inline: [/@qwen-code\/qwen-code-core/]`？**
   如上文 164 处 mock 审计所证实，外置 core 会破坏 core 内部相互导入的 mock（`debugLogger`、`storage`、`managed-session-records`、`atomicFileWrite`、`session-tracing { spy: true }`）、破坏 `acp-bridge -> core` 的 mock（`facade.test.ts`），并引入复用 worker 间的原生 ESM 单例泄漏风险。因此“将别名切换至编译产物 `dist/*.js` + 保留内联”是保证零破坏 mock 的最小安全优化。
3. **为什么在 `hosted-workspace-tool-turn` 拆分文件中保留局部 `let` 变量与访问器？**
   每个拆分文件保留 8 个局部 `let` 变量（`root`、`session`、`harness`、`turn`、`commit`、`messageFitsInline`、`waiters`、`expectWritesStopped`），通过 getter/setter 访问器接入 `setupHostedWorkspaceToolTurnFixture(...)`。这样全部 332 个测试体可以原字不动直接迁移，无需改写 16,392 行测试体中的任何标识符，彻底规避误改同名局部变量的风险。
4. **为什么同时将单文件控制在 1,000 行以内并压低总净增测试行数？**
   `.github/scripts/check-test-file-size.mjs` 对新增测试文件设置了 2,500 行硬阻断阈值与 1,000 行软告警阈值，而 `.github/scripts/check-test-growth.mjs` 在 `packages/` 净增测试行数 `>= 2,000` 时发出提示性告警、`> 4,000` 时硬阻断 CI。通过抽离零依赖的 mock 工厂模块（`hosted-workspace-tool-turn-mocks.ts`、`worktree-retention-mocks.ts`），全部 29 个 serve 拆分测试文件均控制在 `<= 986` 行（`scripts/tests/unit-vitest-configs.test.ts` 也控制在 `<= 990` 行，`check-test-file-size.mjs` 全绿通过），同时将 `packages/` 总净增测试行数从 `+4,491`（硬阻断）压降至 `+2,218` 行（仅提示性告警，远低于 `4,000` 行硬上限），并把单文件最慢长尾耗时从约 100–163s 压降至约 10–55s。

## 约束、风险与缓解措施

- **本地 `dist/` 过期风险**：因 `QWEN_CI_USE_BUILT_CORE` 默认关闭，本地开发与 autofix 校验默认仍读取实时 `.ts` 源码，不受过期产物影响。
- **未构建工作区开启 `QWEN_CI_USE_BUILT_CORE=1`**：各工作区包均独立检查 `existsSync`，缺失 `dist/` 时自动回退到 `src/*.ts`。
- **`vi.mock()` 与夹具模块循环依赖风险**：所有 `vi.hoisted()` 与 `vi.mock()` 均直接位于各测试文件顶层，mock 工厂实现统一委托给顶层零运行时依赖的 `*-mocks.ts` 模块，且不涉及对应 mock 钩子的切片（`worktree-orphan-cleanup` 第 2–3 个切片及 `worktree-retention.ownership-and-protection`）完全省去 `vi.mock()`。
- **ESM 导出上的 `vi.spyOn`**：在需要 `vi.spyOn(snapshotService, 'captureWorktreeSnapshot')` 的 `worktree-retention.tasks-and-reconfiguration.test.ts` 中保留 `vi.mock('@qwen-code/qwen-code-core/services/worktree-snapshot-service.js', ...)`，确保断言行为完全不变。

## 验证计划

- 对所有新增及修改文件进行静态 TypeScript 语法、未使用导入与原作用域符号绑定校验（零语法错误、零未使用导入、零缺失绑定）。
- 通过 AST 脚本校验 4 组拆分前后的 `it`/`it.each`/`test` 调用总数与用例标题集合，确保与 `origin/main` 完全 1:1 等价（`6`、`36`、`68`、`332`，共 `442` 个测试调用）。
- 校验 `scripts/vitest-global-setup.js` 的 `aliasedSpecifiers('packages/serve/vitest.config.ts')` 输出与修改前完全一致（`44 === 44`）。
- 校验全部 30 个变更测试文件均满足 `.github/scripts/check-test-file-size.mjs` 绿线标准（`<= 1,000` 行，最大 `986` 行）、净增测试行数通过 `.github/scripts/check-test-growth.mjs` 非阻断门禁（`+2,218 < 4,000` 硬上限，仅提示性告警）、全部文件符合 `kebab-case.ts` / `kebab-case.test.ts` 命名规范，并通过 Prettier 格式化检查（`prettier --check`）。
- 静态与纯 Node 校验 `resolveServeWorkspaceAliases()` 全分支（默认源码模式、仅设置 `CI=true` 未开启 opt-in、`QWEN_CI_USE_BUILT_CORE=1` 且 `dist` 存在时与 `packages/core/package.json` `exports` 一一对应，以及 `dist` 缺失时的安全回退）。

## 验收标准与后续工作

### 验收标准

- [x] `packages/serve/vitest.config.ts` 支持显式 `QWEN_CI_USE_BUILT_CORE=1` 编译产物解析路径，具备缺失 `dist/` 自动回退能力，并保留 `server.deps.inline`。
- [x] `scripts/tests/unit-vitest-configs.test.ts` 锁定 `resolveServeWorkspaceAliases()` 全部分支及与 `packages/core/package.json` `exports` 的 1:1 映射。
- [x] 全部四个 >95s 单体测试文件拆分完毕，测试调用数与用例标题完全一致，且每个测试文件均 `<= 1,000` 行。
- [x] 同步提交内容对齐的中英文双语设计文档。

### 后续工作

1. 待 PR #22402 合并后，在 `.github/workflows/ci.yml` 的单元测试任务（已解包新鲜 `unit-test-tree.tar.xz`）中配置 `QWEN_CI_USE_BUILT_CORE: '1'`，并观测 CI 中 `collect` 端到端耗时收益。
2. 合并后基于最新 JUnit 产物运行 `scripts/ci/refresh-unit-weights.py` 更新 `scripts/ci/linux-unit-weights.json`，使 2 分片调度器按实测耗时均衡分配新增同级文件。
