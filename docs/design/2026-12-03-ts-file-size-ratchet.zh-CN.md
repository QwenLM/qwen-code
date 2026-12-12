# TypeScript 生产文件行数棘轮

[English](2026-12-03-ts-file-size-ratchet.md) | [简体中文](2026-12-03-ts-file-size-ratchet.zh-CN.md)

## 状态与范围

- 已实现。完整 TypeScript CI 在 `Lint & Static` 中检出源码并配置 Node 后、安装依赖前执行检查。仅涉及 Java 的改动会跳过此检查。本地、发布和夜间运行的脚本测试也会校验行数上限。
- 日期：2026-12-03
- 范围：`packages/core/src`、`packages/cli/src`、`packages/web-shell/client`、`packages/acp-bridge/src`、`packages/sdk-typescript/src` 以及 `packages/channels/*/src` 下的生产 `.ts` 和 `.tsx` 源码。
- 基线：`origin/main` `d4c162f9e1a`。

## 背景与问题

多个核心 TypeScript / TSX 模块已经膨胀到 1 万至 3 万行以上（`packages/web-shell/client/App.tsx` 31,446 行、`packages/cli/src/acp-integration/session/Session.ts` 21,955 行、`packages/cli/src/acp-integration/acpAgent.ts` 19,615 行、`packages/acp-bridge/src/session-control-plane.ts` 18,357 行、`packages/core/src/config/config.ts` 15,123 行、`packages/cli/src/serve/routes/session.ts` 14,487 行）。虽然 `packages/managed-agent-server` 已有 `ClassSizeRatchetTest` 保护 Java 持久化层与 Broker，但 TypeScript 包此前没有对等守卫：新功能可以在没有任何门禁报错的情况下继续向现有上帝文件追加数百行代码，或让普通文件静默突破 5,000 行。

## 目标与非目标

目标：

- 阻止现有超大 TypeScript / TSX 生产文件（`>= 5,000` 行）继续静默膨胀。
- 阻止未登记的生产文件静默突破 5,000 行阈值。
- 保持检查在 `npm run test:scripts` 中运行快速、跨平台确定且零外部依赖。

非目标：

- 不在本次变更中拆分任何已登记的 35 个超大文件。
- 不覆盖 `packages/harness/**`（在工程收敛期间由独立 Harness 仓库同步）、外部 vendored 包（`packages/cua-driver`、`packages/mobile-mcp`）、测试代码、生成代码以及纯翻译/查表数据文件。

## 设计方案

对标 `packages/managed-agent-server` 的 `ClassSizeRatchetTest`，引入三个产物：

1. `scripts/ts-file-size-ratchet.json` — 纳入版本控制的基线清单，记录 `largeFileThreshold`（`5000`）、`globalMaxLines`（`31446`）以及当前全部 35 个达到或超过 5,000 行生产文件的按文件上限（按路径排序）。
2. `scripts/ts-file-size-ratchet.mjs` — 零依赖 Node 模块（同时支持 CLI 直接运行），遍历上述六个源码根，按换行字节（`0x0a`，与 `wc -l` 一致）统计行数，并执行四条规则与清单完整性校验：
   - **全局上限**：任何纳入度量的生产文件不得超过 `globalMaxLines`。
   - **单文件上限**：任何已登记文件不得超过 `pins` 中记录的上限。
   - **大文件登记阈值**：任何达到或超过 `largeFileThreshold` 行的纳入度量文件都必须已登记。
   - **禁止过期条目**：`pins` 中的每一条都必须映射到实际存在的纳入度量生产文件，且键须按 ASCII 升序排列、上限为不超过 `globalMaxLines` 的正整数。
3. `scripts/tests/ts-file-size-ratchet.test.js` — 使用合成输入验证全部四条规则、路径过滤边界与清单不变量的单元测试，以及针对当前工作树的真实仓库门禁测试。

### 排除范围

以下文件不纳入度量：

- 测试、spec、测试辅助/夹具/mock、类型声明与生成源码（`*.test.ts(x)`、`*.test.*.ts(x)`、`*.spec.ts(x)`、`*.spec.*.ts(x)`、`*.type-test.ts(x)`、`*[.-]test-helper(s).ts(x)`、`*[.-]test-fixture(s).ts(x)`、`*[.-]test-mock(s).ts(x)`、`*[.-]test-utils.ts(x)`、`test-setup.ts`、`testUtils.ts`、`test-tls-cert.ts`、`*.d.ts`、`*.generated.ts(x)`）。
- 非生产目录（`__tests__`、`__mocks__`、`__fixtures__`、`__snapshots__`、`__e2e__`、`fixtures`、`mocks`、`test-utils`、`testUtils`、`generated`、`locales`、`node_modules`、`dist`，以及 `packages/web-shell/client/e2e/` 和 `packages/web-shell/client/test/`）。
- 纯多语言词典（`packages/web-shell/client/i18n*`）以及生成的 UTS #39 易混淆字符查表（`packages/web-shell/client/utils/unicodeConfusables.ts`）。

### 棘轮纪律

上限原则上**只降不升**。当已登记文件瘦身后，在 `scripts/ts-file-size-ratchet.json` 中同步下调其上限（最大文件缩小时同步下调 `globalMaxLines`）；当已登记文件被删除或重命名时，移除其条目。若紧急修复确实无法避免增加已登记文件的净行数，修改清单上限会把膨胀转化为代码评审中显眼的一行 diff，而非静默漂移。

## 约束与风险

- **高频修改文件在合并队列中的摩擦**：对 `App.tsx`、`Session.ts`、`acpAgent.ts`、`config.ts`、`routes/session.ts` 等活跃巨石文件采用零余量锁定，意味着向其净增行数的 PR 必须优先抽离辅助模块或在评审中显式调整上限。该摩擦是有意设计；阈值定为 `5,000` 行（覆盖 3,925 个生产文件中的 35 个，占比不足 1%），不干扰绝大多数常规模块开发。
- **不自动收紧**：与 `ClassSizeRatchetTest` 一致，上限下调通过经过评审的提交显式完成，避免基线静默漂移。

## 验证与验收标准

- 在完整 TypeScript CI 中，生产文件超过行数上限时，`Lint & Static` 会在安装依赖前失败。
- `npx vitest run --config ./scripts/tests/vitest.config.ts scripts/tests/ts-file-size-ratchet.test.js` 全部通过（覆盖四条规则、过滤边界、清单不变量以及真实仓库门禁）。
- `node scripts/ts-file-size-ratchet.mjs` 在干净树上以 `0` 退出，并输出实际度量文件数（`3,925`）与登记数（`35`）。
- `npm run lint:ci` 与 Prettier 格式检查零告警通过。

## 后续演进

- 随着 `App.tsx`、`Session.ts`、`acpAgent.ts`、`config.ts` 与 `serve/routes/session.ts` 逐步拆解，持续下调对应单文件上限及 `globalMaxLines`。
- 待现有 `>= 5,000` 行文件群缩减后，逐步下调 `largeFileThreshold`（例如 `5000 -> 3000 -> 2000`）。

相关设计：[Managed Agent 类大小棘轮](2026-11-04-managed-agent-class-size-ratchet.zh-CN.md)。
