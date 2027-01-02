# Diff-scoped 生产目录形态守卫

[English](2026-12-17-folder-shape-guardrail.md) | [简体中文](2026-12-17-folder-shape-guardrail.zh-CN.md)

## 状态与范围

- 状态：已按 CI 提示（advisory）模式实现（CLI 已支持 `--strict` 阻断开关）。完整 TypeScript CI 在 `Lint & Static` 中紧随 `Check TypeScript file sizes` 之后运行 `Check production folder shape`（位于检出代码并配置 Node 之后、安装依赖之前），且仅在 `pull_request` 事件执行。仅涉及 Java 的改动会跳过此检查。
- 日期：2026-12-17
- 范围：复用 `scripts/ts-file-size-ratchet.mjs` 中定义的共享 `SOURCE_ROOTS`（`packages/core/src`、`packages/cli/src`、`packages/web-shell/client`、`packages/acp-bridge/src`、`packages/sdk-protocol/src`、`packages/sdk-typescript/src`、`packages/serve/src`、`packages/settings/src` 以及 `packages/channels/*/src`）下的生产 `.ts` 与 `.tsx` 源码，并复用 `isMeasuredProductionFile` 保持完全一致的排除规则。

## 问题与现状

现有的文件大小守卫（`scripts/ts-file-size-ratchet.mjs`）可防止单个生产文件突破 5,000 行，但并未约束**目录广度**或**扁平前缀堆积**。当贡献者拆分巨石文件或新增功能却未建立聚焦子目录时，扁平目录会持续堆积数十甚至上百个共享同一 kebab-case 前缀的同级文件。

在基线提交 `d05f710ba2e6` 上对当前仓库执行只读盘点（`node scripts/check-folder-shape.mjs --report --json`，实测耗时约 0.2 秒），共扫描 **283** 个目录下的 **4,885** 个生产 TS/TSX 文件：

- **30** 个目录超过 `SOFT_DIR_FILES = 40` 个生产文件（其中 **26** 个超过 `HARD_DIR_FILES = 60`，**4** 个位于 41–60 区间）。
- 共识别出 **73** 组非冗余的 kebab-case 前缀族。

基线时文件数最多的扁平目录：

| 目录                                            | 生产文件数 | 级别             |
| ----------------------------------------------- | ---------: | ---------------- |
| `packages/cli/src/serve/`                       |        350 | `HARD`（`> 60`） |
| `packages/core/src/utils/`                      |        172 | `HARD`（`> 60`） |
| `packages/core/src/services/`                   |        128 | `HARD`（`> 60`） |
| `packages/web-shell/client/components/managed/` |        121 | `HARD`（`> 60`） |
| `packages/web-shell/client/components/`         |        120 | `HARD`（`> 60`） |
| `packages/core/src/tools/`                      |        115 | `HARD`（`> 60`） |
| `packages/cli/src/serve/routes/`                |        110 | `HARD`（`> 60`） |
| `packages/cli/src/ui/hooks/`                    |        110 | `HARD`（`> 60`） |
| `packages/web-shell/client/utils/`              |        101 | `HARD`（`> 60`） |
| `packages/cli/src/ui/opentui/`                  |         99 | `HARD`（`> 60`） |

基线时规模最大的前缀族包括 `packages/cli/src/serve/hosted-*`（91 个文件）、`packages/cli/src/serve/managed-*`（89）、`packages/core/src/services/session-*`（51）、`packages/cli/src/serve/routes/workspace-*`（39）、`packages/cli/src/serve/workspace-*`（26）、`packages/cli/src/serve/routes/session-*`（26，由 `session.ts` 锚定）、`packages/cli/src/serve/channel-*`（20）、`packages/core/src/agents/runtime/workflow-*`（18）、`packages/core/src/tools/mcp-*`（18）以及 `packages/cli/src/serve/daemon-*`（17）。

若缺少自动化的 diff-scoped 目录形态守卫，每次拆分大文件都可能继续把同级文件摊平到同一个超大目录中，而不是沉淀出高内聚的领域子目录。

## 目标与非目标

目标：

- 仅针对当前 PR 存在生产 TS/TSX 文件**净新增**（`added > deleted`）的目录，提示目录广度超标（软目标 `> 40`、硬上限 `> 60`）以及 kebab-case 前缀族堆积。
- 对 `main` 上既有的宽目录保持静默：不触碰的 PR、仅编辑既有文件、删除文件或同目录重命名均不触发提示。
- 在 CI 中先以**纯提示（advisory）**模式上线（灰度期不阻断 PR），同时通过 `--strict` 与既有 `large-file-approved` 标签逃生口为后续升级硬门禁做好准备。
- 保持零第三方依赖（仅依赖 `node:*` 内置模块与 `./ts-file-size-ratchet.mjs`），使检查能在 `Lint & Static` 中位于 `npm ci` / `pnpm install` 之前运行。
- 提供快速（`< 2 s`）的只读 `--report` / `--report --json` 全仓盘点，支撑目录治理与趋势追踪。

非目标：

- 本次变更不迁移或重组 `packages/core`、`packages/cli`、`packages/web-shell` 等包中的任何既有生产文件。
- 不重复单文件行数检查（由 `scripts/ts-file-size-ratchet.mjs` 负责）或测试文件大小检查（由 `.github/scripts/check-test-file-size.mjs` 负责）。
- 在 CI 观测提示信噪比之前，不对 `pull_request` 默认开启阻断失败。

## 设计方案

新增 `scripts/check-folder-shape.mjs`、npm 脚本（`npm run check:folder-shape`）以及 `Lint & Static` 工作流步骤（`Check production folder shape`），并复用 `scripts/ts-file-size-ratchet.mjs` 中的 merge-base 解析、范围判定、注解转义与 GitHub API 辅助函数。

### 1. Diff-scoped 净新增度量模型

- **权威 merge-base 解析**：复用 `scripts/ts-file-size-ratchet.mjs` 的 `withMergeBaseDiff`。在 CI 环境（具备 `GITHUB_TOKEN` 与 `GITHUB_REPOSITORY`）优先通过 GitHub Compare API 获取 `merge_base_commit.sha`（并对 revision 做 URL 编码），仅当本地缺少该提交时按 `--depth=1 --filter=blob:none` 拉取；若前序步骤留下 blobless 基线则自动带部分克隆配置重试 `git diff`，并在 `finally` 清理 `remote.origin.partialclonefilter`。本地运行回退到 `git merge-base`；未传 `BASE_SHA` / `--base` 时检查相对 `HEAD` 的工作区改动与未追踪文件。
- **净新增目录过滤**：通过 `parseNameStatusZ` 解析 `git diff --name-status --no-renames -z` 输出（保留 POSIX 路径中的字面反斜杠，并在注入 `R*`/`C*` 三字段记录时保持解析不失步）。仅统计纳入范围的生产 `.ts`/`.tsx` 文件，且仅当目录满足 `addedFiles.length > deletedFiles.length` 时进入评估：
  - 编辑既有文件、仅新增测试/声明/夹具、删除文件或同目录重命名（`-1` + `+1` = 净增 `0`）均直接跳过该目录。
  - 跨目录搬迁文件（源目录 `-1`、目标目录 `+1`）仅评估目标目录。
- **权威目录文件列表**：
  - 在 diff 模式（`--base` / `BASE_SHA`）下通过 `git ls-tree -z <headSha> -- <dir>/` 读取目标提交的目录树，而非读取工作区磁盘，因此传入历史 `--head` 时能精确度量该历史提交。
  - `parseLsTreeZ` 仅保留普通文件 blob（`100644` / `100755`），排除符号链接（`120000`）、子目录树（`040000`）和 gitlink（`160000`），与工作区及 `--report` 模式使用的 `fs.Dirent.isFile()` 语义保持一致。
  - 最终评估前先将 `addedFiles` 与 `filesAfter`、并将 `deletedFiles` 与合并基线的普通文件清单分别求交集，同时把 git 类型变更（`T`）计入两侧再经过各自交集；由此，删除符号链接不会抵消新增普通文件，普通文件与符号链接之间的双向替换都按实际普通文件计数结算，而已提交或未追踪的符号链接不会误触广度阈值。

### 2. 目录广度与前缀族规则

| 规则           | 触发阈值                                                                                                                   | 默认 CI 模式                                | `--strict` 模式                             | 逃生口                                                                            |
| -------------- | -------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- | ------------------------------------------- | --------------------------------------------------------------------------------- |
| 目录广度软目标 | 净新增目录超过 `40` 个文件（`SOFT_DIR_FILES`）                                                                             | `::warning` + 摘要 `Advisory`（退出码 `0`） | `::warning` + 摘要 `Advisory`（退出码 `0`） | 无                                                                                |
| 目录广度硬上限 | 净新增目录超过 `60` 个文件（`HARD_DIR_FILES`）                                                                             | `::warning` + 摘要 `Advisory`（退出码 `0`） | `::error` + 摘要 `Blocked`（退出码 `1`）    | PR 携带 `large-file-approved` 标签时降级为 `::warning` / `Bypassed`（退出码 `0`） |
| 锚定前缀族     | 净新增目录中存在 `<prefix>.ts(x)` + 至少 `3` 个 `<prefix>-*.ts(x)`（`ANCHORED_PREFIX_MIN_SIBLINGS`），且有新增文件命中该族 | `::warning` + 摘要 `Advisory`（退出码 `0`） | `::warning` + 摘要 `Advisory`（退出码 `0`） | 无                                                                                |
| 无锚定前缀族   | 净新增目录中存在至少 `4` 个 `<prefix>-*.ts(x)`（`UNANCHORED_PREFIX_MIN_SIBLINGS`），且有新增文件命中该族                   | `::warning` + 摘要 `Advisory`（退出码 `0`） | `::warning` + 摘要 `Advisory`（退出码 `0`） | 无                                                                                |

前缀族降噪机制：

- **前缀语法约束**：首段 kebab-case 标识须匹配 `/^[a-z][a-z0-9]+$/`（至少 2 个字符，忽略 `a-foo.ts` 等单字符前缀、`foo--bar.ts` 双连字符以及 PascalCase 组件文件名）。
- **排除通用前缀**：跳过 `GENERIC_PREFIXES`（`use`、`get`、`set`、`index`、`is`、`has`、`create`、`make`、`default`、`common`、`shared`、`base`）。
- **父目录上下文去重**：跳过与所属目录词元（叶子目录为 `src` 时取上一级包名）一致的前缀，兼容单复数变形（`s`、`es`、`y`/`ies`）、连字符拆分词与驼峰拆分词，消除 `goals/goal/`、`hooks/hook/`、`tools/tool/`、`event-inbox/event/`、`cdp-tunnel/cdp/`、`openaiResponsesContentGenerator/responses/`、`channels/dws/src/dws/` 等冗余嵌套建议。
- **最紧公共多段前缀**：当同一前缀族的所有成员共享更多合法 kebab 分段时（例如 `pr-watch-config.ts`、`pr-watch-deps.ts`、`pr-watch-drain.ts`、`pr-watch-hosts.ts`），建议目录收紧为最长公共前缀（`pr-watch/` 而非 `pr/`、`gen-ai/` 而非 `gen/`、`sub-session/` 而非 `sub/`），并重新按收紧后的前缀校验锚定/兄弟数量阈值，避免锚点冲突绕过最小兄弟数要求。

### 3. 输出安全、CLI 契约与 CI 接入

- **安全输出转义**：
  - GitHub Actions 注解（`::warning`、`::error`）统一通过 `escapeAnnotation` / `escapeAnnotationProp` 转义 `%`、`\r`、`\n` 及属性分隔符 `:`、`,`。
  - `GITHUB_STEP_SUMMARY` Markdown 表格单元格通过 `formatMarkdownCodeCell` 转义 `|`、`\r`、`\n` 并按内容中连续反引号长度动态加长外层反引号围栏，防止特殊目录名破坏列结构或注入新行。
- **CLI 参数契约**：支持 `--base <ref>` / `--base=<ref>`、`--head <ref>` / `--head=<ref>`、`--strict`、`--json`、`--report`。缺失参数值、以 `-` 开头的疑似 flag 值、未知参数、缺少 `--base`/`BASE_SHA` 的 `--head`，以及 `--report` 与 `--base`/`--head`/`--strict` 混用，都会直接以退出码 `1` 报错，避免静默忽略参数。`--json` 模式下早退诊断行（用法错误、fail-or-warn 降级、跳过返回）与 PR 标签查询失败告警统一输出到 stderr，stdout 始终输出一份保持相同退出码的 JSON 文档。
- **CI 接入（`.github/workflows/ci.yml`）**：
  - 在 `lint_and_static` 中紧跟 `Check TypeScript file sizes` 之后、位于 `Install dependencies` 之前新增步骤 `Check production folder shape`，执行 `node scripts/check-folder-shape.mjs`。
  - 触发门控与 `Check TypeScript file sizes` 完全一致：`skip_ci != 'true' && github.event_name == 'pull_request' && ci_profile == 'full' && scripts_unit != 'true'`，传入 `GITHUB_TOKEN`、`BASE_SHA`、`HEAD_SHA` 与 `PR_NUMBER`。
  - 由 `scripts/tests/ci-platform-lanes.test.js` 钉死步骤名单（`FULL_PAYLOAD`）、执行顺序、环境变量、`LOAD_BEARING_RUN` 命令与 `PROFILE_GATES` 门控。

## 约束与风险

- **提示模式降级 vs. 严格模式 fail-closed**：默认提示模式下，CI diff 事件（`pull_request`、`merge_group`、`push`）缺失 `BASE_SHA` 或出现临时 git / Compare API 故障时仅输出 `::warning` 并以 `0` 退出，确保灰度期不误阻断 PR；开启 `--strict` 后，同类异常输出 `::error` 并以 `1` 退出。`--strict` 下若查询 PR 标签失败，则打印告警（`--json` 模式下走 stderr）并维持 `bypassed = false`（fail-closed）。
- **历史存量宽目录**：当前仓库已有 26 个目录超过 60 个文件。基于 diff-scoped 净新增过滤，无关 PR 保持完全静默；向这 26 个目录净增文件的 PR 在团队拍板启用 `--strict` 前仅收到提示建议，不会意外变红。
- **跨目录搬迁 vs. 同目录重命名**：`git diff --no-renames` 将搬迁拆成 `D` + `A`，因此把文件从旧宽目录迁往新建聚焦子目录的纯重构在旧目录上 `netAdded <= 0`（跳过），在新子目录上 `netAdded > 0`（只要新子目录未超 40 文件且无内部前缀族即绿灯）。
- **单目录粒度**：前缀族检测按单个目录独立评估，不跨目录归并命名约定。

## 验证计划与验收标准

1. **单测与真实 Git 集成测试**：`scripts/tests/check-folder-shape.test.js` 与同目录的 `scripts/tests/check-folder-shape.edge.test.js`（均控制在 1,000 行以内）覆盖前缀提取、锚定/无锚定前缀族、父目录上下文去重、多段公共前缀收紧、`SOFT_DIR_FILES` / `HARD_DIR_FILES` 精确边界、`parseLsTreeZ` 普通文件 blob 过滤（排除 `120000` 符号链接）、`parseNameStatusZ`（`R`/`C`/`T` 与 POSIX 反斜杠）、Markdown 表格单元格转义、workflow-command 注解转义、循环符号链接目录遍历安全、工作区 `ENOTDIR` 容错、partial-clone `ls-tree` 重试、临时真实 Git 仓库内的绿灯/软提示/硬阻断/标签逃生口/前缀族、开启 `diff.renames=copies` 的同目录重命名、跨目录移动、复制、删除、缩小目录、类型变更、符号链接删除/新增记账、已跟踪符号链接删除后以未跟踪普通文件重建、同路径未追踪重建、含空格路径、detached HEAD、空 diff、浅克隆缺失基线提交、Compare API merge-base 分叉与空载荷、`--base=`/`--head=` 形式、`--head`/`--report` 冲突拒绝、环境变量驱动测量、各 CI 事件缺失 `BASE_SHA`、全零 SHA、`--json` 早退 stdout 纯度、API/标签故障降级、非法 CLI 参数、报告模式宽目录分类与前缀族排序/前 30 截断，以及真实仓库 `--report` / `--report --json` 各自耗时（`< 2 s`）。`scripts/tests/ts-file-size-ratchet.test.js` 覆盖 flag 形态 Compare API merge-base 拒绝与 Compare API revision 百分号编码；`scripts/tests/check-folder-shape.report.test.js` 覆盖 `--report` 扫描失败的结构化错误。
2. **CI 契约与工作流体积检查**：
   - `scripts/tests/ci-platform-lanes.test.js` 钉死新步骤顺序、门控、环境变量与命令。
   - `bash .github/scripts/check-workflow-size.sh` 在工作流体积棘轮余量内通过。
3. **静态检查**：全部新增与修改文件通过 `oxlint`、`eslint` 与 `prettier --check`（0 warnings、0 errors）。
4. **全仓盘点验收**：`node scripts/check-folder-shape.mjs --report` 在 `< 2 s` 内以 `0` 退出，并输出准确的目录广度与前缀族盘点结果。

## 后续演进

- 在 PR CI 中观测 2–4 周提示数量与误报率；如发现新的高噪通用前缀或命名模式，增量微调 `GENERIC_PREFIXES` 或目录上下文去重规则。
- 待头部宽目录（`packages/cli/src/serve/`、`packages/core/src/utils/`、`packages/core/src/services/` 等）明确拆分计划并获维护者确认后，评估是否将 CI 步骤升级为 `node scripts/check-folder-shape.mjs --strict` 以对 `> 60` 文件目录启用硬门禁。
- 可选在定时非阻断仓库巡检中结合 `ts-file-size-ratchet.mjs --report` 同步记录 `--report --json` 趋势指标。

相关设计：[TypeScript 生产文件大小守卫](2026-12-03-ts-file-size-ratchet.zh-CN.md)。
