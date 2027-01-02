# D78：托管 Git OpenAPI 体积净空收回与 80 列布局防回退守卫

[English](managed-git-d78-openapi-headroom.md) | [简体中文](managed-git-d78-openapi-headroom.zh-CN.md)

## 状态

已实现（待 CI 与 Java 契约套件验证）。

## 背景与问题

`packages/managed-agent-server/contracts/src/main/resources/openapi/managed-agent-public-api.openapi.json` 必须严格小于 **1 MiB（`1,048,576` UTF-8 字节；上限 `1,048,575` 字节）**：因为跑在 `main` 上的定时开放 PR 契约版本检查（`scripts/check-contract-open-prs.js`）通过 GitHub Contents API 读取 PR 头部文档，超过 1 MiB 时接口会省略内联内容；同时 `ManagedAgentApiContractTest.openApiDocumentFitsGitHubInlineContentLimit` 强制断言 `length < 1_048_576`。

在 `main@bcaf798656d3`（`info.version: 1.199.0`）上，契约文档体积已达 **`1,036,601` 字节**，距 `1,048,575` 字节硬上限仅余 **`11,974` 字节**：

1. **`WebShellWorkspaceGitMutateRequest` 仍采用 10 路扁平 `oneOf` 展开**（5 种操作分组 × 2 种定位器：`sessionId` 与 `workspaceId + cwdRelative`），将 `requestId`、`target`、`expectedHead`、定位器约束及每组操作载荷各重复书写两份；而同文件中紧邻的 `WebShellWorkspaceGitReadRequest` 已采用 Draft 2020-12 的 `allOf` + `unevaluatedProperties: false`。
2. **缺少自动化的 80 列折行防回退守卫**：Prettier 对 JSON 对象会保留已存在的换行，因此编辑器或人工将 `<=80` 列短对象展开后仍可通过 `prettier --check`，导致净空静默回吐。

## 目标与非目标

### 目标

- 对齐 `WebShellWorkspaceGitReadRequest` 的写法，以 `allOf` + `unevaluatedProperties: false` 因子化重构 `WebShellWorkspaceGitMutateRequest`，在服务端 Draft 2020-12 校验器上保持等价（唯一不一致的库见「已知限制」），净收回 **~9 KiB+**（压至 `~1,027 KiB` 以下、净空回升至 `~21 KiB+`）。
- 将 `info.version` 从 `1.199.0` 递增至 `1.199.1` 并同步重生成 `packages/web-shell/client/components/managed/generated/managed-agent-api.ts`，核查全部 Web Shell 消费方的类型兼容性。
- 新增确定性 80 列无损折行 + Prettier 防回退守卫脚本与单测，最小化接入 `scripts/lint.js`，不修改 `.github/workflows/*.yml` 且不破坏现有工作流元测试。

### 非目标

- 新增路由、操作或运行时行为（D75 远程同步仍为独立变更）。
- 重构 `WebShellWorkspaceGitMutateRequest` 之外的其他 OpenAPI schema。
- 引入低于 `1,048,575` 字节的硬字节体积棘轮。

## 设计方案

### 1. `WebShellWorkspaceGitMutateRequest` 因子化

`WebShellWorkspaceGitMutateRequest` 对齐 `WebShellWorkspaceGitReadRequest` 的 Draft 2020-12 写法：

- **顶层 schema**：
  - `"type": "object"`
  - `"unevaluatedProperties": false`
  - `"required": ["requestId", "target", "expectedHead"]`
  - `"properties"`：原样保留 `requestId`、`target`、`expectedHead` 的类型与正则定义。
- **`allOf[0]`（双定位器 `oneOf`）**：
  - 分支 0：`required: ["sessionId"]`，保留原 `sessionId` 正则。
  - 分支 1：`required: ["workspaceId", "cwdRelative"]`，保留原 `workspaceId` 正则及 `cwdRelative` 长度上限与说明文本。
- **`allOf[1]`（5 组互斥操作 `oneOf`）**：
  - `stage` / `unstage`：`operation`、`previewId`、`files`（原样保留 `minItems: 1`、`maxItems: 256`、元素 `additionalProperties: false`、`path` 码点上限与说明、以及 `version` 正则）。
  - `commit`：`operation`、`previewId`、`identity`（`$ref` 指向 `WebShellWorkspaceGitIdentity`）、`message`（保留原码点上限与说明）。
  - `createBranch` / `switchBranch`：`operation`、`refsVersion`、`name`（原分支正则）。
  - `removeRemote`：`operation`、`refsVersion`、`name`（原远端名正则）。
  - `addRemote` / `setRemote`：`operation`、`refsVersion`、`name`（原远端名正则）、`url`（原 GitHub HTTPS 正则）。

#### Draft 2020-12 语义等价性

- **公共字段**：`requestId`、`target`、`expectedHead` 在原有全部 10 个分支中均无条件必填且定义逐字节一致，且与任何定位器或操作专属键均不重叠。
- **定位器互斥**：同时传入 `sessionId` 与 `workspaceId + cwdRelative` 时命中 `allOf[0].oneOf` 的全部 2 个分支而被 `oneOf` 拒绝；传入 `sessionId` 并混带单独的 `workspaceId` 或 `cwdRelative` 时，仅分支 0 通过，Draft 2020-12 规定失败的 `oneOf` 分支丢弃注释，因此多余字段处于未评估状态并被顶层 `unevaluatedProperties: false` 拒绝。
- **操作互斥与跨操作字段拒绝**：5 个操作分支的 `operation` 枚举两两不相交，最多只有一个分支成功；来自其他操作的字段或任意未知属性均未被评估，由顶层 `unevaluatedProperties: false` 拒绝。
- **服务端契约校验器**：`OpenApiContract.java` 基于 `com.networknt.schema` 的 `Dialects.getDraft202012()`（已在 `WebShellWorkspaceGitReadRequest` 上稳定运行 `allOf` + `unevaluatedProperties: false`），其 `collectProperties` 方法同样递归遍历 `properties`、`allOf`、`oneOf` 与 `$ref`。

#### 实测体积收回

| 指标                        | 改动前（`1.199.0`） | 改动后（`1.199.1`） |           变化 |
| --------------------------- | ------------------: | ------------------: | -------------: |
| UTF-8 字节数                |         `1,036,601` |         `1,026,946` | **`-9,655 B`** |
| 距 `1,048,575` 硬上限净空   |            `11,974` |            `21,629` | **`+9,655 B`** |
| 路径数 / 操作数 / Schema 数 |   `239 / 265 / 480` |   `239 / 265 / 480` |            `0` |

### 2. 生成 TypeScript 与 Web Shell 消费方兼容性

运行 `packages/web-shell/scripts/generate-managed-agent-api.mjs` 同步重生成 `packages/web-shell/client/components/managed/generated/managed-agent-api.ts`，仅变动 `components["schemas"]["WebShellWorkspaceGitMutateRequest"]` 一处（由 120 行 10 路扁平联合变为 48 行「公共守卫字段 & (双定位器联合 & 5 操作联合)」，与同文件 `WebShellWorkspaceGitReadRequest` 的生成结构完全一致）。

`packages/web-shell` 消费方逐一核查结果：

- `packages/web-shell` 内无手写源码或单测直接引用 `components["schemas"]["WebShellWorkspaceGitMutateRequest"]` 或 `operations["webShellWorkspaceGitMutate"]`；仅 `generated/managed-agent-api.ts` 声明该类型，且 `managed-agent-api.test.ts` 校验生成文件一致性。
- 所有 `workspaces/git/mutate` 运行时调用链（`client/components/managed/git/index/CommitChanges.tsx`、`client/components/managed/git/refs/BranchesRemotes.tsx`、`managed-workspace-git.ts`、`java-managed-agent-client.ts`、`ManagedWorkspaceGitDialog.tsx`、`use-managed-git-dialog.tsx`、`java-managed-agent-provider.ts`、`managed-agent-provider.ts` 及对应测试）均使用手写 `Exclude<ControlRequest, Preview>`（`Locator & (Guard & Change)`）。
- TypeScript 严格模式程序化校验已证明 `OldMutate ↔ NewMutate ↔ WebShell Exclude<ControlRequest, Preview>` **双向可赋值**，且 `switch (req.operation)` 联合窄化完全通过（0 诊断）。

### 3. 确定性 80 列布局防回退守卫

#### 折行规则与主干基线对齐

对 `main@bcaf798656d3`（`1.199.0`）的实测表明，自 `#23510` 落地后，主干契约文档在「递归 80 列无损折行 + Prettier」下已是 **0 字节差异不动点**（`1,036,601` 字节，包含 `3,608` 个单行纯标量对象与 `506` 个单行嵌套短对象，如 `{ "schema": { "type": "string" } }` 与 `{ "type": "string", "enum": [...] }`）。若按早期 `docs/design/managed-openapi-layout.md` 的纯标量规则强行展开这 `506` 个嵌套短对象，文档会膨胀 `+17,216 B` 至 `1,053,817 B`（直接突破 1 MiB 红线）。

因此 `scripts/check-contract-layout.js` 将当前主干不动点固化为自动守卫：

1. `formatCompactOpenApiJson(value, { printWidth = 80, tabWidth = 2 })`（零外部依赖）递归渲染 JSON：任意对象或数组若 `缩进 + 属性键前缀 + 单行文本 + 尾逗号 <= printWidth` 则单行输出，空容器保持 `{}` / `[]`，超出 80 列则多行展开。
2. `formatContractDocument(rawText, options)` 将折行文本再交由主仓 `prettier.format(..., { parser: 'json' })` 格式化。列宽预算取守卫自身的常量，而非 Prettier 针对该路径解析出的配置：在契约旁（或其上层任意位置）放入改变 `printWidth`/`tabWidth` 的 `.prettierrc` 会被报错而非被采纳，因为采纳它就会把守卫本该守住的净空还回去。
3. `checkContractLayout(filePath)` 逐字节比对磁盘文件与规范输出，发生漂移时报告字节增量与首个差异行。由于 `JSON.parse` 会对重复键去重，含重复键的输入也会因字节差异被同步拦截。

比对的是文档的*规范形*而不只是布局：文本由解析后的值重新序列化，因此整数样键会先枚举、`\uXXXX` 转义会被重新编码、数字字面量会被规范化。仅键序不同的文件会以相同字节数被拒绝，报错信息会点明该原因。

#### 门禁接入与单测结构

- **接入 `scripts/lint.js`（`lanes.prettier`）**：
  - 为何接入 `scripts/lint.js` 而非 `scripts/check-contract-version.js`：
    - `check-contract-version.js` 在 CI 的 `Install dependencies` 之前运行（无 `prettier`），在 `push` 事件跳过，且 `scripts/tests/check-contract-version.test.js` 与 `scripts/tests/sdk-java-workflow.test.js` 使用未折行的合成 JSON 夹具测试它。
    - `scripts/lint.js --prettier` 始终在 Prettier 就绪后运行，同时覆盖改动 `CONTRACT_DOCUMENT` 的 PR 增量扫描与 `main` 全量扫描，**无需修改 `.github/workflows/*.yml`**，保持 `lint.js` 模块导入零副作用（import purity），且完全不动 `runPrettier()` 源码，确保既有 `lint.test.js` 与 `lint-scope.test.js` 全部断言零回归。
  - 作用范围：增量模式下仅当 `scope.prettier` 包含 `CONTRACT_DOCUMENT` 时执行；全量模式下仅当 `process.cwd()` 下存在 `CONTRACT_DOCUMENT` 时执行（不影响 `lint-scope.test.js` 中的合成临时仓库）。
- **单测**：
  - `scripts/tests/check-contract-layout.test.mjs`（`node:test` + `node:assert/strict`）覆盖 80 列边界渲染、真实仓契约 0 字节不动点、Prettier 放行但守卫拦截的未折行负例（合成样例 + 真实契约变异副本）、非法 JSON / 重复键负例、`check-contract-layout.js` 与 `lint.js` 的导入纯净性，以及 `scripts/lint.js --prettier` 在增量/全量模式下的端到端正反联动。
  - `scripts/tests/check-contract-layout.test.js` 为薄 Vitest 桥接（命名匹配 `select-scripts-tests.mjs` 的 `/^check-contract-/` 规则），使 CI 的 `npm run test:scripts` 自动执行上述 `node:test` 套件而无需改动工作流 YAML。

### 已知限制（接受）

- 把受跟踪的契约文件替换为符号链接后，它会掉出增量 `prettier` 作用域，PR 车道因此跳过守卫。合入后的全量运行与 Java 契约门禁都会跟随符号链接并报红，绕过无法存活到合并；关闭该缺口意味着把契约路径复制进零依赖的门禁入口。
- 宽度检测以 UTF-16 code unit 计数，而 Prettier 按显示宽度排版。描述若使用分解形式 Unicode 可能被拒绝（尽管 Prettier 接受），东亚宽字符则可能不被折行。现行契约仅含 ASCII 与破折号。
- `JSON.parse` 会把整数样键排到前面，因此同一对象内混用 `"200"` 与 `"default"` 会以相同字节数被拒绝；失败信息已点明该原因。
- BOM 与深到栈溢出的嵌套会被报错而非格式化；现行文档深度下均不可达。
- AJV 8.20.0 会把 `12` 个 `Object.prototype` 名字（`constructor`、`toString`、… `__proto__`）当作已评估属性而在顶层接受，旧版逐支 `additionalProperties: false` 则拒绝：其 `unevaluatedProperties` 读原型链。服务端校验器两版都拒绝，且服务端要求 keySet 精确相等，因此没有任何请求变得可接受；主干既有的 `WebShellWorkspaceGitReadRequest` 已用同一组合，今日在 AJV 下表现相同。要关闭它需引入 `propertyNames` 兜底，为单个库的缺陷把本 schema 做得比同族更严。

## 验收标准与验证边界

### 本机纯 Node 已验项

- 严格递归 JSON 重复键扫描：`9,728` 个对象，`0` 重复键。
- `node scripts/check-contract-version.js`（`1.199.0` → `1.199.1`）：通过。
- 路径与路由面零漂移：`239` 路径 / `265` 操作与 `HEAD` 完全一致，`managed-surface.txt` 未改动（`0` 漂移），其余 `479` 个 schema 与 `HEAD` 深度相等。
- 等价性矩阵 `129` 例（覆盖 8 操作 × 双定位器及边界最大值的 `25` 个正例、覆盖双/半定位器、缺必填、跨操作混字段、未知属性、正则与码点上限的 `92` 个负例，以及 `12` 个 `Object.prototype` 名字）：在**服务端自身的校验器**上实测——`networknt` 2.0.0、Draft 2020-12、以 `classpath:` 加载并用生产同款 `FAIL_ON_READING_DUP_TREE_KEY` 解析——两种写法 **0 分歧**。AJV 8.20.0 恰在这 `12` 个原型名上与之一致性不同（AJV 接受、服务端拒绝），因为其 `unevaluatedProperties` 会读原型链。
- `@redocly/openapi-core`：前后均为 `248` 条既有诊断（`0` 新增诊断）。
- TypeScript 严格模式程序化校验：`0` 诊断，`OldMutate ↔ NewMutate ↔ WebShell ControlRequest` 双向可赋值。
- `node scripts/check-contract-layout.js`（`1,026,946` 字节，`0` 字节差异）与 `node --test scripts/tests/check-contract-layout.test.mjs`（`11/11` 通过）。
- Prettier 默认模式与 `--experimental-cli` 双模式 `--check`：全部改动与新增文件 `0` 告警。
- 零依赖 CI 元测试（`select-scripts-tests.test.mjs`、`classify-profile.test.mjs`、`pr-test-scope.test.mjs`）：`59/59` 通过，且 `--ci-meta-for-files` 自动选中 `scripts/tests/check-contract-layout.test.js`。

### 待 CI / 后续窗口验证项（本机未执行）

因本机并发窗口约束，本次开发未运行 Java/Maven、Vitest、`npm run build`、Docker 或 VM：

- Java 契约与校验测试套件（`ManagedAgentApiContractTest` —— `gitCommandSchemasRequireUnambiguousLocatorsAndPreconditions` 钉住的是 _inspect_ 的双定位器互斥，对 mutate 只覆盖「缺 `refsVersion`」与分支名规则，因此 mutate 的定位器互斥与跨操作多余字段依赖上文本地矩阵而非该套件；`openApiDocumentFitsGitHubInlineContentLimit`；以及 `ManagedSurfaceCaptureTest` 与 `networknt` Draft 2020-12 运行时校验）。
- Vitest 运行 `scripts/tests/check-contract-layout.test.js`、`scripts/tests/lint.test.js`、`scripts/tests/lint-scope.test.js`、`scripts/tests/check-contract-version.test.js` 及 `packages/web-shell/client/components/managed/managed-agent-api.test.ts`。
- 全仓 `npm run build`、`npm run typecheck` 与 `npm run lint`。
