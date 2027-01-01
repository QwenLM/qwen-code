# 托管 Git Phase 3A：OpenAPI 契约零语义变动无损减脂

[English](managed-git-phase3a-openapi-compact.md) | [简体中文](managed-git-phase3a-openapi-compact.zh-CN.md)

## 状态

已在本地分支 `feat/managed-git-phase3a-openapi-compact` 完成实现，并已与 `main`（`afa651fc86161dc25623b3f15c1ae5e01f625430`）合并；轻量 Node / JSON / Prettier / AJV / Redocly / `openapi-typescript` 静态核验已在合并后基线上通过，Java 契约套件与 Web Shell 测试 runner 待 CI 或 Java 窗口空闲后执行。

## 背景与问题

`ManagedAgentApiContractTest.openApiDocumentFitsGitHubInlineContentLimit` 强制要求 `packages/managed-agent-server/contracts/src/main/resources/openapi/managed-agent-public-api.openapi.json` 严格小于 1 MiB（`< 1,048,576` 字节，最大合法值为 `1,048,575` 字节）。该上限保证文档无需请求 raw media type 也能通过 GitHub Contents API 读取：超过 1 MiB 后默认表示不再内联返回正文（object 媒体类型返回空 `content` 与 `encoding: none`）。`scripts/check-contract-open-prs.js` 显式请求 raw media type，因此任何体积下都不会被截断；硬门禁是那个 Java 测试，不是该脚本。

在 `main` 提交 `afa651fc86161dc25623b3f15c1ae5e01f625430`（`info.version` 为 `1.198.0`）上，契约体积已达 `1,027,561` 字节——距 `1,048,575` 字节上限仅剩 `21,014` 字节（距 1 MiB 仅剩 `21,015` 字节）。后续 Phase 3B/3C/3D/3E 托管 Git 受控远端同步（`fetch`、`ffUpdate`、认证 `fetch`、受控 `push`）以及 `switchBranch` 的后续改造（该操作已存在于 `WebShellWorkspaceGitMutateRequest`）需要在不放宽任何语义边界的前提下预留充足净空。

### Workspace Git 请求 Schema 布局核查

核查 `1.198.0` 中 Workspace Git 相关请求定义，明确 `WebShellWorkspaceGitMutateRequest` 与 `WebShellWorkspaceGitReadRequest` 的布局差异：

- `WebShellWorkspaceGitMutateRequest` 是全部 450 个组件 Schema 中体积最大的一项：文件内 527 行，单独以 2 空格缩进序列化时 `14,854` 字节。它将 5 组写操作按 2 类定位器（`sessionId` 与 `{workspaceId, cwdRelative}`）扁平展开为 10 个 `oneOf` 分支，重复出现 `requestId`、`target`、`expectedHead`、定位器正则及 `cwdRelative` 长描述。
- 相邻的 `WebShellWorkspaceGitInspectRequest`（4 个 `oneOf` 分支，仅 `preview`/`refs` 按定位器拆分）与 `WebShellWorkspaceGitCloneResponse`（2 个 `oneOf` 分支）存在一定重复。
- `WebShellWorkspaceGitReadRequest`（84 行）已采用 JSON Schema Draft 2020-12 的 `allOf` + `unevaluatedProperties: false`，将定位器选择与操作选择正交解耦。

## 目标与范围边界

- **目标**：在不改变任何请求/响应校验语义的前提下，在 `1,048,575` 字节上限下至少收回 8–12 KiB 净空，完整保留全部 228 条路径、253 个操作、450 个 Schema、所有描述和 `$ref` 引用。
- **四项不变量**：
  1. **校验语义等价**：在 OpenAPI 3.1 / JSON Schema Draft 2020-12（`com.networknt.schema`、AJV Draft 2020-12 与 Redocly）下合法与非法请求集合完全一致，不放宽任何正则、长度/数值边界或 `additionalProperties`/`unevaluatedProperties` 约束。
  2. **Web Shell 生成 TS 类型稳定**：当改写 Schema 结构会导致生成 TS 变化时，优先采用保证 `packages/web-shell/client/components/managed/generated/managed-agent-api.ts` 逐字节不变的无损折叠。
  3. **版本号严格递增与完整性**：`info.version` 从 `1.198.0` 递增至 `1.198.1`，无重复 JSON 键，228 条路径完整保留，整份 JSON 严格 `< 1,048,576` 字节。
  4. **路由面与能力对齐零漂移**：不增删改任何 HTTP 路径与方法，`SurfaceRegistry` 与 `verification/src/test/resources/capability-parity/managed-surface.txt` 保持零变动。
- **非目标**：不新增 Phase 3B/3C/3D/3E 路由或操作，不改 Java 服务端实现，不改造 `scripts/check-contract-open-prs.js` 为 Git Blobs API，也不拆分 OpenAPI 文档。

## 方案对比与决策

基于 `main` 的 `1.198.0`（`1,027,561` 字节），使用仓库 Prettier `3.6.1`、`openapi-typescript` `7.13.0`（`packages/web-shell/scripts/generate-managed-agent-api.mjs`）、`@redocly/openapi-core` `1.34.20` 与 AJV Draft 2020-12（`ajv` `8.20.0` + `ajv-formats` `3.0.1`）实测对比四种减脂方案。方案 1、3、4 都从解析树整体重排并统一跑 Prettier，因此体积只取决于树与折叠谓词：方案 1 只折「值全为标量」的对象，方案 3 还允许数组值为标量，方案 4 折叠任何单行形式不超过 80 列的节点。方案 2 的测量方式不同——把因子化后的 Schema 就地拼回基线文本再跑 Prettier——因为因子化改变的是树，不是空白。

| 方案                                                                                        |        最终体积 |       净收回 | 剩余净空（`<= 1,048,575` B） | 解析 AST 与词法流（不含 `info.version`）                            | `managed-agent-api.ts` 影响                                                                                     | 决策                       |
| ------------------------------------------------------------------------------------------- | --------------: | -----------: | ---------------------------: | ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- | -------------------------- |
| 基线（`1.198.0`）                                                                           |     1,027,561 B |          0 B |                     21,014 B | 基线                                                                | 基线（`472,074` B）                                                                                             | —                          |
| 1. 严格 D27（仅纯标量对象 `<= 80` 列 + Prettier）                                           |     1,023,791 B |      3,770 B |                     24,784 B | 完全恒等                                                            | 逐字节不变                                                                                                      | 否决（未达 8–12 KiB 目标） |
| 2. 将 `WebShellWorkspaceGitMutateRequest` 因子化为 `allOf` + `unevaluatedProperties: false` |     1,016,420 B |     11,141 B |                     32,155 B | 结构改变（AJV 样例在 Draft 2020-12 下语义等价，Redocly 0 新增诊断） | **会变化**（10 分支扁平联合变为 `(locator) & { common } & (opUnion)`，须同步重生成并改动 `packages/web-shell`） | 留待 Phase 3C              |
| 3. 扩展叶子 D27（标量及标量数组对象 `<= 80` 列 + Prettier）                                 |     1,011,201 B |     16,360 B |                     37,374 B | 完全恒等                                                            | 逐字节不变                                                                                                      | 可行，但弱于方案 4         |
| **4. 全量 80 列无损布局折行 + Prettier（采用）**                                            | **1,006,393 B** | **21,168 B** |                 **42,182 B** | **全部 96,609 个原始 JSON 词法单元完全一致**                        | **逐字节不变（`472,074` B）**                                                                                   | **采用**                   |

### 采用方案 4 的依据

1. **方案 2 对 `openapi-typescript` 的实测影响**：以 `webShellContract()` 驱动 `openapi-typescript` `7.13.0` 实测确认，将 `WebShellWorkspaceGitMutateRequest` 改为 `allOf` + `unevaluatedProperties: false` 会改变 `packages/web-shell/client/components/managed/generated/managed-agent-api.ts` 中的生成类型——由 10 分支扁平联合变为交叉联合 `({ sessionId: string } | { workspaceId: string; cwdRelative: string }) & { requestId: string; target: string; expectedHead: string } & (...)`（与 `WebShellWorkspaceGitReadRequest` 风格一致）。由于 `packages/web-shell/client/components/managed/managed-agent-api.test.ts` 断言文件与 `renderManagedAgentApi()` 逐字符相等，方案 2 必然引发跨包修改 `packages/web-shell/`。
2. **更高净空与更强不变量保障**：方案 4 将 D27（[managed-openapi-layout.zh-CN.md](managed-openapi-layout.zh-CN.md)）从“纯标量叶子对象”推广到“任意单行渲染（含缩进、键前缀与尾随逗号）不超过 80 列的 JSON 对象或数组”，再经仓库 Prettier（`.prettierrc.json`，`printWidth: 80`）格式化。它一次性收回 **`21,168` 字节（`20.67` KiB）**——为单独重构 `WebShellWorkspaceGitMutateRequest`（`11,141` B）的 1.90 倍、远超 8–12 KiB 目标——同时完整保留所有描述、`$ref`、组合子、解析值、原始 JSON 词法流及生成 TS 字节。
3. **Prettier 幂等稳定**：仓库 Prettier 会保留未超 80 列的单行 JSON 对象和数组，`prettier --check` 与 `prettier --experimental-cli --check` 均直接通过且不会重新展开折叠条目。

### 布局维护约束

`managed-agent-public-api.openapi.json` 中凡单行形式（含缩进、键前缀和尾随逗号）不超过 80 列的 JSON 对象或数组均保持单行，再运行仓库 Prettier；较大结构保持展开。该规则没有任何自动校验同时兜住两个方向：Prettier 会把超过 80 列的行展开，但对已展开的短对象保持原样，因此「回吐净空」只会在 1 MiB 门禁上暴露。后续修改应避免重新展开短节点；把折叠检查脚本化已列入后续工作。

## 风险、权衡与限制

- **变更行分布与合并冲突**：折行覆盖 `paths`（`-2,282` B）、顶层 `security` 数组（`-38` B）与 `components`（`-18,848` B），文件总行数按 `wc -l` 由 `25,417` 行缩减至 `23,843` 行（`-1,574` 行；`split("\n").length` 因末尾换行在两侧各多算一行）。同期修改契约的并发 PR 可能出现空白/折行冲突，但因规则完全确定且无损，合并后重新运行一次 80 列折行 + Prettier 即可机械消解。本切片本身即在 `main` 前进到 `1.198.0` 后重新折叠过一次。
- **既有 Redocly 诊断基线**：在 `@redocly/openapi-core` `1.34.20` 的 `minimal` 规则集下，基线已有三条 OpenAPI 3.0 风格 `nullable` 诊断（`UserMessage.turnId`、`RuntimeDrainReceipt.executionMode`、`RuntimeDrainReceipt.stopScope`）。error/warning 的绝对拆分取决于规则装载方式，因此本切片只主张可复现的部分：`1.198.1` 与 `1.198.0` 的诊断集合完全一致，没有新增或消失任何一条。由于 Phase 3A 严守零语义变动，这些既有条目刻意不改。
- **长期 1 MiB 上限问题**：`42,182` 字节净空足以覆盖 Phase 3B–3E 及近期契约增量，但并未消除 1 MiB 上限本身。

## 验证计划与当前证据

### 已完成的本地静态核验（Node / JSON / Prettier / AJV / Redocly）

所有静态检查均针对 `origin/main` `afa651fc86161dc25623b3f15c1ae5e01f625430`（`1.198.0`）与合并后减脂契约（`1.198.1`）实测完成：

1. **严格 JSON 与重复键检查**：通过递归下降 JSON 解析器核验 `1.198.0` 与 `1.198.1` 均语法合法且重复键为 0。
2. **字节数与净空**：`1,027,561` B → `1,006,393` B，净收回 `21,168` B（`20.67` KiB），严格 `< 1,048,576` B（距 `1,048,575` B 上限余 `42,182` B）。
3. **版本门禁脚本**：运行 `node scripts/check-contract-version.js` 通过（确认 `1.198.1` 严格高于 `1.198.0`）。
4. **AST 与原始词法流恒等**：在内存中将 `info.version` 还原为 `1.198.0` 后，解析树深度相等，全部 `96,609` 个原始 JSON 词法单元仅 `info.version` 一处由 `"1.198.0"` 变为 `"1.198.1"`，其余零差异。
5. **路径、操作、Schema 与 Surface 对齐**：全部 `228` 条路径、`253` 个 HTTP 操作、`450` 个 Schema 及 `packages/managed-agent-server/verification/src/test/resources/capability-parity/managed-surface.txt` 中全部 `253` 条 public/webshell 路由核对零漂移。
6. **仓库格式化校验**：Prettier `3.6.1`（`.prettierrc.json`）的 `prettier --check` 与 `prettier --experimental-cli --check` 在契约文件与设计文档上均通过。
7. **Web Shell 生成 TS 逐字节一致性**：调用 `openapi-typescript` `7.13.0` 与 `packages/web-shell/scripts/generate-managed-agent-api.mjs` 同款 `webShellContract()` 过滤逻辑，输出与仓库已提交的 `packages/web-shell/client/components/managed/generated/managed-agent-api.ts`（`472,074` B）逐字节一致，且覆盖了 `main` 新增到 `WebShellWorkspaceContext` 的 `filePreviewSupported`。
8. **Redocly OpenAPI 3.1 静态检查**：`@redocly/openapi-core` `1.34.20` 的 `minimal` 规则集输出与基线完全一致，包含 `UserMessage.turnId`、`RuntimeDrainReceipt.executionMode`、`RuntimeDrainReceipt.stopScope` 三处既有 `nullable` 诊断；没有新增或消失任何一条。error/warning 的绝对拆分取决于规则装载方式，故不作断言。
9. **AJV Draft 2020-12 语义对照测试**：`68/68` 组正反样例覆盖全部 8 个 `WebShellWorkspaceGitMutateRequest` 操作（`stage`、`unstage`、`commit`、`createBranch`、`switchBranch`、`removeRemote`、`addRemote`、`setRemote`）× 双定位器（`sessionId` 与 `{workspaceId, cwdRelative}`）、边界样例（1024 码点路径、`maxItems=257` 拒绝、非法分支/远端/URL 正则、缺失/冲突定位器、跨操作字段串用、未知字段）以及 `Read`/`Inspect`/`Clone` 请求；`1.198.0` 与 `1.198.1` 校验结果 100% 一致。

### 待验项（本切片未在本地运行）

因并行切片 D74 正占用本机 Java 窗口，本切片严格未运行任何 Java / Maven / 构建 / Docker / VM；以下检查须在 CI 或 Java 窗口释放后补齐：

- `ManagedAgentApiContractTest`（含 `openApiDocumentFitsGitHubInlineContentLimit`、`gitCommandSchemasRequireUnambiguousLocatorsAndPreconditions`、`gitCommandResultSchemasMatchHttpEnvelopes`、`gitReadsRequireExactlyOneLocatorAndOnlyOperationFields`）。
- `SurfaceAdmissionAcceptanceTest`、`SurfaceRegistryGateTest` 与 `ManagedSurfaceCaptureTest`。
- `packages/web-shell/client/components/managed/managed-agent-api.test.ts`（在工作区 `vitest` 中运行）以及仓库 `Lint & Static`（`prettier --experimental-cli --check`、`scripts/check-contract-version.js`）。

## 验收标准

- `managed-agent-public-api.openapi.json` 严格 `< 1,048,576` 字节，且净收回至少 8–12 KiB（实际收回 `21,168` 字节，终值 `1,006,393` 字节）。
- `info.version` 从 `1.198.0` 递增至 `1.198.1`，无重复 JSON 键，除 `info.version` 外 AST 与原始词法流零差异。
- 全部 228 条路径、253 个操作、`managed-surface.txt` 与 `packages/web-shell/client/components/managed/generated/managed-agent-api.ts` 保持零变动。
- 合入前全部待验的 Java 契约测试与 Web Shell 生成类型测试在 CI 通过。

## 后续工作

- **Phase 3C（`ffUpdate`）**：当功能切片实际修改 `WebShellWorkspaceGitMutateRequest` 并同步重生成 `managed-agent-api.ts` 时，可顺带将 `WebShellWorkspaceGitMutateRequest` 迁移至本文已在内存态经 AJV Draft 2020-12 与 Redocly 验证的 `allOf` + `unevaluatedProperties: false` 结构，在方案 4 基础上可再额外收回 `9,565` 字节（降至 `996,828` 字节），并避免新操作按双定位器重复展开。
- **长期 1 MiB 治理**：若后续整体契约再度逼近 1 MiB，另立基础设施切片处理上限本身。
- **折行守卫**：目前没有 CI 检查约束 80 列折叠，净空可能因重新展开短对象而静默回吐。一个「重跑折叠并比对字节」的小检查可以把这种回吐变成红灯；本切片刻意不引入，以保持零语义变动。
