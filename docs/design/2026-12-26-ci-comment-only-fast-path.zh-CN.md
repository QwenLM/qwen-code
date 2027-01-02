# JS/TS 纯注释变更的 CI 快速通道检测器

[English](2026-12-26-ci-comment-only-fast-path.md) | [简体中文](2026-12-26-ci-comment-only-fast-path.zh-CN.md)

- **状态** 已接入 #18998 的 PR 分类流程。
- **日期**：2026-12-26
- **关联**：PR `#22583`（`docs(sdk,web-shell): align agent identity contract comments with shipped behavior`）

## 问题背景

当一个 PR 仅修改 TypeScript 或 JavaScript 文件中的可读注释或 JSDoc 说明（例如 PR `#22583` 仅调整了 `packages/sdk-protocol`、`packages/sdk-typescript` 与 `packages/web-shell` 中 4 个 `.ts` 文件的 JSDoc 和测试注释）时，当前 CI 仍会触发完整的 TypeScript 构建与测试链路（`test_build`、单元测试分片、无 AK 集成测试及浏览器冒烟），尽管没有任何可执行代码、类型签名或编译器/Linter/测试指令发生变化。

与此同时，任何跳过构建或测试通道的分类器都必须满足严格的正确性约束：**零误报（zero false positives）**。只要把一次真实代码改动、模板字符串改动、正则改动、影响 ASI 的换行改动、JSX 文本节点改动或指令注释改动（`@ts-expect-error`、`@vitest-environment`、`eslint-disable`、`/// <reference` 等）误判为纯注释变更，就会静默绕过必需的测试门禁。

## 目标与非目标

### 目标

1. 在 `.github/scripts/ci/comment-only-diff.mjs` 提供独立、零第三方依赖（仅使用 Node 22 内置模块）的词法级纯注释检测器，使其可在 `classify_pr` 安装 `node_modules` 之前直接运行。
2. 对一切存在歧义、格式损坏、列表截断、超出规模限制或受排除路径保护的输入保证**失败关闭（fail-closed）**，返回 `{ commentOnly: false, reason }`。
3. 保留所有语义/指令注释以及影响自动分号插入（ASI）的换行边界，确保只有真正的非指令注释改动才会判定为等价。
4. 允许惰性 Markdown 文档（排除 `TEST_READ_MARKDOWN`、`CI_META_READ_MARKDOWN` 与 `GITHUB_CI_ONLY_FILES` 之后）与纯注释修改的 JS/TS 文件共同出现。
5. 保留符合条件的 PR 的静态检查和格式检查，并由两项必需检查核对预期的跳过结果。

### 非目标

- 调整评审策略，或改变推送、合并队列和手动运行的行为。
- 不支持非 JS/TS 源码语言（Java、Python、Swift、Rust、CSS、JSON、YAML）。
- 不识别语义等价的代码重构（如局部变量重命名、导入排序等）。

## 为什么基于 Diff Hunk 扫描是不安全的

仅凭统一 diff 片段（`git diff` 的 `+`/`-` 行）判断是否为纯注释改动在数学上是不健全的：

- 位于多行模板字符串（`` `...\n * text\n // text` ``）或 JSX 子节点文本（`<div>// visible text</div>`）中的以 `*` 或 `//` 开头的行，在缺乏整文件词法上下文时看起来与普通注释毫无二致。
- 增删多行块注释（`/*\n*/`）会引入或消除 `LineTerminator`，从而触发或抑制 JavaScript 的自动分号插入（ASI）。
- 某个 hunk 可能只修改了多行指令注释内部的一行（例如 `.js` 文件中含 `@type` 的 JSDoc，或含 `@ts-expect-error` / `@license` 的注释块），而指令关键字位于 diff 上下文窗口之外。

因此，本检测器**始终对每个修改后的 JS/TS 文件的完整 `before` 与 `after` 源文本进行词法分析**。

## 方案设计

### 1. 整文件词法注释剥离器（`stripNonDirectiveComments`）

实现位于 `.github/scripts/ci/comment-only-diff.mjs`，仅依赖 Node 22 内置模块（`node:child_process`、`node:fs`、`node:path`、`node:url`）及同目录下同样仅用内置模块的 `.github/scripts/ci/classify-profile.mjs`：

- **字面量与嵌套上下文**：
  - 单引号 `'...'` 与双引号 `"..."` 字符串（正确处理 `\\`、转义引号与 `\<newline>` 续行；遇到未转义换行或 EOF 立即失败关闭）。
  - 模板字符串 `` `...${ ... }...` ``：通过显式上下文栈追踪任意层级的 `${...}` 嵌套表达式与 `{}` 花括号。模板文本原样保留，绝不剥离其中的 `//` 与 `/*`。
  - 正则字面量 `/.../[flags]` 与除法运算符 `/`、`/=` 消歧：基于前一个有效（非注释）token、属性访问追踪（如 `.` / `?.` 后的关键字 `obj.return / 2`）、圆括号头部追踪（`if`/`while`/`for`/`for await`/`with (...)` 与表达式括号 `(a + b) / 2`）以及 TypeScript 后置非空断言 `!`（`a! / 2`）与前置逻辑非 `!`（`!/re/`）区分。任何真正存在歧义的 `/`（紧跟在 `}`、`++`、`--`、`yield`、`await`、`of` 之后）直接**失败关闭**为 `ambiguous-slash`。
  - JSX/TSX 模式（仅对 `.jsx` 与 `.tsx` 开启）：追踪开始标签（`<Tag ...>`、`<>`）、属性表达式、自闭合标签（`/>`）与匹配的结束标签（`</Tag>`、`</>`）。JSX 子节点文本以 `jsx_text` 原样输出，因此 `<div>// text</div>` 与 `<div>/* text */</div>` 绝不会被当作注释剥离。空 JSX 表达式（`<div>{}</div>`、`<div a={} />`、`<div a={/* note */} />`）、位于歧义语句边界的 JSX（如紧跟 `}` 或 `yield` 之后）、泛型 JSX 组件（`<List<Item> />`）、TS 泛型箭头函数（`<T,>(...)`）或标签不匹配/未闭合均**失败关闭**（`invalid-jsx`、`ambiguous-jsx`、`mismatched-jsx-tag`、`unterminated-jsx`）。
  - 位于文件第 0 字节的 Hashbang（`#!...`）原样保留。
- **必须保留的指令与语义注释（`isDirectiveComment`）**：
  - 三斜线指令（`/// ...`）与法律声明横幅（`/*! ... */`）。
  - TypeScript 编译器与产物发射指令：`@ts-expect-error`、`@ts-ignore`、`@ts-nocheck`、`@ts-check`、`@internal`（`stripInternal: true` 会影响生成的 `.d.ts` 声明）。
  - 测试与 JSX 编译指示：`@vitest-environment`、`@jest-environment`、`@jsx`、`@jsxFrag`、`@jsxImportSource`、`@jsxRuntime`。
  - Linter、格式化、覆盖率、打包器、SourceMap 与许可证指令：`eslint`、`/* global(s) */`、`/* exported */`、`oxlint`、`biome-ignore`、`prettier-ignore`、`istanbul`、`c8 ignore` / 开头为 `c8`、`v8 ignore` / 开头为 `v8`、`node:coverage`、`webpack*`、`@vite-ignore` / `vite-ignore`、`@__PURE__` / `#__PURE__`、`@__NO_SIDE_EFFECTS__` / `#__NO_SIDE_EFFECTS__`、`sourceMappingURL`、`sourceURL`、`@license`、`@preserve`、`SPDX-License-Identifier`、`Copyright `。
  - JSDoc 类型标注（`@type`、`@param`、`@returns`、`@return`、`@typedef`、`@template`、`@satisfies`、`@import`、`@augments`、`@extends`、`@implements`、`@enum`、`@callback`、`@overload`、`@this`、`@readonly`、`@override`、`@public`、`@private`、`@protected`、`@class`、`@constructor`）**仅在**纯 JavaScript 文件（`.js`、`.jsx`、`.mjs`、`.cjs`）中保留，因为 TypeScript `checkJs` 或 JS 工具链会读取它们；在 `.ts`、`.tsx`、`.mts`、`.cts` 中 TypeScript 直接使用 TS 语法而忽略 JSDoc 类型。
  - 保留的指令注释会作为 `directive_comment` token 输出（且不干扰 `/` 消歧的前驱语法状态），因此对任何指令注释的新增、删除、移动或修改都会使 `before !== after`。
- **保留 ASI 换行边界与指令邻接关系的 Token 流比较（`isCommentOnlySourceDiff`）**：
  - 每个输出 token 记录 `{ type, value, hasLineBreakBefore, directiveGapLines, directiveGapHadComment }`（第 `0` 个 token 的 `hasLineBreakBefore` 恒为 `false`，使文件顶部注释的增删可正常通过）。
  - 当紧邻的前一个输出 token 为 `directive_comment` 时，同时记录并比对 `directiveGapLines`（指令之后的精确 `\r\n` / `\n` / `\r` / `\u2028` / `\u2029` 换行数）与 `directiveGapHadComment`（中间是否插入了被剥离的注释）。因此在行级指令（`// eslint-disable-next-line`、`// @ts-expect-error`、`// oxlint-disable-next-line`、`// prettier-ignore`、`/* c8 ignore next */`）与其目标语句之间插入空行或普通注释会失败关闭（`non-comment-diff`），而在指令**上方**修改普通注释仍可正常识别为纯注释改动。
  - 遵循 ECMA-262 §12.4，含任意行终止符（`\n`、`\r`、`\u2028`、`\u2029`）的被剥离多行块注释会将下一个 token 的 `hasLineBreakBefore` 置为 `true`，从而使 `return /*\n*/ x` 对比 `return x` 以及 `return\nx` 对比 `return x` 均判定为 `non-comment-diff`。
  - 按离散 token 比较天然杜绝 token 拼接误报（如 `a + +b` 对比 `a++ b`、`a/* c */b` 对比 `ab`）。

### 2. 文件级与 PR 级准入条件（`isEligibleCodePath`、`isCommentOnlyChange`）

`isCommentOnlyChange(entries, readPair, options)` **仅在**满足以下全部条件时返回 `{ commentOnly: true, reason: 'comment-only', checkedFiles, inertDocFiles }`：

| 检查项               | 阈值 / 规则                                                                                                                                                                 | 失败关闭原因码                                                                             |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| 非空文件列表         | `entries.length > 0`                                                                                                                                                        | `empty-file-list`                                                                          |
| Compare API 截断保护 | `entries.length < 300`（`MAX_COMPARE_FILES`）                                                                                                                               | `file-list-truncated`                                                                      |
| 文件数上限           | `entries.length <= 20`（`DEFAULT_MAX_FILES`）                                                                                                                               | `too-many-files`                                                                           |
| 单文件体积上限       | `before` / `after` 各自 `<= 512 KiB`（`DEFAULT_MAX_BYTES`）                                                                                                                 | `file-too-large`                                                                           |
| 二进制内容保护       | `before` 与 `after` 均不得含 `\0` 字节                                                                                                                                      | `binary-content`                                                                           |
| 惰性文档共存         | 允许满足 `isInertMarkdownFile` 的 `.md` 与代码共存；若无任何代码文件则返回 `false`                                                                                          | `no-code-files`                                                                            |
| 代码文件变更状态     | 每个 JS/TS 文件必须为 `modified`（拒绝 `added`、`removed`、`renamed`）                                                                                                      | `non-modified-code-file`                                                                   |
| 代码路径白名单       | 必须位于 `packages/` 或 `integrations/` 下，且扩展名为 `.ts`、`.tsx`、`.mts`、`.cts`、`.js`、`.jsx`、`.mjs`、`.cjs`                                                         | `outside-product-trees`、`unsupported-extension`                                           |
| 原始文本读取排除     | 排除 `CI_META_READ_EXACT`、`CI_META_READ_PREFIXES`、`TEST_READ_MARKDOWN`、`CI_META_READ_MARKDOWN`、`*.config.*`、`scripts/`、`fixtures/`、`__fixtures__/`、`__snapshots__/` | `excluded-ci-meta-read-path`、`excluded-config-or-fixture-path`、`excluded-test-read-file` |
| Blob 可读性          | `readPair(entry)` 必须无异常返回字符串 `{ before, after }`                                                                                                                  | `read-error`、`missing-blob`                                                               |

### 3. CLI 接口

直接执行脚本时：

```bash
node .github/scripts/ci/comment-only-diff.mjs --base <ref> --head <ref> [--cwd <dir>]
```

脚本通过 `git diff --name-status -z <base> <head>` 获取变更列表，使用 `git show <ref>:<path>` 读取每个符合条件文件的修改前后内容，并将 JSON 判定结果输出到标准输出。

## 风险、局限与缓解措施

1. **`Function.prototype.toString()` 或精确行号断言**：增删或重排注释会改变行号及 `fn.toString()` 的返回文本。所有已知会被 CI 或产品测试按原始文本读取的文件均已通过 `CI_META_READ_EXACT`、`CI_META_READ_PREFIXES`、`fixtures/`、`scripts/` 与 `.github/` 排除；产品代码中极少数依赖精确堆栈行号的测试属于已知窄边界（且合入 `main` 后的 push CI 仍会运行全量套件）。
2. **保守的漏报（假阴性）**：紧跟在 `}`、`++`、`--`、`yield`、`await`、`of` 之后的 `/`、泛型 JSX 标签（`<List<Item> />`）以及 `.tsx` 泛型箭头函数（`<T,>(...)`）会失败关闭为 `commentOnly: false`。这是有意权衡：假阴性只会退回常规 CI，而假阳性会跳过必需门禁。
3. **共享排除规则**。两处选择器都从 `classify-profile.mjs` 读取产品路径排除规则。修改检测器或其测试时运行完整 CI。

## 验证方案与实测证据

### 1. 单元测试套件（`node:test`）

使用纯 Node 22 内置能力验证（`node --check` 与 `node --test .github/scripts/ci/comment-only-diff.test.mjs`）：

- **20/20 项测试全部通过，0 失败**：
  - `.ts` 中的 JSDoc、`//` 与多行 `/* ... */` 注释改动
  - 夹杂真实代码改动时拒绝
  - 字符串字面量、转义引号/反斜杠及含 `//` 与 `/* */` 的多层嵌套模板字符串
  - 正则字面量与除法区分（`/`、`/=`、字符类 `/[a/b]/`、`if (s) /re/`、`obj.return / 2`、TS 后置 `a! / 2` 与前置 `!/re/`）
  - 歧义 `/` 失败关闭（`} /`、`a++ /`、`yield /`、`await /`、`of /`）
  - ASI 换行边界（`return\nx`、`return /*\n*/ x` 对比 `return /* note */ x`）与 token 分隔（`a + +b` 对比 `a++ b`、`a/* c */b` 对比 `ab`）
  - Hashbang `#!...` 保留
  - 全部指令注释保留（`///`、`@ts-*`、`@internal`、`@vitest-environment`、`@jest-environment`、`@jsx*`、`eslint`、`global`、`oxlint`、`biome-ignore`、`prettier-ignore`、`istanbul`、`c8`、`v8`、`node:coverage`、`webpack*`、`@vite-ignore`、`@__PURE__`、`@__NO_SIDE_EFFECTS__`、`sourceMappingURL`、`sourceURL`、`@license`、`SPDX-License-Identifier`、`Copyright `、`/*!`）
  - 行级指令邻接保护（拒绝在指令与目标语句之间插入空行或普通注释，同时允许在指令上方修改普通注释）
  - JSDoc 类型标注在 `.js`/`.mjs`/`.cjs`/`.jsx` 中保留，在 `.ts`/`.tsx`/`.mts`/`.cts` 中剥离
  - JSX/TSX 子节点文本（`<div>// text</div>`、`<div>/* text */</div>`）、JSX 注释 `{/* ... */}`、空 JSX 表达式（`<div>{}</div>`、`<div a={} />`）、歧义 JSX 边界、泛型 JSX 标签与错配标签
  - 未闭合字面量/注释与二进制 `\0` 失败关闭
  - 文件与 PR 级准入：空列表、截断（`>= 300`）、超 `maxFiles`、超 `maxBytes`、新增/删除/重命名代码文件、惰性文档共存、`TEST_READ_MARKDOWN`、`CI_META_READ_*`、配置文件/fixtures/scripts/`.github/`、缺失或抛错的 `readPair`

### 2. 真实 PR `#22583` 实测验证

针对 PR `#22583` 的真实 merge-base（`5501b0f226552f97ee64750abf0033e64e671f4a`）与 head（`bd6b8428882adcab2c6c760d84ee6373673dc329`）执行实测命令：

```bash
node .github/scripts/ci/comment-only-diff.mjs \
  --base 5501b0f226552f97ee64750abf0033e64e671f4a \
  --head bd6b8428882adcab2c6c760d84ee6373673dc329
```

实际输出：

```json
{
  "commentOnly": true,
  "reason": "comment-only",
  "checkedFiles": [
    "packages/sdk-protocol/src/ui/normalizer.ts",
    "packages/sdk-protocol/src/ui/types.ts",
    "packages/sdk-typescript/test/agent-identity.test.ts",
    "packages/web-shell/client/adapters/messageTypes.ts"
  ],
  "inertDocFiles": []
}
```

针对 `origin/main~1..origin/main`（`17bed8095f95cc54fd690501736d3eba5d51425c`，新增了测试文件）的阴性对照输出：

```json
{
  "commentOnly": false,
  "reason": "non-modified-code-file",
  "file": "packages/core/src/managed-runtime/http-managed-session-store.settlement-recovery.test.ts"
}
```

## PR 工作流接入

受信任的基线分类器仅处理分类成功、原本需要完整 CI 的 PR。文件数须与事件一致，最新试合并目标须与事件基线一致。缺少差异片段或改动行中没有可能的注释标记时沿用常规 CI。对其余候选文件，检测器通过 GitHub 读取共同祖先与固定提交上的普通文件，核对提交文件的对象 ID 与比较结果一致，并确认基线顶端的输入与共同祖先相同。识别 TypeScript 和 JSX 指令时忽略大小写。文件模式变更、响应有歧义、文本被截断或读取失败时沿用常规 CI。PR 内容只作为数据读取，查询预算为 20 秒。

确认纯注释变更后，构建、单测分片、无 AK 集成测试分片和浏览器冒烟可一起跳过。完整静态检查继续运行，包括 Prettier、ESLint 和 Oxlint。两项必需的汇总检查仅在静态检查和受信任分类成功后接受跳过结果。两份辅助测试列表都会运行检测器测试。

另一条范围规则覆盖脚本测试和 GitHub 元数据，包括 PR 和 issue 模板。这类测试可能需要编译产物，因此保留原有的构建和单测范围，跳过无 AK 集成测试负载。CI 门禁、本地 Action 和混合产品变更保留集成测试覆盖。重命名须检查新旧两个路径。
