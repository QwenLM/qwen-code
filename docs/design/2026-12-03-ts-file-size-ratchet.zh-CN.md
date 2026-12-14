# TypeScript 生产文件大小守卫

[English](2026-12-03-ts-file-size-ratchet.md) | [简体中文](2026-12-03-ts-file-size-ratchet.zh-CN.md)

## 状态与范围

- 已实现（2026-12-14 演进为 Diff-scoped 增量模式，移除静态精确行数清单）。完整 TypeScript CI 在 `Lint & Static` 中检出源码并配置 Node 后、安装依赖前执行检查。仅涉及 Java 的改动会跳过此检查。
- 日期：2026-12-03（2026-12-14 修订）
- 范围：`packages/core/src`、`packages/cli/src`、`packages/web-shell/client`、`packages/acp-bridge/src`、`packages/sdk-protocol/src`、`packages/sdk-typescript/src`、`packages/serve/src`、`packages/settings/src` 以及 `packages/channels/*/src` 下的生产 `.ts` 和 `.tsx` 源码。

## 背景与问题

多个核心 TypeScript / TSX 模块已经膨胀到 1 万至 3 万行以上（`App.tsx`、`Session.ts`、`acpAgent.ts`、`session-control-plane.ts`、`config.ts`、`routes/session.ts`），若缺少自动化守卫，新功能会持续静默向现有巨石文件追加代码。

2026-12-03 初始版本采用“全仓静态 JSON 基线表（`scripts/ts-file-size-ratchet.json`）+ 每次 PR 全仓扫描”，实际运行中暴露了三类高频摩擦：

1. **全仓连坐**：`main` 上任意一个文件的静态上限算错哪怕 2 行，都会导致所有合并最新 `main` 的无关 PR 在 `Lint & Static` 集体失败。
2. **格式化误伤**：零余量的物理行数统计在 Prettier 折行（例如仅增 4 行、零逻辑变动）时也会阻断 CI，迫使开发者做无意义的凑行数改动。
3. **基线表冲突热点**：多个并发 PR 改动大文件时反复在同一个 JSON 文件上产生合并冲突。

## 目标与非目标

目标：

- 阻止 PR 向现有超大 TypeScript / TSX 生产文件（`> 5,000` 行）大幅净增代码，或新建超过硬上限的生产文件。
- 将 CI 阻断严格限定在当前 PR / push 实际修改或新增的文件上，避免 `main` 既有的超大文件连坐阻断无关 PR。
- 允许在现有大文件中进行小规模 bugfix 与 Prettier 格式化折行，避免机械凑行数。
- 与仓库已有的 Diff-scoped 测试文件大小守卫（`.github/scripts/check-test-file-size.mjs`）保持一致，并在 `npm ci` 之前零外部依赖运行。

非目标：

- 不在本次变更中拆分任何现有超大生产文件。
- 不覆盖 `packages/harness/**`、外部 vendored 包（`packages/cua-driver`、`packages/mobile-mcp`）、测试代码、生成代码以及纯翻译/查表数据文件。

## 设计方案

以 Diff-scoped 增量守卫替代静态基线清单（改造 `scripts/ts-file-size-ratchet.mjs`，删除 `scripts/ts-file-size-ratchet.json`）：

1. **Diff-scoped 增量度量**：
   - 在 CI（`pull_request`、`merge_group`、`push`）中，`ci.yml` 传入 `BASE_SHA`、`HEAD_SHA`、`PR_NUMBER` 与 `GITHUB_TOKEN`。脚本优先在本地执行 `git merge-base`，仅在浅克隆缺失公共祖先时回退到 GitHub Compare API 并按需做一次 `--depth=1 --filter=blob:none` 拉取。
   - 仅评估 diff 中非删除且纳入范围的生产 `.ts`/`.tsx` 文件；`main` 上未被本次改动触碰的文件完全不扫描。
   - 必须提供基线的 CI 事件（`pull_request`、`merge_group`、`push`）在缺少 `BASE_SHA` 时 fail-closed 报错；全零 `BASE_SHA`（新分支首次推送）及 `workflow_dispatch` 干净跳过。
   - 本地不传 `BASE_SHA` 运行时，自动检查工作区相对 `HEAD` 的改动及未追踪生产文件（也支持 `--base <ref>`）；传 `--report` 时输出全仓大文件（`> 2,000` 行）只读盘点并以 `0` 退出。
2. **三档分层规则**（对齐 `check-test-file-size.mjs`）：
   - **绿灯**（`<= 2,000` 行，或净增在以下缓冲内）：静默通过。
   - **黄灯（仅提示，不阻断）**：超过 `2,000` 行的新建文件，或已有 `> 2,000` 行文件单 PR 净增 `>= +80` 行——输出 `::warning` 注解与 Job Summary 表格，建议拆分为 `<stem>-<topic>.ts(x)`。
   - **红灯（阻断 CI）**：超过 `5,000` 行的新建文件，或已有 `> 5,000` 行文件单 PR 净增 `> +30` 行——输出 `::error` 注解与 Job Summary 表格并以退出码 `1` 失败。
   - **维护者逃生口**：当 PR 带有 `large-file-approved` 标签时（仅在存在红灯命中时查询 GitHub REST API），红灯降级为 warning 放行。

### 排除范围

以下文件不纳入度量：

- 测试、spec、测试辅助/夹具/mock、类型声明与生成源码（`*.test.ts(x)`、`*.test.*.ts(x)`、`*.spec.ts(x)`、`*.spec.*.ts(x)`、`*.type-test.ts(x)`、`*[.-]test-helper(s).ts(x)`、`*[.-]test-fixture(s).ts(x)`、`*[.-]test-mock(s).ts(x)`、`*[.-]test-utils.ts(x)`、`test-setup.ts`、`testUtils.ts`、`test-tls-cert.ts`、`*.d.ts`、`*.generated.ts(x)`）。
- 非生产目录（`__tests__`、`__mocks__`、`__fixtures__`、`__snapshots__`、`__e2e__`、`fixtures`、`mocks`、`test-utils`、`testUtils`、`generated`、`locales`、`node_modules`、`dist`，以及 `packages/web-shell/client/e2e/` 和 `packages/web-shell/client/test/`）。
- 纯多语言词典（`packages/web-shell/client/i18n*`）以及生成的 UTS #39 易混淆字符查表（`packages/web-shell/client/utils/unicodeConfusables.ts`）。

## 约束与风险

- **小改动累计漂移**：对既有 `> 5,000` 行文件放宽至单 PR `+30` 行净增缓冲，以换取消除 Prettier 误伤与全仓连坐。长期瘦身进度可通过 `node scripts/ts-file-size-ratchet.mjs --report` 定期追踪。
- **浅克隆安全**：`Check TypeScript file sizes` 位于 `Fetch incremental lint history` 之后，PR 场景下本地 `git merge-base` 可直接命中，不会破坏增量 lint 的浅克隆边界；回退部分克隆路径在 `finally` 中自动清理 `remote.origin.partialclonefilter`。

## 验证与验收标准

- 在完整 TypeScript CI 中，仅修改无关文件的 PR 不受 `main` 上既有超大文件影响。
- 向现有 `> 5,000` 行文件净增 `<= +30` 行（如 Prettier 折行或小修）可以通过；净增 `> +30` 行或新建 `> 5,000` 行文件会在 `Lint & Static` 失败，除非 PR 带有 `large-file-approved` 标签。
- `npx vitest run --config ./scripts/tests/vitest.config.ts scripts/tests/ts-file-size-ratchet.test.js scripts/tests/ci-platform-lanes.test.js` 全部通过。
- `node scripts/ts-file-size-ratchet.mjs --report` 以 `0` 退出并输出当前大文件盘点列表。

## 后续演进

- 待现有 `> 5,000` 行文件群逐步拆解缩减后，将 `HARD_LIMIT_LINES` 从 `5000` 下调至 `3000`。
- 可选在定时巡检任务（非 PR 阻断）中定期输出 `--report` 趋势报告。

相关设计：[Managed Agent 类大小棘轮](2026-11-04-managed-agent-class-size-ratchet.zh-CN.md)。
