# TypeScript 文件体积棘轮：50 行台阶基线与每周自动收紧

[English](2026-12-14-ts-file-size-ratchet-step-down.md) | [简体中文](2026-12-14-ts-file-size-ratchet-step-down.zh-CN.md)

## 状态与范围

- 本次变更已实现。清单转换为 50 行台阶，每周的 `Repo Hygiene Patrol` 从 **agent 运行前的可信副本**执行确定性收紧脚本并发布漂移报告。
- 日期：2026-12-14
- 基线：从 `origin/main` `fe19dc6635b7` 切出；其后随 main 前进合并两次，每次都在合并树上重新基线化网格。
- 范围：`scripts/ts-file-size-ratchet.json`、新增 `scripts/ratchet-step-down.mjs` 及其测试套件、`.github/workflows/repo-hygiene.yml` 中新增的一个步骤 + 两条 `write_file` deny + 既有可信门预置步骤的扩展、其元测试，以及本双语文档。
- 门禁本体（`scripts/ts-file-size-ratchet.mjs`）、它的规则与它的测试套件**均未改动**。本次变更只移动门禁读取的数值，并新增一条经过评审的自动化来维护它们。

## 问题

[2026-12-03-ts-file-size-ratchet](2026-12-03-ts-file-size-ratchet.zh-CN.md) 引入的棘轮锁定的是精确行号。在基线提交上实测：

- 35 个被 pin 的文件，4,373 个被度量的生产文件。
- 7 个 pin 处于**零余量**（`ceiling == actual`），例如 `packages/cli/src/ui/AppContainer.tsx` 的 5,900 与 `packages/channels/base/src/ChannelBase.ts` 的 8,599。
- 35 个 pin 中有 21 个（60%）余量 `<= 10` 行。

天花板由恰好瘦身了某个文件的业务 PR 手工下调。在没有 Merge Queue、几十条分支并行的情况下，这带来三类反复出现的故障：

1. **同一行清单上的合并冲突。** 两条都改动 `App.tsx` 的分支都要编辑同一个 pin；后合入的那条会在一个与自身目的无关的文件上冲突。
2. **在陈旧分支上算出的倒挂 pin。** 分支度量自己的树、写入 pin，然后在另一条分支已经让同一文件长大之后合入。此时 pin 低于真实行数，`main` 对后续每个 PR 都变红（实测：`#19948` → `#20424`）。
3. **救火 PR。** 每次倒挂都需要自己的一行修复 PR，而这个 PR 又与下一条分支竞速。

摩擦本身不是棘轮的本意——阻止静默膨胀才是——问题出在**粒度**：瘦身 3 行就强制产生一次清单编辑，而超出精确 pin 1 行就打红 `main`。

## 目标与非目标

目标：

- 给每个 pin 一份有界、可预期的余量，让日常抖动完全不产生清单编辑。
- 把收紧从业务 PR 移交给一条确定性、经评审、每周运行的自动化。
- 报告超出天花板的文件，但不让报告本身成为阻断性失败。
- 与并行推进的 PR diff-scoped 门禁工作严格正交：零共享文件，任意合入顺序都能绿灯落地。

非目标：

- 拆分任何被 pin 的文件。35 个巨型文件保持原样；本次变更只重新设定它们的天花板基线。
- 改动四条棘轮规则、度量过滤条件、`largeFileThreshold`（`5000`）或门禁脚本。
- 为吸收增长而自动抬高天花板。漂移作为拆分债务继续可见。
- 新增 workflow job、模型调用或新依赖。

## 设计

### 台阶天花板

```js
export const DEFAULT_STEP = 50;
export function stepCeiling(lines, step = DEFAULT_STEP) {
  return Math.ceil((lines + 1) / step) * step;
}
```

`+ 1` 让结果**严格大于** `lines`，因此余量恒在 `1..step` 之间，绝不为 `0`。恰好落在台阶线上的文件仍然获得一整个台阶：`5900 -> 5950`、`8599 -> 8600`、`19443 -> 19450`、`31226 -> 31250`。

### 更新算法

`computeRatchetUpdate(manifest, sizes, { step = DEFAULT_STEP, initialize = false })` 是关于清单与实测尺寸的纯函数。它复用门禁自己的 `loadDefaultManifest` 与 `measureProductionFiles`，因此两个工具对「什么被度量」永远不可能产生分歧。

周更模式（`initialize: false`，默认）遍历每个已有 pin：

| 条件                            | 动作                         | 报告分类                                            |
| ------------------------------- | ---------------------------- | --------------------------------------------------- |
| 文件不再被度量                  | 移除该 pin                   | `removedStale`                                      |
| `actual > ceiling`              | **保留原天花板**             | `drifted`（`{ file, actual, ceiling, excess }`）    |
| `stepCeiling(actual) < ceiling` | 下调到 `stepCeiling(actual)` | `steppedDown`（`{ file, actual, previous, next }`） |
| 其余情况                        | 保持不变                     | —                                                   |

`candidate < ceiling` 这个比较就是滞回：不足一个台阶的瘦身什么都不改，因此一个在几行之间反复抖动的文件永远不会搅动清单。天花板一旦落在台阶上，每次收紧都按整台阶移动。

未被 pin 且 `>= largeFileThreshold` 的被度量文件按 `stepCeiling(actual)` 纳入并记入 `newlyLarge`——**除非**该台阶天花板会超过当前 `globalMaxLines`。这类文件记入 `overGlobal` 并**保持未 pin**：门禁本就会因它失败（规则 3），纳入它会在自动提交的 PR 里静默把 main 的债务洗绿并放松全局天花板。因此周更模式既不抬高任何 pin，也不抬高全局天花板。pin 键按 ASCII 升序重排，`globalMaxLines` 更新为 `Math.max(largeFileThreshold, ...Object.values(nextPins))`，满足 `evaluateRatchet` 的全部不变量，并让全局天花板在最高文件瘦身时同步下降。

一次性模式（`initialize: true`）对每个已有 pin 无条件应用 `stepCeiling(actual)` 并纳入超全局文件，同时做相同的 stale 清理、排序与全局天花板同步。因为它可能把 pin **抬高**到台阶上，这些移动单独记入 `roundedUp`，不混进 `steppedDown`；周更报告永远不渲染该分节。

### CLI

`node scripts/ratchet-step-down.mjs [--step <n>] [--write] [--initialize] [--json] [--markdown] [--summary-file <path>] [--repo-root <path>]`

- `--step` 只接受十进制整数字面量（默认 `50`）。其余一律以 `1` 退出——非正数、小数、缺值，以及 `Number()` 会强转的拼写如 `1e3`、`0x32`、`+50`、`050`。
- `--write` **仅在清单确实发生变化时**写回 `<repo-root>/scripts/ts-file-size-ratchet.json`（2 空格缩进 + 尾随换行）；无变化的运行不触碰该文件。
- `--repo-root` 指定要度量与改写的树，默认为脚本自身所在目录的上一级。巡检显式传入 workspace，因为它执行的是位于 workspace 之外的预置副本。
- `--json` 输出 `{ step, initialize, changed, wrote, previous, manifest, steppedDown, roundedUp, removedStale, newlyLarge, overGlobal, drifted }`。
- `--markdown` 打印报告；`--summary-file` 把同一文本写入指定路径。
- **漂移以 `0` 退出。** 报告是建议性的：门禁本身已经会因文件超量而失败，周更巡检不该为它没有制造的债务变红。

Markdown 报告每个分类一个分节——Step-downs、Removed stale pins、Newly large files、Drifted files（非阻断）——外加仅初始化时出现的 rounded-up 分节与非空时的 over-global 分节，每节带计数与表格，可直接粘贴进 `GITHUB_STEP_SUMMARY` 或 PR 正文。

### 转换与合并再基线

基线提交上的一次性转换（`--initialize --write`）把 15 个 pin 下调、19 个上台阶，收回 1,026 行陈旧余量（总和 343,576 → 342,550），并让所有 pin 脱离零余量。

本 PR 开放期间 main 前进并三次手改同一清单（#20337、#20428、#20477）。每次合并都在**合并后**的树上重跑转换，并对 main 自身变红的文件采用一条规则：

- 若 main 的 pin 覆盖 main 自己的行数（经评审的抬高或陈旧偏高），按合并树实测上网格：`stepCeiling(合并后 actual)`。
- 若 main 的 pin **低于** main 自己的行数（main 自坏），则**逐字继承、不上网格**，使本 PR 既不吸收也不加深该债务。当前即 `packages/web-shell/client/App.tsx`（main pin 31,354 对 main 实测 31,376）。

相对当前 main 的净效果（35 pins）：

| 指标             | main     | 本 PR               |
| ---------------- | -------- | ------------------- |
| 零余量 pin 数    | 7        | 0                   |
| 余量区间         | −22..873 | 1..50（非漂移 pin） |
| 全部天花板之和   | 343,501  | 342,654（−847）     |
| `globalMaxLines` | 31,354   | 31,354（继承）      |

11 个下调、22 个圆整上台阶、2 个不变；唯一漂移 pin 是继承的 `App.tsx` 债务。圆整的净效果是**收紧**：台阶给每个文件最多增加 50 行余量，同时收回 847 行累计陈旧余量。

再基线之后，周更模式报告 `0 stepped down, 0 stale removed, 0 newly large` 且不写盘；报告里唯一的条目是继承的漂移。

### 每周自动化

在 `.github/workflows/repo-hygiene.yml` 既有 `fix` job 内新增一个步骤 `Step down file-size ratchet`，位置在 salvage 步骤**之后**、`Gate on agent outcome` **之前**：

1. 若工作树脏，立即以 `0` 退出——脏树是门禁要报告并 salvage 的失败，本步骤不得抢在前面破坏那套记账。
2. 关闭 hooks、设置 bot 提交身份，然后**先定分支**：agent 产出了分支就 checkout 它，否则 `git switch -c <branch> origin/main`。先定分支再度量，可把非默认 ref 上的 `workflow_dispatch` 挡在天花板计算之外。
3. 执行 **agent 运行前的预置副本**（`${RUNNER_TEMP}/trusted-ratchet/ratchet-step-down.mjs`，由既有 `Stage trusted gates` 步骤连同它 import 的门禁模块一起预置），带 `--repo-root "${GITHUB_WORKSPACE}" --write --summary-file …`，并把报告追加到 `GITHUB_STEP_SUMMARY`。每次巡检都执行，包括安静周。
4. 若清单未变化，以 `0` 退出。
5. 否则**只**提交 `scripts/ts-file-size-ratchet.json`。
6. **仅当该提交是分支唯一提交**（`git rev-list --count origin/main..HEAD == 1`）才回填 `pr-title.txt` / `pr-body.md`。堆叠周里文案归 agent 所有；编造纯棘轮文案会给它的生产修复贴错标签，并让门禁放过违反契约的 agent 运行。报告追加到已有正文。

两道独立防线关闭宿主执行路径：本步骤绝不运行 workspace 副本（fix agent 可以改写它，因为 `scripts/*.mjs` 原先不在 deny 列表内），并且 `write_file(scripts/ratchet-step-down.mjs)` / `write_file(scripts/ts-file-size-ratchet.mjs)` 现在被直接 deny。缺了它们，被提示注入的 agent 可以提交一个带后门的脚本，让它在门禁上限与无网络沙箱验证**之前**于裸 runner 上执行，并经 `GITHUB_PATH` 触及带 PAT 的推送。

放在门禁之前正是「无发现周」能工作的原因：门禁随后看到一个带提交与两份 PR 文件的分支，报告 `result=fixes`，既有的沙箱验证与 publish 步骤原样运行。下游条件、权限与 job 均未改动。该提交是 1 个生产文件、最多 72 行 diff（35 个 pin 加全局天花板，各计一次删除与一次新增），落在门禁的 `MAX_FILES_PER_FIX='3'` / `MAX_LINES_PER_FIX='100'` 上限之内。

该步骤是纯 Node 脚本：无模型调用、无 token 成本、无新增 job，也不改动该 job 的 `contents: 'read'` 权限或携带 PAT 的推送路径。它原样继承 `fix` job 的既有前置条件：scan 成功、没有已打开的 hygiene PR、github-hosted runner。因此 scan 被阻断的那一周仍然跳过收紧，`dry_run` 仍然只验证而不推送、不开 PR——两种情况下该步骤都会在本地提交并写出摘要。

## 约束与风险

- **有界余量是真实的取舍。** 每个文件在门禁反对之前可以比上次台阶对齐多出最多 50 行，而精确 pin 在 1 行时就反对。这是刻意的：替代方案就是上文描述的冲突与倒挂风暴。5,000 行阈值不变，因此每个达到或超过阈值的文件仍然必须带有 pin，除非它是超全局债务。
- **漂移绝不被吸收。** 超出 pin 的文件保留原天花板，因此门禁保持红色，直到有人拆分它或在经评审的提交中显式抬高 pin。周更报告点名该文件与超出量；它不会让失败静默。
- **超全局债务也绝不被吸收。** 台阶天花板会超过 `globalMaxLines` 的未 pin 文件在周更模式下被报告并保持未 pin；只有 `--initialize` 纳入它。这使「周更绝不抬高」的契约对全局天花板与对 pin 同样成立。
- **继承的 main 红是继承，不是修复。** 当 main 自己的 pin 低于自己的行数时，合并保留 main 的精确值、不上网格。本 PR 的门禁运行随后只显示与 main 完全相同的违规；修复它们是 main 的事，不是这条自动化的事。
- **`--initialize` 每基线一次。** 它是唯一会抬高天花板的模式，且只抬到*当前*尺寸对应的台阶值，绝不高于 `stepCeiling(actual)`。合并后重跑它是文档化的再基线；周更步骤永远不传该参数。
- **每周节奏。** 收紧最多每周落地一次，因此 pin 可能滞后真实瘦身最多七天。该滞后无害：陈旧偏高的 pin 只是暂时放松门禁，下一次巡检就会收回。
- **残余倒挂窗口。** 巡检度量的是自己的分支，因此它下调的 pin 仍可能被先落到 `main` 的增长反超。评审期间这真实发生了（main 上四个文件长大）；合并再基线把三个经评审的抬高落到网格上，并把第四个作为 main 自己的红继承。巡检 PR 必须先在自己的合并结果上通过未改动的棘轮门禁才能合入，因此倒挂的 pin 打红的是那个 PR 而不是 `main`。窗口被收窄，并未被关闭。
- **验证范围。** workflow 步骤通过在其一次性 git 仓库上重放其精确正文——以及紧随其后的真实门禁正文——来验证，包括提交态后门重放、非默认 ref dispatch 重放与堆叠周重放。合入后的一次真实周更巡检运行仍是最终的端到端确认。

## 验证与验收标准

全部命令在本变更的 worktree 中、Node 22（`.nvmrc`）下运行：

- `node scripts/ts-file-size-ratchet.mjs` —— 合并树上唯一的违规是两条继承的 `App.tsx` 消息，与 main 自己的逐字相同；其余 pin 全部通过。在 main 绿的树上该门禁 exit `0`。
- `npm run test:scripts:unit -- scripts/tests/ts-file-size-ratchet.test.js` —— **未改动的**套件 9/9 通过，因此本变更可以先于并行的 PR 1 合入而不打红 `main`。
- `npm run test:scripts:unit -- scripts/tests/ratchet-step-down.test.js` —— 34/34：`stepCeiling` 边界与 `1..step` 余量性质、周更模式每个分支（不足一档不抖动、一档与多档收紧、漂移不抬高、超全局保持未 pin、stale 移除、超阈纳入、全局天花板同步、ASCII 排序、自定义台阶、幂等）、初始化模式、Markdown 渲染、临时仓库中的 CLI 端到端（`--json`、按 mtime 判定写/不写的 `--write`、预置副本执行的 `--repo-root`、`--initialize --write`、`--markdown`、`--summary-file`、漂移 exit `0`、参数拒绝），以及真实清单（无 stale pin、非漂移天花板在台阶上、除继承漂移外无违规、周更模式既不抬高 pin 也不抬高全局天花板）。
- `npm run test:scripts:unit -- scripts/tests/qwen-repo-hygiene-workflow.test.js` —— 43/43，其中九条重放步骤正文并接续真实门禁正文：纯棘轮周经门禁达到 `result=fixes`；安静周基于 `origin/main`、无提交且 `result=no-fixes`；脏树留给门禁；漂移 exit `0`；堆叠周保留 agent 的标题/正文并达到 `result=fixes`；两个 workspace 脚本被**提交态后门**篡改时绝不执行（用预置副本、无 `GITHUB_PATH` 投毒）；非默认 ref dispatch 度量 `origin/main`；agent 漏文案的堆叠周不被编造 PR 文件且门禁判失败；超上限的 agent 提交被丢弃而棘轮提交存活。
- `node scripts/ratchet-step-down.mjs --json` / `--markdown` —— 再基线后的树上 `changed: false`；唯一分类条目是继承的漂移。
- `bash .github/scripts/check-workflow-size.sh` 与 `node .github/scripts/check-ci-budget.mjs` —— 均 exit `0`。
- `actionlint .github/workflows/repo-hygiene.yml` —— exit `0`。
- Prettier 与 ESLint 在所有改动文件上通过。

验收标准：

1. 非漂移 pin 无零余量；每个非漂移天花板都是 50 的正整数倍且与其文件相距 `1..50` 行。漂移 pin 逐字跟踪继承债务。
2. 未改动的门禁套件原样通过；合并树上该门禁的违规只有 main 自己的那些。
3. 在再基线后的树上运行周更模式是无操作，且不重写文件。
4. 周更模式既不抬高 pin 也不抬高 `globalMaxLines`；漂移与超全局债务绝不让巡检失败。
5. 巡检在宿主上只执行 agent 运行前的可信代码；两个棘轮脚本对 agent 被 deny；job 数量、权限、模型预算与推送路径不变。
6. 与并行的 PR diff-scoped 门禁变更零文件交集；任意合入顺序都绿。

## 后续

- 观察合入后的第一次定时巡检，确认步骤摘要正常渲染，且纯棘轮周能开出干净的 PR。
- 随着被 pin 集群瘦身，继续下调 `largeFileThreshold`（`5000 -> 3000 -> 2000`）；收紧脚本无需为此改动。
- 拆分周更报告点名的漂移文件，从 main 自己的 `App.tsx` 债务开始。
- 并行 PR 1 合入后，把重复的 `isMainModule` 守卫折叠为门禁模块的共享导出（此处刻意不做，以保持零文件交集）。

相关设计：[TypeScript 生产文件体积棘轮](2026-12-03-ts-file-size-ratchet.zh-CN.md)。
