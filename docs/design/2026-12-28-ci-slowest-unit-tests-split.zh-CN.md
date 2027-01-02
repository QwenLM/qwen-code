# 拆分最慢单体单元测试文件以提升 CI 并行度

[English](2026-12-28-ci-slowest-unit-tests-split.md) | [简体中文](2026-12-28-ci-slowest-unit-tests-split.zh-CN.md)

- **日期**：2026-12-28
- **状态**：已实现（分支 `perf/ci-split-slowest-unit-tests`）
- **范围**：`packages/core/src/mods/**`、`packages/serve/src/**`、`packages/web-shell/client/**`

## 问题背景与基线数据

上线后 48 小时 CI 遥测（`2026-12-26` – `2026-12-28`）与 `scripts/ci/linux-unit-weights.json` 显示，未裁剪的全量 `Linux unit tests` 分片仍是头号关键路径瓶颈（占 PR 关键路径的 70.0%，`push:main` 平均耗时贴近 60 分钟步骤上限）。由于 Vitest 按文件粒度调度 worker，以下四个剩余单体单元/进程测试文件会将单个 worker 阻塞 149–245 秒，导致其他 worker 空转等待：

1. `packages/core/src/mods/runtime.test.ts` — 权重 **245.0s**（`scripts/ci/linux-unit-weights.json` 全仓第一重文件），1,837 行，61 个启动真实 QuickJS worker 的 `it`/`it.each` 用例。
2. `packages/serve/src/inbox/readonly-diagnosis.process.test.ts` — 48 小时 CI 遥测单文件耗时 **~185s**，969 行，4 个串行拉起打包 daemon 的 HTTP E2E 用例（单个超时 120s–180s）。
3. `packages/serve/src/server.test.ts` — 权重 **167.0s**（PR #22424 之后 `packages/serve` 剩余最重单体），1,988 行，16 个 `describe` 块共 82 个 `it`/`it.each` 用例。
4. `packages/web-shell/client/components/sidebar/WebShellSidebar.workspace-removal.test.tsx` — 48 小时 CI 遥测单文件耗时 **~149s**（权重 63.0s），9,289 行，18 个 `describe` 块共 179 个 `it`/`it.each` 用例。

## 目标与范围边界

### 目标

- 将上述四个最慢单体测试文件拆分为聚焦、自包含的同级测试文件（每个文件均 `<= 812` 行，在 `.github/scripts/check-test-file-size.mjs` 下 100% 为绿色），使 Vitest 能够在多 worker 与多分片间充分并行。
- 将公共测试夹具与 setup 逻辑提取到同级非测试 helper 模块中，减少重复样板代码，使 PR 净增测试行数远低于 `.github/scripts/check-test-growth.mjs` 的 2,000 行提示阈值（`+940` 行净增测试代码，`isFlagged: false`，`isBlocked: false`）。
- 保证 **100% 精确用例数与标题一致**（`326 === 326` 个 `it`/`it.each` 调用，零丢弃、零改名、零跳过）。

### 非目标 / 范围之外

- 不修改任何测试断言、运行时行为或生产代码。
- 不修改 `.github/**`、`scripts/**` 或 `package.json`。
- 不在本 PR 中刷新 `scripts/ci/linux-unit-weights.json`（分片调度器对新拆分文件默认赋予权重 `0` 并忽略已移除键，合入后由 JUnit 产物刷新权重）。

## 方案设计

沿用 PR #22424 已验证的拆分模式：每个单体套件保留原文件名承载第一个主题切片，将共享 setup 提取至 CI 守卫认可的非测试 helper，在需要 mock 的测试文件顶层保留 `vi.mock()` 声明，并原样迁移所有 `it` / `it.each` / `describe` 代码块。

| 原单体文件                                                                                |   基线耗时 / 权重 | 基线行数 | 基线 `it`/`test` 调用数 | 共享 Helper                                                                                | 拆分后测试文件（全部 <= 812 行）                                                                                                                                                                                                                                                                                                                                                                                                             | 一致性      |
| ----------------------------------------------------------------------------------------- | ----------------: | -------: | ----------------------: | ------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- |
| `packages/serve/src/inbox/readonly-diagnosis.process.test.ts`                             |   ~185s（48h CI） |      969 |                       4 | `src/inbox/__tests__/readonly-diagnosis-process-fixture.ts`（586 行）                      | 4 个文件：基础文件（152 行）、`.re-diagnosis.process`（91 行）、`.forbidden-tool.process`（144 行）、`.head-mismatch.process`（86 行）                                                                                                                                                                                                                                                                                                       | 4 === 4     |
| `packages/core/src/mods/runtime.test.ts`                                                  | 245.0s（权重 #1） |    1,837 |                      61 | `src/mods/runtime-test-fixtures.ts`（120 行，扩展 `createModRuntimeHelpers` 与 `turnEnd`） | 4 个文件：基础文件（427 行）、`.session-and-clock`（437 行）、`.turns-and-prompts`（528 行）、`.prompt-submit-and-worker`（413 行）                                                                                                                                                                                                                                                                                                          | 61 === 61   |
| `packages/serve/src/server.test.ts`                                                       |    167.0s（权重） |    1,988 |                      82 | 复用已有 `src/__tests__/server-test-fixture.ts`                                            | 4 个文件：基础文件（366 行）、`.fs-factory`（587 行）、`.auth-middleware`（462 行）、`.cors-and-errors`（620 行）                                                                                                                                                                                                                                                                                                                            | 82 === 82   |
| `packages/web-shell/client/components/sidebar/WebShellSidebar.workspace-removal.test.tsx` |   ~149s（48h CI） |    9,289 |                     179 | `client/test/workspaceRemovalSidebarHarness.tsx`（956 行）                                 | 13 个文件：基础文件（753 行）、`.actions`（781 行）、`.export-and-primary`（742 行）、`.rename-and-secondary`（729 行）、`.lifecycle-and-controls`（812 行）、`.split-and-group-menu`（548 行）、`.archive-and-entries`（658 行）、`.source-switch`（741 行）、`.source-switch-channels`（702 行）、`.notices-and-live`（812 行）、`.export-and-dedupe`（601 行）、`.standalone-grouping`（762 行）、`.markers-and-archived-panel`（515 行） | 179 === 179 |

## 设计决策与依据

1. **向 `readonly-diagnosis-process-fixture.ts` 显式传入 `baseEnv`**：`packages/serve/src/process-env-guard.test.ts` 会扫描 `packages/serve/src/` 下所有非 `*.test.ts` 文件中的 `process.env` 直接读取。由各 `*.process.test.ts` 传入 `baseEnv: NodeJS.ProcessEnv` 参数，无需修改环境变量守卫白名单即可保持全绿。
2. **将 Web Shell 测试夹具置于 `packages/web-shell/client/test/workspaceRemovalSidebarHarness.tsx`**：`packages/web-shell/tsconfig.json`、`scripts/ts-file-size-ratchet.mjs` 与 `.github/scripts/check-test-growth.mjs` 均已将 `client/test/**` 识别为非生产测试辅助目录（与现有 `client/test/sidebarHarness.ts` 一致），且 `packages/web-shell/vitest.config.ts` 不会将其作为测试文件执行。
3. **在 Web Shell 拆分文件中保留顶层 `vi.mock()` 提升与动态 `await import(...)`**：每个拆分文件在顶层保留两个委托给 `createDaemonSdkMock()` / `createSessionCatalogHooksMock()` 的 `vi.mock(...)` 调用，再执行 `await import('../../i18n')` 与 `await import('./WebShellSidebar')`，与原文件模块加载顺序完全一致。
4. **setup 辅助函数使用 `setup*` 而非 `use*` 命名**：避免在模块顶层注册 Vitest 生命周期钩子时触发 `react-hooks/rules-of-hooks` 误报。

## 约束、风险与缓解措施

- **用例遗漏或改名风险**：通过 TypeScript 编译器 API 编写 AST 一致性脚本，逐一比对 `origin/main` 与 `HEAD` 的全部 4 条拆分轨道（`4 + 61 + 82 + 179 = 326 === 326` 个调用类型与标题完全一致）。
- **未使用导入 / 类型导入 / 格式回归风险**：对全部 28 个新增或修改文件执行 AST 导入与绑定审计（0 未使用导入、0 应为 `import type` 的值导入、0 断链相对路径、0 逗号拼接 `let` 声明）并运行 `prettier --check`。
- **CI 测试体积与增长守卫**：全部拆分测试文件均 `<= 812` 行（`check-test-file-size.mjs` 输出 `red: []`、`yellow: []`），`packages/` 下净增测试行数为 `+940` 行（低于 `check-test-growth.mjs` 的 2,000 行提示阈值）。

## 验证计划

- TypeScript AST 用例一致性校验（`origin/main` vs `HEAD`）：4 条轨道全部达到精确 `326 === 326` 一致。
- 对全部 28 个触及的 `.ts`/`.tsx` 文件执行 TypeScript AST 解析与导入规范审计。
- 运行 `node .github/scripts/check-test-file-size.mjs --base origin/main --head HEAD --json`，确认 `red: []` 且 `yellow: []`。
- 运行 `.github/scripts/check-test-growth.mjs` 的 `tally(parseNumstat(...))`，确认净增测试行数 `< 2,000` 且生产代码行数为 `0`。
- 对全部改动文件及中英文设计文档运行 `prettier --check`。
- 推送后由 CI Linux 单元测试流水线完成完整 Vitest 执行验证。

## 验收标准与后续工作

### 验收标准

- [x] 四个最慢单体单元/进程测试文件拆分为 25 个聚焦同级测试文件，单文件均 `<= 812` 行。
- [x] 通过 AST 校验确认与 `origin/main` 达到精确 `326 === 326` 的 `it`/`it.each` 一致性。
- [x] `check-test-file-size.mjs` 返回 `red: []`、`yellow: []`，`check-test-growth.mjs` 低于 2,000 行提示阈值。
- [x] 同步提交中英文设计文档。

### 后续工作

1. 合入后通过 `scripts/ci/refresh-unit-weights.py` 根据主干 JUnit 产物刷新 `scripts/ci/linux-unit-weights.json`，使分片调度器基于实测耗时均衡分配 25 个新拆分文件。
