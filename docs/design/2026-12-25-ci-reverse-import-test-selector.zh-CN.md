# 仓库级仅值依赖反向导入测试选择器

[English](2026-12-25-ci-reverse-import-test-selector.md) | [简体中文](2026-12-25-ci-reverse-import-test-selector.zh-CN.md)

**状态**：已实现（独立选择器与纯 Node 单元测试；CI 工作流接入留待后续 PR，以与 `#22402` 及 `#22422–#22425` 保持零合并冲突）  
**日期**：2026-12-25  
**基线提交**：`origin/main` @ `752fd735768bb`

## 问题背景

在 `QwenLM/qwen-code` 中，只要 PR 未命中范围较窄的 `isolated-workspace.mjs` 或 `pr-test-scope.mjs` 规则，CI 就会在全部 43 个工作区上执行全量单元测试（共享 ECS Runner 单分片耗时 45–55 分钟）。即便引入工作区级范围裁剪（`#22402`）后，对 `packages/cli`、`packages/serve`、`packages/web-shell` 或 `packages/acp-bridge` 的单文件改动仍会执行所属工作区及下游工作区的全部单测（CLI 1,174 个、Serve 1,305 个、Web Shell 1,700 个、ACP Bridge 147 个——9 个受控 TypeScript 工作区合计 4,555 个单元测试文件）。

在本 Monorepo 中，直接使用原生 `vitest --changed` 并不完备，原因有三点：

1. **跨工作区依赖边**：单工作区 `vitest --changed` 无法跨越包边界（修改 `packages/serve` 会影响 9 个 `packages/cli` 测试；修改 `packages/acp-bridge` 同时影响 `packages/serve` 和 `packages/cli`；修改 `packages/core/src/*` 子路径会影响 `cli`、`serve`、`web-shell`、`acp-bridge`、`sdk-typescript` 和 `settings`）。
2. **运行时资源与 setup 盲区**：Vitest 模块图无法感知未静态导入的 `fs.readFileSync` / `readdirSync` 资源（如 `SKILL.md`、`.json` schema/locale、`.sql`、`.sh`），也容易遗漏对 `test-setup.ts` / `__mocks__/**` 的间接改动。
3. **预安装阶段纯 Node 约束**：`classify_pr` 和依赖安装前步骤不能依赖 `node_modules`（不能依赖 `typescript`、`acorn`、`vitest` 或 `glob`）。

## 目标与非目标

### 目标

- 提供独立的零依赖 Node 22 脚本（`scripts/ci/select-affected-tests.mjs`），构建**仓库级仅值依赖（value-only）反向导入图**，为每个受控 TypeScript 工作区计算精确的最小受影响单元测试列表。
- 剥离纯类型导入与再导出（`import type`、`export type`、全 `type` 前缀命名导入/再导出），因为 `test_build` 中的 `tsc` 已对全仓类型契约完成校验。
- 实施严格的**故障闭环（fail-closed）**护栏：凡静态可达性无法保证零漏测的场景，自动回退为工作区全量（`mode: 'full-workspace'`）或全局全量（`mode: 'full'`）。
- 同时提供编程接口（`selectAffectedTests`、`buildImportGraph`、`parseValueImports`）与确定性 JSON CLI（支持 `--base`、`--files`、`--file` 或 stdin JSON）。

### 非目标

- 本 PR 不修改 `.github/workflows/ci.yml`、`package.json`、`pr-test-scope.mjs` 或任何已有工作区文件（沿用 Wave 2 `#22422` 中 `workspace-test-cache.mjs` 的独立先行模式）。
- 不拆解或重构 `packages/core/src` 内部的 247 文件运行时强连通分量（SCC）；命中该 SCC 的改动将主动对依赖 core 的工作区回退全量。
- 不替代 `test_build` 类型检查、`integration-tests`、Playwright E2E 或 `scripts/tests`。

## 受控工作区范围

默认受控的 9 个 TypeScript 工作区（`DEFAULT_SCOPED_WORKSPACES`）及其在 `origin/main`（`752fd735768bb`）上的实测单元测试数量如下：

| 工作区                    | 包名                      | 单元测试文件数 | 识别到的 Setup 文件                       |
| ------------------------- | ------------------------- | -------------: | ----------------------------------------- |
| `packages/cli`            | `@qwen-code/qwen-code`    |          1,174 | `packages/cli/test-setup.ts`              |
| `packages/serve`          | `@qwen-code/serve`        |          1,305 | `packages/serve/test-setup.ts`            |
| `packages/web-shell`      | `@qwen-code/web-shell`    |          1,700 | `packages/web-shell/client/test/setup.ts` |
| `packages/acp-bridge`     | `@qwen-code/acp-bridge`   |            147 | —                                         |
| `packages/acp-protocol`   | `@qwen-code/acp-protocol` |              6 | —                                         |
| `packages/sdk-typescript` | `@qwen-code/sdk`          |            141 | —                                         |
| `packages/sdk-protocol`   | `@qwen-code/sdk-protocol` |              0 | —                                         |
| `packages/settings`       | `@qwen-code/settings`     |             28 | —                                         |
| `packages/qwen-live`      | `@qwen-code/qwen-live`    |             54 | —                                         |
| **合计**                  |                           |      **4,555** |                                           |

`buildImportGraph` 同时索引 `packages/core` 及根 `package.json` 中声明的所有传递工作区依赖（共 26 个工作区，跳过非受控工作区的 `*.test.*`/`*.spec.*` 文件与 `packages/web-shell/client/e2e/**`，共解析 10,746 个源码与测试文件），确保跨包导入链端到端连通。

## 方案设计与架构

### 1. 零依赖仅值依赖词法与语句解析器（`parseValueImports`）

为避免正则在注释、字符串或多行导入上的误判，`scripts/ci/select-affected-tests.mjs` 仅使用 Node 22 内置模块实现了轻量的 JS/TS/JSX/TSX 词法分析器（`tokenizeModule`）与语句解析器（`parseValueImports`）：

- **词法健壮性**：跳过 `//` 和 `/* ... */` 注释，使用栈追踪模板字符串 `${...}` 嵌套；通过禁止单/双引号与正则字面量跨未转义换行并禁止在 `<` 后启动正则，防止 JSX 文本撇号（`<p>Don't panic</p>`）及闭合标签（`</div>`）破坏后续词法。
- **保留的值依赖边**：
  - 静态导入：副作用导入（`import './a.js'`）、默认导入、命名空间导入（`* as ns`）、命名导入、多行导入、混合导入 `{ type A, B }`、空花括号副作用导入（`import {} from './a.js'`）、标识符字面名为 `type` 的值导入（`import type from './a.js'`、`import { type }`、`import { type as T }`）以及 TypeScript `import x = require('./a.js')`。
  - 静态值再导出：`export * from '...'`、`export * as Ns from '...'`，以及至少包含一个非 `type` 前缀项（或空花括号）的 `export { ... } from '...'`。
  - 运行时与 Mock 调用：动态 `import('...')`、`require('...')`、`require.resolve('...')`、`vi.mock('...')`、`vi.doMock('...')`、`vi.unmock('...')`、`vi.doUnmock('...')`、`vi.importActual<T>('...')`、`vi.importMock<T>('...')`、`jest.mock('...')`，以及 `new URL('./asset.css', import.meta.url)`。
- **剥离的纯类型边**：
  - `import type Foo from '...'`、`import type { ... } from '...'`、`import type * as Ns from '...'`。
  - 无默认/命名空间绑定且全部命名项均带 `type` 前缀的 `import { type A, type B as C } from '...'`。
  - `export type * from '...'`、`export type { ... } from '...'`，以及全部命名项均带 `type` 前缀的 `export { type A, type B } from '...'`。

### 2. 仓库级模块路径解析

模块说明符按四个确定性阶段解析，且在已索引工作区内部完全通过内存 `allFiles` 集合查表，避免多余的 `statSync` 系统调用：

1. **相对路径导入**（`./*`、`../*`）：剥离 Vite `?raw`/`?worker` 查询后缀，并将 TypeScript ESM 的 `.js`/`.jsx`/`.mjs`/`.cjs` 映射到 `.ts`/`.tsx`/`.mts`/`.cts`/`.js`/`.jsx` 及 `index.*`。
2. **工作区 `tsconfig.json` `paths`**：剥离 JSONC 注释和尾随逗号后解析 `@/*`、`@qwen-code/qwen-code-core/*` 命名子路径及工作区内部别名。
3. **Vitest `@/` 回退规则**：将 `@/*` 解析至 `<workspace>/src/*` 与 `<workspace>/client/*`（对齐 `packages/sdk-typescript/vitest.config.ts` 与 `packages/web-shell/vitest.config.ts`）。
4. **工作区 `package.json` `exports` 与 `main`**：支持精确匹配与最长前缀通配符（`./*`、`./conformance/*`），将 `dist/src/*`、`dist/<pkg>/src/*`、`dist/types/*`、`dist/*` 还原到 `src/`、`client/` 或工作区根目录的真实源码文件。

在 `origin/main`（`752fd735768bb`）全仓 12,789 个 JS/TS 文件上实测审计显示，内部 `@qwen-code/*` 与 `@/*` 值依赖说明符**未解析数为 0**。

### 3. `packages/core` 运行时 SCC 识别

`buildImportGraph` 在 `packages/core/src/**` 与 `packages/core/index.ts` 的非测试节点上运行迭代版 Tarjan 强连通分量算法。在 `origin/main` 上精确识别出单个 **247 模块运行时 SCC**（与 CI 范围审计结论的约 240 文件核心环一致）。

当变更文件位于 `coreRuntimeSccNodes` 内、属于 core 根桶文件（`packages/core/index.ts` 或 `packages/core/src/index.ts`），或从 core 叶子模块出发的反向 BFS 进入 `coreRuntimeSccNodes` 时，所有传递依赖 `packages/core` 的受控工作区均故障闭环至 `mode: 'full-workspace'`。反之，不进入该 SCC 的独立 core 工具模块（如 `packages/core/src/utils/input-history.ts`）则仅选中真实反向导入它的测试文件。

### 4. 故障闭环（Fail-Closed）安全护栏

为确保零静默漏测，`selectAffectedTests` 在以下所有情形中强制故障闭环：

| 触发条件                                                                                                                                                                                | 回退范围                   | 行为说明                                                                                              |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------- | ----------------------------------------------------------------------------------------------------- |
| 输入为空、非数组、字段非法、路径越界（`..`、绝对路径）或 `status` 非法                                                                                                                  | 全局（`mode: 'full'`）     | 所有受控工作区置为 `full-workspace`                                                                   |
| 变更文件列表截断（`>= 300`，可通过 `--max-changed-files` 配置）                                                                                                                         | 全局（`mode: 'full'`）     | 对齐 GitHub Compare API 的 300 文件截断上限                                                           |
| 根级清单/配置/Setup（`package.json`、`pnpm-lock.yaml`、`pnpm-workspace.yaml`、`tsconfig*.json`、`vitest.config.*`、`scripts/vitest-*`、`scripts/ci/linux-unit-*`、根级 `__mocks__/**`） | 全局（`mode: 'full'`）     | 所有受控工作区置为 `full-workspace`                                                                   |
| 工作区清单/构建配置（`<ws>/package.json`、`<ws>/tsconfig*.json`、`vite*.config.*`、`web-shell` 构建脚本）                                                                               | 所属工作区及传递下游工作区 | 受影响工作区闭包全部置为 `full-workspace`                                                             |
| 工作区测试运行器配置/Setup（`vitest.config.*`、`test-setup.*`、`client/test/setup.*`、`__mocks__/**`，以及被 Setup 文件传递导入的任意模块）                                             | 仅所属工作区               | 仅该运行器回退 `full-workspace`，其余工作区保持精确筛选                                               |
| `packages/core` 运行时 SCC（直接或传递命中）或 core 根桶文件                                                                                                                            | 所有依赖 core 的工作区     | 传递依赖 `packages/core` 的工作区全部置为 `full-workspace`                                            |
| 未映射的非 TS 运行时资源（`SKILL.md`、`.json`、`.css`、`.html`、`.sh`、`.sql` 等），或所在目录被 `readdirSync`/`glob` 枚举的资源                                                        | 所属工作区及传递下游工作区 | 除非存在静态导入（`import`/`new URL`）或唯一路径字面量 `readFileSync` 引用，否则回退 `full-workspace` |
| 已索引工作区内被删除的非测试源码文件                                                                                                                                                    | 所属工作区及传递下游工作区 | 安全回退 `full-workspace`（被删除的测试文件不会输出失效路径）                                         |
| 单工作区选中测试比例超过 `--max-ratio`（默认 `0.65`）                                                                                                                                   | 按工作区                   | 回退 `full-workspace` 以避免过长命令行参数与额外开销                                                  |

直接修改的单元测试文件始终被直接纳入选中集；修改共享测试辅助模块（`test-utils/**`、`fixtures/*.ts`）会反向遍历所有直接或间接导入它的测试。纯文档（`docs/**`、`<ws>/README.md`）与非 TS 卫星目录（`packages/sdk-java/**`、`packages/sdk-python/**`、`contracts/**` 以外的 `packages/managed-agent-server/**`）不会误触发回退。

### 5. CLI 与编程接口契约

```bash
# 基于 Git 基线对比（git diff --name-status --no-renames <base>...<head>）
node scripts/ci/select-affected-tests.mjs --base origin/main --timings

# 显式传入变更文件（JSON 数组或逗号分隔）
node scripts/ci/select-affected-tests.mjs --files '["packages/cli/src/commands/review/compose-review.ts"]'

# 从 stdin 读取 JSON 数组（支持纯路径字符串或 GitHub PR 文件对象）
echo '[{"status":"modified","filename":"packages/serve/src/hosted-hook-session.ts"}]' \
  | node scripts/ci/select-affected-tests.mjs
```

确定性 stdout JSON 输出结构：

```json
{
  "mode": "scoped",
  "reason": "value-only reverse-import selection",
  "workspaces": {
    "packages/cli": {
      "mode": "selected",
      "files": ["packages/cli/src/foo.test.ts"],
      "totalTests": 1174,
      "selectedCount": 1,
      "reason": "value-only reverse-import selection (1/1174)"
    }
  },
  "stats": {
    "totalTests": 4555,
    "selectedTests": 1,
    "reductionPct": 99.98
  }
}
```

当某工作区 `mode === 'full-workspace'` 时，`files` 为 `[]`（指示调用方直接运行该工作区全量 `vitest run`，不附带显式文件参数），且 `selectedCount` 等于 `totalTests`，从而保证 `stats.reductionPct` 真实反映实际测试削减比例。传入 `--timings` 时，耗时统计输出到 `stderr`，保持 `stdout` JSON 严格确定性。

## 实证基准测试结果

在 `origin/main`（`752fd735768bb`，Node `v22.23.4`，macOS APFS）上针对 9 个受控工作区（4,555 个单元测试文件、26 个索引工作区、10,746 个解析代码文件、247 模块 `packages/core` 运行时 SCC）实测结果如下：

- **全仓依赖图构建耗时**：单进程 **4.09–5.34 s**（零 `node_modules`、零子进程）。
- **单次提交反向 BFS 选择耗时**：构图完成后 **0.13–1.20 ms**。

| 提交 SHA        | PR / 领域                            | 变更文件数 | 选择耗时 | 模式     |   选中 / 总计 |   削减比例 | 各工作区明细                                                                |
| --------------- | ------------------------------------ | ---------: | -------: | -------- | ------------: | ---------: | --------------------------------------------------------------------------- |
| `4fb659bc57a59` | `#22395` `fix(cli)`                  |          5 |  0.98 ms | `scoped` |    49 / 4,555 | **98.92%** | `cli: 42/1174`, `serve: 7/1305`                                             |
| `47568ec69ae49` | `#22179` `fix(cli)`                  |         19 |  0.68 ms | `scoped` |   334 / 4,555 | **92.67%** | `cli: 327/1174`, `serve: 7/1305`                                            |
| `f518407c31473` | `#22355` `fix(cli)`                  |          8 |  0.51 ms | `scoped` |   308 / 4,555 | **93.24%** | `cli: 301/1174`, `serve: 7/1305`                                            |
| `8d5d5e534d9f8` | `#22315` `fix(serve)`                |          5 |  0.13 ms | `scoped` |    39 / 4,555 | **99.14%** | `cli: 9/1174`, `serve: 30/1305`                                             |
| `5dc08ecd4dbae` | `#22347` `fix(serve)`                |          2 |  0.29 ms | `scoped` |   245 / 4,555 | **94.62%** | `cli: 9/1174`, `serve: 236/1305`                                            |
| `1baf3cd6ad9d2` | `#22384` `fix(serve)`                |          5 |  0.48 ms | `scoped` |   317 / 4,555 | **93.04%** | `cli: 9/1174`, `serve: 308/1305`                                            |
| `40f243241d43a` | `#22366` `fix(serve)`                |          5 |  0.59 ms | `scoped` |   317 / 4,555 | **93.04%** | `cli: 9/1174`, `serve: 308/1305`                                            |
| `752fd735768bb` | `#22369` `fix(web-shell)`            |          4 |  0.96 ms | `scoped` |   366 / 4,555 | **91.96%** | `web-shell: 366/1700`                                                       |
| `df2734cf47471` | `#21848` `fix(acp-bridge)`           |          6 |  0.52 ms | `scoped` |   639 / 4,555 | **85.97%** | `cli: 21/1174`, `serve: 536/1305`, `acp-bridge: 82/147`                     |
| `ad398b484dc02` | `#22359` `fix(cli,core)`（命中 SCC） |          8 |  0.98 ms | `scoped` | 4,549 / 4,555 |  **0.13%** | 8 个依赖 core 的工作区全部 `FULL`（247 模块 SCC 闭环）；`acp-protocol: 0/6` |

关键实证观察：

- 7 个真实的 `packages/cli` 与 `packages/serve` 提交将需运行的单元测试文件数削减了 **92.67%–99.14%**（从 `4,555` 降至 `39–334` 个），同时准确捕获跨工作区调用测试（CLI 改动带出 `serve: 7`，Serve 改动带出 `cli: 9`）。
- 在 `df2734cf47471`（`#21848`，仅修改 `acp-bridge`——此前因 `web-shell -> core` 毒化边而触发 45 分钟全量 CI）上，选择器削减了 **85.97%** 的测试文件（`639 / 4,555`）。
- 在 `98e9fa358ccf7`（`#21984`，同时涉及 `web-shell` 与 `serve`）上，修改 `event-inbox-messages.ts` 经 `i18n-catalogs.eager.ts` 传递命中 `packages/web-shell/client/test/setup.ts`，选择器安全地仅将 `packages/web-shell` 回退全量（`1,700`），同时保持 `packages/cli` 为 `0/1,174`、`packages/serve` 精确命中 `1/1,305`（总体削减 `62.66%`）。
- 在 `ad398b484dc02`（`#22359`，修改 `packages/core/src/services/cronScheduler.ts`）上，SCC 护栏自动触发并对全部 core 依赖工作区回退全量。

## 风险、约束与局限

1. **动态计算导入（`import(variable)`）**：含运行时变量表达式的动态导入无法静态解析，需依靠配置/资源故障闭环与 `push: main` 合并后全量 CI 兜底。
2. **依赖 `test_build` 保障类型完备性**：剥离纯 `import type` / `export type` 边的前提是每个启用精简单测的 PR 均运行 `test_build`（`tsc`）。
3. **子进程拉起 `dist/cli.js` 的测试**：不直接导入被测模块而是通过子进程执行打包产物的测试主要由 `integration-tests` 与 `test:standalone:runtimes` 覆盖；接入 `ci.yml` 时需保留独立运行时与集成测试的原有分类规则。
4. **`packages/web-shell` 的 `root: 'client'` 配置**：选择器输出统一的仓库相对 POSIX 路径（如 `packages/web-shell/client/App.test.tsx`）。后续接入 `run-unit-test-lanes.sh` 时，需转换为对应工作区 Vitest 根目录的相对路径（`web-shell` 相对 `packages/web-shell/client/`，其他工作区相对 `<ws>/`）。

## 验证计划与验收标准

- **纯 Node 离线验证**（无需 `node_modules`）：
  - `node --check scripts/ci/select-affected-tests.mjs`
  - `node --check scripts/ci/select-affected-tests.test.mjs`
  - `node --test scripts/ci/select-affected-tests.test.mjs`（共 17 项测试，覆盖值导入、`import type` 剥离、混合 `{ type A, B }`、再导出链、`vi.mock`/`vi.importActual` 含对象与嵌套泛型类型参数、`@qwen-code/qwen-code-core/*` 子路径、`@/` 别名、直接修改测试文件、共享测试辅助模块、删除测试/源码文件、根级与嵌套 `vitest.config.ts`/`tsconfig.json`/Setup/传递 Setup/`__mocks__` 故障闭环、未映射 `.json`/`.md`（`SKILL.md`、`QWEN.md`）、跨工作区裸文件名不误压制、`readdirSync`（含 `contracts/`）故障闭环、显式内容引用资源筛选、`packages/core` 直接与传递 SCC 故障闭环、`--max-ratio` 回退、空/非法/截断输入故障闭环，以及 `--files`/stdin/`--base` CLI 端到端行为）。
- **验收标准**：
  - 零外部依赖（仅使用 Node 22 内置模块）。
  - 输出与契约一致的确定性 JSON。
  - 本独立 PR 不修改任何已有仓库文件。
  - 全部 17 项纯 Node 单元测试通过（`17/17`，约 960 ms）。

## 后续接入路线图

1. **`ci.yml` 影子观测模式**：在 `classify_pr` 中调用 `select-affected-tests.mjs` 并记录“预测选中集 vs 实际失败测试”，先不跳过任何测试，在线验证真实 PR 流量下的 0% 漏报率。
2. **接入 `run-unit-test-lanes.sh` 生效运行**：当 `mode === 'scoped'` 且某工作区 `mode === 'selected'` 时，将工作区相对路径列表传入 `vitest run <files> --shard ...`（`selectedCount === 0` 时直接跳过该工作区），同时保留 `push: main` 与 `merge_group` 全量门禁。
3. **与 Wave 2 `workspace-test-cache.mjs`（`#22422`）联动**：未变更工作区直接命中内容寻址缓存跳过，已变更的非核心工作区叠加反向导入文件级精简。
