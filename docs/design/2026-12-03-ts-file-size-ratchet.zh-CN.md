# TypeScript 生产文件行数棘轮

[English](2026-12-03-ts-file-size-ratchet.md) | [简体中文](2026-12-03-ts-file-size-ratchet.zh-CN.md)

## 状态与范围

- 已实现。在 Pull Request 上，`Lint & Static` 于安装依赖前执行 **diff 范围内**的生产文件门禁（`node scripts/ts-file-size-ratchet.mjs --diff`）；仅涉及 Java 的改动会跳过此检查。全仓四条规则扫描仍是该脚本无参数运行时的默认行为，供手工调用；把全仓漂移检测重新自动化是配套 hygiene 变更的职责，在其合入前并不存在。`npm run check:file-sizes` 可在本地无 token 运行两套文件体积门禁。
- 日期：2026-12-03（2026-12-14 增加 diff 范围内 enforcement 与统一本地入口）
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

对标 `packages/managed-agent-server` 的 `ClassSizeRatchetTest`，引入以下产物：

1. `scripts/ts-file-size-ratchet.json` — 纳入版本控制的基线清单，记录 `largeFileThreshold`（`5000`）、`globalMaxLines`（`31446`）以及当前全部 35 个达到或超过 5,000 行生产文件的按文件上限（按路径排序）。
2. `scripts/ts-file-size-ratchet.mjs` — 零依赖 Node 模块（同时支持 CLI 直接运行），遍历上述六个源码根，按换行字节（`0x0a`，与 `wc -l` 一致）统计行数，并执行四条规则与清单完整性校验：
   - **全局上限**：任何纳入度量的生产文件不得超过 `globalMaxLines`。
   - **单文件上限**：任何已登记文件不得超过 `pins` 中记录的上限。
   - **大文件登记阈值**：任何达到或超过 `largeFileThreshold` 行的纳入度量文件都必须已登记。
   - **禁止过期条目**：`pins` 中的每一条都必须映射到实际存在的纳入度量生产文件，且键须按 ASCII 升序排列、上限为不超过 `globalMaxLines` 的正整数。
3. `scripts/tests/ts-file-size-ratchet.test.js` — 使用合成输入验证全部四条规则、路径过滤边界与清单不变量的单元测试，以及对真实清单的结构性校验。它**不再**针对工作树断言全仓扫描结果：在没有合并队列的情况下，并发合入耗尽某个零余量 pin 会让该断言在 `main` 以及所有无关 PR 的单测分片上形成红墙。
4. `evaluateProductionFileDiff(manifest, records)` — 同一模块导出的纯函数式 diff 范围内评估器，记录结构（`path`、`status`、`headLines`、`added`、`deleted`）与 `.github/scripts/check-test-file-size.mjs` 对齐。
5. `scripts/check-file-sizes.mjs` — 统一本地入口（`npm run check:file-sizes`），两套门禁全部跑完后再汇总退出码。

### diff 范围内的 enforcement

只判定本次改动触碰的文件，且只判定其中纳入度量的生产文件。文件一旦已登记在清单中、或行数已达到/超过 `largeFileThreshold`（5,000 行），即视为**大文件**。三种情况阻断：

1. 新建文件达到或超过 5,000 行。
2. 原本未登记且低于 5,000 行的已有文件，被本次改动推到 5,000 行及以上。
3. 已经是大文件者，本次改动的净增行数超过 `MAX_LARGE_FILE_NET_GROWTH`（`+15` 行）。

减行、零增长以及 `+15` 以内的增长始终放行，因此零余量的 pin 不再阻断合理的小幅修改。清单从未登记的大文件（main 侧漂移）只按本次改动自身的净增判定——无关 PR 绝不会因为他人的漂移而变红。`large-file-approved` 标签可豁免阻断结论，与测试门禁的 `large-test-approved` 对应。

该门禁提供三种模式，外加原有的全仓默认行为：

- `--diff` — CI PR 模式。读取 `GITHUB_TOKEN`、`BASE_SHA`、`HEAD_SHA`、`GITHUB_REPOSITORY`、`PR_NUMBER`；通过 compare API 解析 merge base，并使用与测试门禁一致的 depth-1 partial-clone 兜底；缺少必要环境变量或测量异常时 fail-closed；输出 `GITHUB_STEP_SUMMARY` 表格与 Actions annotations。
- `--local [baseRef]` — 将解析出的 merge base（`origin/main` → `main` → `HEAD~1`）与工作树对比，覆盖已提交、未提交与未跟踪改动（未跟踪的范围内文件按新建判定）。无需 token、无需网络。每次运行都会点名解析出的 base；当候选 ladder 落到 `HEAD~1` 时在 stderr 告警「只判定最后一个提交」，显式 `baseRef` 则短路 ladder 且不告警。
- `--staged [files...]` — 不带文件列表时，将 `HEAD` 与暂存区对比，并通过 `git show :path` 读取暂存内容，因此未暂存的修改无法掩盖即将提交的内容。带列表时（即 `lint-staged` 的契约），改为对这些路径将 `HEAD` 与工作树对比。在 lint-staged 16.1.6 上实测：任务改写只在**整条链跑完之后**才进入索引，且未暂存修改在此期间被 stash 隐藏，因此任务执行期间工作树才是即将提交的内容，而索引仍是格式化前的内容。此时若读索引，就会放过 `prettier --write` 折行带来的超限增长。

所有模式的行数都保持 `wc -l` 口径（`countNewlines`），与清单上限的单位一致。路径以 `git rev-parse --show-toplevel` 锚定，因此从子目录运行与从根目录运行度量到同一改动。大文件/已登记文件的纯改名通过启用 rename 检测的 name-status 配对并携带 pin 血缘：内容相同的移动为零增长，带编辑的移动按源文件尺寸判定。`-diff` 属性或二进制 numstat 行（`-\t-\tpath`）改为对 base blob 直接度量而非丢弃；范围内路径若完全没有 numstat 行则 fail-closed。Summary 表格单元格转义 `|` 与反引号，构造的文件名无法在 job summary 中伪造行。

### CI 编排：消除早退

`lint_and_static` 中两个体积步骤都带 `continue-on-error: true` 并记录自身 `outcome`；在全部静态检查（ESLint、actionlint、shellcheck/yamllint、Prettier、敏感词、i18n、notices、helper 测试）之后，由单独的 `Enforce file size guards` 步骤把任一 `failure` outcome 转为该 job 的最终结论。此前第一个体积违规就会中断 job，把其后的所有 lint 发现全部掩盖，造成 3–4 轮剥洋葱式返工。两个步骤都保持在 `Fetch incremental lint history` 之上，因为它们会以 depth-1 抓取 merge base，否则会嫁接增量 lint 范围所依赖的那个提交。不新增顶层 job，因此 PR 阶段 CI 预算不变。

### 统一本地入口

`npm run check:file-sizes` 依次运行生产门禁与测试门禁，打印两份报告，任一失败即以非零退出——一次调用暴露全部超限文件。支持 `--base <ref>`、`--staged [files...]` 与 `--json`，并追加在 `lint-staged` 的 `*.{js,jsx,ts,tsx}` 链中 `prettier --write`、`oxlint --fix`、`eslint --fix` 之后，使格式化引起的行数增长在提交生成前就被拦住。测试门禁的硬缓冲为 2,500 行以上净增 `+50` 行（1,000 行 / `+80` 的软告警不变）。

### 排除范围

以下文件不纳入度量：

- 测试、spec、测试辅助/夹具/mock、类型声明与生成源码（`*.test.ts(x)`、`*.test.*.ts(x)`、`*.spec.ts(x)`、`*.spec.*.ts(x)`、`*.type-test.ts(x)`、`*[.-]test-helper(s).ts(x)`、`*[.-]test-fixture(s).ts(x)`、`*[.-]test-mock(s).ts(x)`、`*[.-]test-utils.ts(x)`、`test-setup.ts`、`testUtils.ts`、`test-tls-cert.ts`、`*.d.ts`、`*.generated.ts(x)`）。
- 非生产目录（`__tests__`、`__mocks__`、`__fixtures__`、`__snapshots__`、`__e2e__`、`fixtures`、`mocks`、`test-utils`、`testUtils`、`generated`、`locales`、`node_modules`、`dist`，以及 `packages/web-shell/client/e2e/` 和 `packages/web-shell/client/test/`）。
- 纯多语言词典（`packages/web-shell/client/i18n*`）以及生成的 UTS #39 易混淆字符查表（`packages/web-shell/client/utils/unicodeConfusables.ts`）。

### 棘轮纪律

上限原则上**只降不升**。当已登记文件瘦身后，在 `scripts/ts-file-size-ratchet.json` 中同步下调其上限（最大文件缩小时同步下调 `globalMaxLines`）；当已登记文件被删除或重命名时，移除其条目。若紧急修复确实无法避免增加已登记文件的净行数，修改清单上限会把膨胀转化为代码评审中显眼的一行 diff，而非静默漂移。

## 约束与风险

- **无合并队列下的并发合入**：全仓扫描在 CI 时刻读取清单、也在 CI 时刻读取工作树，但两者只在合入时刻才对账。在几十个并行 PR 的情况下，一次合入耗尽某个零余量 pin，就会让所有触碰该文件的在途 PR 因为自身 diff 之外的原因变红——`main` 自身也会在该合入与下调上限的跟进之间变红。diff 范围内判定消除了这层耦合：PR 只按自身净增被评判，`+15` 的余量吸收对已登记巨石文件（`App.tsx`、`Session.ts`、`acpAgent.ts`、`config.ts`、`routes/session.ts`）的常规修改。大幅膨胀仍须抽离辅助模块到兄弟文件，或显式提出经过评审的上限变更。阈值仍为 `5,000` 行（占纳入度量生产文件不足 1%），不干扰绝大多数常规模块开发。
- **配套合入前全仓漂移按需执行**：本变更不留下任何自动化的全仓 enforcement——PR 车道只判 diff，单测断言清单自身不变量（pin 有序、上限为正、每个 pin 都是活的可度量路径、`globalMaxLines` 不低于最大 pin）而非工作树。`node scripts/ts-file-size-ratchet.mjs` 仍是随时可用的全量扫描；配套 hygiene 变更负责把漂移检测与收紧重新自动化。在其合入前，零余量文件上的累积超限靠维护者手工扫描，而不是 CI 结论。
- **本次变更不自动收紧**：与 `ClassSizeRatchetTest` 一致，上限下调通过经过评审的提交显式完成，避免基线静默漂移。

## 验证与验收标准

- 在 Pull Request 上，生产或测试文件体积的阻断结论通过 `Enforce file size guards` 使 `Lint & Static` 失败，且发生在其余所有静态车道报告之后。
- `npm run test:scripts:unit -- scripts/tests/ts-file-size-ratchet.test.js scripts/tests/check-file-sizes.test.js` 全部通过：合成输入下的四条全仓规则与过滤边界、diff 范围内规则（`+15` 放行 / `+16` 阻断、跨阈值、新建大文件、无关漂移不连坐），以及在真实临时 git 仓库中运行 `--local`、`--staged`、`--diff`（含 `large-file-approved` 豁免）。
- `node --test .github/scripts/check-test-file-size.test.mjs` 全部通过，含 `+50` / `+51` 边界、无 token 的本地模式，以及真实执行的收口步骤脚本体。
- `npm run check:file-sizes` 在干净分支上以 `0` 退出；两侧同时超限时一次报全。
- `node scripts/ts-file-size-ratchet.mjs` 在干净树上仍以 `0` 退出，并输出实际度量的生产文件数与登记数。
- `.github/scripts/check-workflow-size.sh`、`npm run lint:ci` 与 Prettier 格式检查零告警通过。

## 后续演进

- 随着 `App.tsx`、`Session.ts`、`acpAgent.ts`、`config.ts` 与 `serve/routes/session.ts` 逐步拆解，持续下调对应单文件上限及 `globalMaxLines`。
- 待现有 `>= 5,000` 行文件群缩减后，逐步下调 `largeFileThreshold`（例如 `5000 -> 3000 -> 2000`）。
- 配套变更把 pin 基线按 50 行台阶圆整，并让 hygiene workflow 自动收紧。它只触碰清单、step-down 脚本与 `repo-hygiene.yml`，因此两个变更文件零交集、可任意顺序合入；本变更保持全部既有导出（`SOURCE_ROOTS`、`toPosixPath`、`isMeasuredProductionFile`、`countNewlines`、`measureProductionFiles`、`evaluateRatchet`、`loadDefaultManifest`）签名与行为不变，供其直接复用。

相关设计：[Managed Agent 类大小棘轮](2026-11-04-managed-agent-class-size-ratchet.zh-CN.md)。
