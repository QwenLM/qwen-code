# TypeScript 生产文件大小守卫

[English](2026-12-03-ts-file-size-ratchet.md) | [简体中文](2026-12-03-ts-file-size-ratchet.zh-CN.md)

## 状态与范围

- 已实现（2026-12-14 演进为 Diff-scoped 增量模式，移除静态精确行数清单）。完整 TypeScript CI 在 `Lint & Static` 中安装依赖前执行检查，且仅在 `pull_request` 事件运行。仅涉及 Java 的改动会跳过此检查。2026-12-14 的跟进补充了无 token 本地预检（`npm run check:file-sizes`、`--local`、`--staged`）、`lint-staged` 接线、测试门禁的 `+50` 缓冲与本地模式，以及「体积结论不再掩盖 lint 车道」的 job 末尾收口。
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
- 将 CI 阻断严格限定在当前 PR 实际修改或新增的文件上，避免 `main` 既有的超大文件连坐阻断无关 PR。
- 允许在现有大文件中进行小规模 bugfix 与 Prettier 格式化折行，避免机械凑行数。
- 与仓库已有的 Diff-scoped 测试文件大小守卫（`.github/scripts/check-test-file-size.mjs`）保持一致，并在 `npm ci` 之前零外部依赖运行。

非目标：

- 不在本次变更中拆分任何现有超大生产文件。
- 不覆盖 `packages/harness/**`、外部 vendored 包（`packages/cua-driver`、`packages/mobile-mcp`）、测试代码、生成代码以及纯翻译/查表数据文件。

## 设计方案

以 Diff-scoped 增量守卫替代静态基线清单（改造 `scripts/ts-file-size-ratchet.mjs`，删除 `scripts/ts-file-size-ratchet.json`）：

1. **Diff-scoped 增量度量**：
   - 在 CI 中该步骤仅在 `pull_request` 事件运行（与同族的 `Check test file size` 一致），`ci.yml` 传入 `BASE_SHA`、`HEAD_SHA`、`PR_NUMBER` 与 `GITHUB_TOKEN`。按 PR 计算的缓冲只能在 PR 上裁决：`PR_NUMBER` 是 `large-file-approved` 逃生口的唯一来源，其它事件都取不到，因此合并后的 `push` 或 `merge_group` 会让 `main` 变红且无从解除；而一次 push 若横跨两个各自合规的 PR，还会把两者的缓冲叠加。当环境中提供 `GITHUB_TOKEN` 与 `GITHUB_REPOSITORY`（即 CI）时，脚本与 `check-test-file-size.mjs` 一致，优先通过 GitHub Compare API 获取权威 `merge_base_commit.sha`，仅在本地缺少该提交时按需做一次 `--depth=1 --filter=blob:none` 拉取；离线本地调用则使用本地 `git merge-base`。
   - 仅评估 diff 中非删除且纳入范围的生产 `.ts`/`.tsx` 文件；`main` 上未被本次改动触碰的文件完全不扫描。
   - 脚本对任何需要基线的 CI 事件（`pull_request`、`merge_group`、`push`）仍在缺少 `BASE_SHA` 时 fail-closed 报错，因此将来重新加上触发事件却忘了传基线不会静默通过；全零 `BASE_SHA`（新分支首次推送）及 `workflow_dispatch` 干净跳过。
   - 本地不传 `BASE_SHA` 运行时，自动检查工作区相对 `HEAD` 的改动及未追踪生产文件（也支持 `--base <ref>`）；传 `--report` 时输出全仓大文件（`> 2,000` 行）只读盘点并以 `0` 退出。
   - `--local [baseRef]` 把范围扩到整条分支：解析出的 merge base（`origin/main` → `main` → `HEAD~1`）对比工作树，覆盖已提交、未提交与未跟踪改动；每次运行点名解析出的 base，并在候选 ladder 落到 `HEAD~1` 时于 stderr 告警。`--staged [files...]` 判定即将提交的内容：不带列表时通过 `git show :path` 读索引，未暂存修改无法掩盖；带列表时（即 `lint-staged` 契约）对这些路径读工作树，因为 lint-staged 只在整条链跑完后才把任务改写写回索引、且期间 stash 隐藏未暂存修改。两种模式复用 `.github/scripts/check-test-file-size.mjs` 的共享工作树/索引 plumbing，并以 `git rev-parse --show-toplevel` 锚定，子目录运行与根目录运行度量到同一改动。
2. **三档分层规则**（对齐 `check-test-file-size.mjs`）：
   - **绿灯**（`<= 2,000` 行，或净增在以下缓冲内）：静默通过。
   - **黄灯（仅提示，不阻断）**：超过 `2,000` 行的新建文件，已有 `> 2,000` 行文件单 PR 净增 `>= +80` 行，以及任何从下方越过 `5,000` 行硬上限的既有文件——输出 `::warning` 注解与 Job Summary 表格，建议拆分为 `<stem>-<topic>.ts(x)`。越界每个文件只会发生一次，因此下文接受的 `+30` 缓冲不会让一个文件无声无息地进入超大文件区间。
   - **红灯（阻断 CI）**：超过 `5,000` 行的新建文件，或已有 `> 5,000` 行文件单 PR 净增 `> +30` 行——输出 `::error` 注解与 Job Summary 表格并以退出码 `1` 失败。
   - **维护者逃生口**：当 PR 带有 `large-file-approved` 标签时（仅在存在红灯命中时查询 GitHub REST API），红灯降级为 warning 放行。该标签也是既定的模块搬迁通道：`--no-renames`（与同族守卫一致）会把「旧路径保留 re-export 桩」的搬迁识别为一个新建的超大文件，因此由搬迁 PR 挂标签，而不是让守卫去实现重命名识别。

### 本地预检、lint-staged 与 CI 编排（2026-12-14 跟进）

- `npm run check:file-sizes`（`scripts/check-file-sizes.mjs`）把生产门禁与测试门禁全部跑完后再汇总退出码，一次调用报出全部超限的生产与测试文件，而不是停在第一个。支持 `--base <ref>`、`--staged [files...]` 与 `--json`；`--json` 兜底携带 guard 的 stderr，机器消费方能区分「策略违规」与「运行损坏」。三个解析器一致拒绝未知参数以及 `--base` 与 `--staged` 的组合。
- 轻量 pre-push 钩子（`scripts/pre-push.mjs`，上游 #20505）在推送前通过两套守卫的 `--base`/`--head` revision 模式离线运行；`npm run check:file-sizes` 是手工与 `lint-staged` 入口，额外提供整分支 `--local` 与待提交 `--staged` 模式。
- 该入口追加在 `lint-staged` 的 `*.{js,jsx,ts,tsx}` 链中 `prettier --write`、`oxlint --fix`、`eslint --fix` 之后，使格式化引起的增长在提交生成前就被拦住。在 lint-staged 16.1.6 上实测：任务改写只在整条链跑完后才进入索引，这正是「带列表的 staged 模式读工作树」的原因。
- 测试门禁硬缓冲从 `+30` 提升到 2,500 行以上净增 `+50`（1,000 行 / `+80` 软告警不变），并获得同样的无 token `--local` / `--staged` 模式、未跟踪文件覆盖、repo-root 锚定，以及对 `-diff`/二进制 numstat 行按 base blob 度量而非丢弃；范围内路径若完全没有 numstat 行则 fail-closed。两套门禁的 summary 表格单元格转义 `|` 与反引号，构造的文件名无法在 job summary 中伪造行。
- `lint_and_static` 中两个体积步骤都带 `continue-on-error: true` 并记录自身 `outcome`；在全部静态车道（ESLint、actionlint、shellcheck/yamllint、Prettier、敏感词、i18n、notices、helper 测试）之后由单独的 `Enforce file size guards` 步骤把任一 `failure` outcome 转为该 job 的结论。此前第一个体积违规就中断 job、把其后所有 lint 发现掩盖，造成 3–4 轮剥洋葱返工。两个步骤都位于 `Fetch incremental lint history` 之上，因为它们以 depth-1 抓取 merge base，否则会嫁接增量 lint 范围所依赖的提交。不新增顶层 job，PR 阶段 CI 预算不变。

### 排除范围

以下文件不纳入度量：

- 测试、spec、测试辅助/夹具/mock、类型声明与生成源码（`*.test.ts(x)`、`*.test.*.ts(x)`、`*.spec.ts(x)`、`*.spec.*.ts(x)`、`*.type-test.ts(x)`、`*[.-]test-helper(s).ts(x)`、`*[.-]test-fixture(s).ts(x)`、`*[.-]test-mock(s).ts(x)`、`*[.-]test-utils.ts(x)`、`test-setup.ts`、`testUtils.ts`、`test-tls-cert.ts`、`*.d.ts`、`*.generated.ts(x)`）。
- 非生产目录（`__tests__`、`__mocks__`、`__fixtures__`、`__snapshots__`、`__e2e__`、`fixtures`、`mocks`、`test-utils`、`testUtils`、`generated`、`locales`、`node_modules`、`dist`，以及 `packages/web-shell/client/e2e/` 和 `packages/web-shell/client/test/`）。
- 纯多语言词典（`packages/web-shell/client/i18n*`）以及生成的 UTS #39 易混淆字符查表（`packages/web-shell/client/utils/unicodeConfusables.ts`）。

## 约束与风险

- **小改动累计漂移**：对既有 `> 5,000` 行文件放宽至单 PR `+30` 行净增缓冲，以换取消除 Prettier 误伤与全仓连坐。这一放宽是维护者的明确取舍，它同时放弃了旧基线表「上限只降不升」的性质：已经越过 `5,000` 行的文件可以每个 PR 继续 `+30`。剩下的可见性只有上文一次性的越界警告与 `node scripts/ts-file-size-ratchet.mjs --report`；趋势追踪见「后续演进」。
- **浅克隆安全**：在 CI 提供 `GITHUB_TOKEN` 与 `GITHUB_REPOSITORY` 时，`measureDiff` 优先查询 GitHub Compare API 获取权威的 `merge_base_commit.sha`，避免在含合并提交的分支上因 `Fetch incremental lint history` 达到加深上限而由本地浅克隆 `git merge-base` 算出非最优祖先（与 `.github/scripts/check-test-file-size.mjs` 保持一致）。若本地尚未包含该提交，则仅对该提交做一次 `--depth=1 --filter=blob:none` 拉取，并在 `finally` 中自动清理 `remote.origin.partialclonefilter`。无 token 的本地离线运行仍直接使用 `git merge-base`。
- **度量 fail-closed**：行数用 `git show` 从 `HEAD_SHA` 读取，并像 diff 一样按部分克隆配置重试一次。本脚本度量的路径都是刚刚由 `diff --numstat` 针对该 revision 列出的，因此 blob 读不到属于度量错误，会让检查失败而不是按 `0` 行计分。
- **配套合入前无自动化全仓 enforcement**：PR 车道只判 diff，`--report` 是只读盘点，因此硬上限之上「单 PR +30」的累计漂移只能按需可见。单测以合成记录断言守卫规则而非活树，因为活树断言会在并发合入耗尽缓冲时让 `main` 与所有无关 PR 变红。把漂移追踪重新自动化是配套 hygiene 变更的职责；在其合入前这是维护者手工扫描，而不是 CI 结论。

## 验证与验收标准

- 在完整 TypeScript CI 中，仅修改无关文件的 PR 不受 `main` 上既有超大文件影响。
- 向现有 `> 5,000` 行文件净增 `<= +30` 行（如 Prettier 折行或小修）可以通过；净增 `> +30` 行或新建 `> 5,000` 行文件会在 `Lint & Static` 失败，除非 PR 带有 `large-file-approved` 标签。
- 该步骤限定在 `pull_request`，因此合并后发往 `main` 的 `push` 不会因拿不到逃生口标签而失败。
- `npx vitest run --config ./scripts/tests/vitest.config.ts scripts/tests/ts-file-size-ratchet.test.js scripts/tests/ci-platform-lanes.test.js` 全部通过。
- `node scripts/ts-file-size-ratchet.mjs --report` 以 `0` 退出并输出当前大文件盘点列表。
- `npm run test:scripts:unit -- scripts/tests/ts-file-size-ratchet.test.js scripts/tests/check-file-sizes.test.js scripts/tests/ci-platform-lanes.test.js scripts/tests/workflow-size.test.js` 与 `node --test .github/scripts/check-test-file-size.test.mjs` 全部通过，含两套门禁 `--local` / `--staged` 的真实临时 git 仓库运行、`+50` / `+51` 测试边界、真实执行的收口步骤脚本体，以及 symlink 调用验收用例。
- `npm run check:file-sizes` 在干净分支以 `0` 退出；两侧同时超限时一次报全；真实 `lint-staged` 链会拦住超缓冲的 Prettier 折行、放行无关暂存文件。

## 后续演进

- 待现有 `> 5,000` 行文件群逐步拆解缩减后，将 `HARD_LIMIT_LINES` 从 `5000` 下调至 `3000`。
- 可选在定时巡检任务（非 PR 阻断）中定期输出 `--report` 趋势报告。这是唯一能让上文「单 PR `+30` 累计漂移」长期可见的机制，且因为要新增 CI 车道，需要维护者拍板。
- 为守卫补上重命名识别，使「旧路径保留 re-export 桩」的模块搬迁不再被当成新建超大文件；在此之前这类 PR 走 `large-file-approved` 标签。

相关设计：[Managed Agent 类大小棘轮](2026-11-04-managed-agent-class-size-ratchet.zh-CN.md)。
