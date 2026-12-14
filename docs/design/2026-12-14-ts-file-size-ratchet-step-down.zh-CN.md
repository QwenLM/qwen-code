# TypeScript 文件体积棘轮：50 行台阶基线与每周自动收紧

[English](2026-12-14-ts-file-size-ratchet-step-down.md) | [简体中文](2026-12-14-ts-file-size-ratchet-step-down.zh-CN.md)

## 状态与范围

- 本次变更已实现。清单一次性转换为 50 行台阶，每周的 `Repo Hygiene Patrol` 运行确定性收紧脚本并发布漂移报告。
- 日期：2026-12-14
- 基线：`origin/main` `fe19dc6635b7`。
- 范围：`scripts/ts-file-size-ratchet.json`、新增的 `scripts/ratchet-step-down.mjs` 及其测试套件、`.github/workflows/repo-hygiene.yml` 中新增的一个步骤及其元测试，以及本双语文档。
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

未被 pin 且 `>= largeFileThreshold` 的被度量文件按 `stepCeiling(actual)` 加入，并记入 `newlyLarge`，因此新的巨型文件无法逃过 pin 清单。pin 键按 ASCII 升序重排，`globalMaxLines` 更新为 `Math.max(largeFileThreshold, ...Object.values(nextPins))`，这满足 `evaluateRatchet` 检查的全部不变量，并让全局天花板在最高文件瘦身时同步下降。

一次性模式（`initialize: true`）对每个已有 pin 无条件应用 `stepCeiling(actual)`，同时做相同的 stale 清理、超阈纳入、排序与全局天花板同步。因为它可能把 pin **抬高**到台阶上，这些移动单独记入 `roundedUp`，不混进 `steppedDown`；周更报告永远不渲染该分节。

### CLI

`node scripts/ratchet-step-down.mjs [--step <n>] [--write] [--initialize] [--json] [--markdown] [--summary-file <path>]`

- `--step` 只接受十进制整数字面量（默认 `50`）。其余一律以 `1` 退出——非正数、小数、缺值，以及 `Number()` 会强转的拼写如 `1e3`、`0x32`、`+50`、`050`。
- `--write` **仅在清单确实发生变化时**写回 `scripts/ts-file-size-ratchet.json`（2 空格缩进 + 尾随换行）；无变化的运行不触碰该文件。
- `--json` 输出 `{ step, initialize, changed, wrote, previous, manifest, steppedDown, roundedUp, removedStale, newlyLarge, drifted }`。
- `--markdown` 打印报告；`--summary-file` 把同一文本写入指定路径。
- **漂移以 `0` 退出。** 报告是建议性的：门禁本身已经会因文件超量而失败，周更巡检不该为它没有制造的债务变红。

Markdown 报告每个分类一个分节——Step-downs、Removed stale pins、Newly large files、Drifted files（非阻断）——外加仅初始化时出现的 rounded-up 分节，每节都带计数与表格，因此可以直接粘贴进 `GITHUB_STEP_SUMMARY` 或 PR 正文。

### 一次性转换

在基线提交上运行 `node scripts/ratchet-step-down.mjs --initialize --write`：

| 指标             | 转换前   | 转换后            |
| ---------------- | -------- | ----------------- |
| 零余量 pin 数    | 7        | 0                 |
| 余量区间         | `0..824` | `1..50`           |
| 全部天花板之和   | 343,576  | 342,550（−1,026） |
| `globalMaxLines` | 31,354   | 31,250            |

15 个 pin 下调、19 个被圆整上台阶；0 个 stale、0 个新超阈、0 个漂移。收紧幅度最大的是 `WebShellSidebar.tsx` `12124 -> 11350`（−774）、`ArtifactPanel.tsx` `5751 -> 5550`（−201）与 `App.tsx` `31354 -> 31250`（−104）——这些都是此前拆分后被落下的 pin。因此圆整的净效果是**收紧**而非放松：台阶给每个文件最多增加 50 行余量，同时收回了累计 1,026 行的陈旧余量。

转换之后，周更模式运行报告 `0 stepped down, 0 stale removed, 0 newly large, 0 drifted`，且不写盘。

### 每周自动化

在 `.github/workflows/repo-hygiene.yml` 既有 `fix` job 内新增一个步骤 `Step down file-size ratchet`，位置在 salvage 步骤**之后**、`Gate on agent outcome` **之前**：

1. 若工作树脏，立即以 `0` 退出——脏树是门禁要报告并 salvage 的失败，本步骤不得抢在前面破坏那套记账。
2. 当 agent 产出了 hygiene 分支时先 checkout 它，让度量反映真正会被推送的内容。
3. 运行 `node scripts/ratchet-step-down.mjs --write --summary-file "${WORKDIR}/ratchet-step-down.md"`，并把报告追加到 `GITHUB_STEP_SUMMARY`。每次巡检都执行，包括安静周。
4. 若清单未变化，以 `0` 退出。
5. 否则关闭 hooks、设置 bot 提交身份，在 agent 未产出分支时从 `origin/main` 创建分支，并**只**提交 `scripts/ts-file-size-ratchet.json`。
6. 在缺失时写入 `pr-title.txt` / `pr-body.md`，并把报告追加到正文。

放在门禁之前正是「无发现周」能工作的原因：门禁随后看到一个带提交与两份 PR 文件的分支，报告 `result=fixes`，既有的沙箱验证与 publish 步骤原样运行。下游条件、权限与 job 均未改动。该提交是 1 个生产文件、最多 72 行 diff（35 个 pin 加全局天花板，各计一次删除与一次新增），落在门禁的 `MAX_FILES_PER_FIX='3'` / `MAX_LINES_PER_FIX='100'` 上限之内。

该步骤是纯 Node 脚本：无模型调用、无 token 成本、无新增 job，也不改动该 job 的 `contents: 'read'` 权限或携带 PAT 的推送路径。workflow 从 44,388 字节增长到 46,867 字节，相对其 `.size-baseline` 条目 44,285 字节仍在 4,096 字节增长容差之内，因此无需上调 baseline。

它原样继承 `fix` job 的既有前置条件：scan 成功、没有已打开的 hygiene PR、github-hosted runner。因此 scan 被阻断的那一周仍然跳过收紧，`dry_run` 仍然只验证而不推送、不开 PR——两种情况下该步骤都会在本地提交并写出摘要。

## 约束与风险

- **有界余量是真实的取舍。** 每个文件在门禁反对之前可以比上次台阶对齐多出最多 50 行，而精确 pin 在 1 行时就反对。这是刻意的：替代方案就是上文描述的冲突与倒挂风暴。全局天花板与 5,000 行阈值不变，因此每个达到或超过阈值的文件仍然必须带有 pin。
- **漂移绝不被吸收。** 超出 pin 的文件保留原天花板，因此门禁保持红色，直到有人拆分它或在经评审的提交中显式抬高 pin。周更报告点名该文件与超出量；它不会让失败静默。
- **`--initialize` 是一次性的。** 它是唯一会抬高天花板的模式，且只抬到*当前*尺寸对应的台阶值，绝不高于 `stepCeiling(actual)`。日后再跑它会重新基线化漂移，因此周更步骤永远不传该参数。
- **每周节奏。** 收紧最多每周落地一次，因此 pin 可能滞后真实瘦身最多七天。该滞后无害：陈旧偏高的 pin 只是暂时放松门禁，下一次巡检就会收回。
- **残余倒挂窗口。** 巡检度量的是自己的分支，因此它下调的 pin 仍可能被「在巡检 PR 合入之前先落到 `main`」的增长反超。台阶吸收日常抖动，且巡检 PR 必须先在自己的合并结果上通过未改动的棘轮门禁才能合入——因此倒挂的 pin 打红的是那个 PR，而不是 `main`。窗口被收窄，并未被关闭。
- **验证范围。** workflow 步骤是通过在携带两份棘轮脚本的一次性 git 仓库中重放其真实步骤正文来验证的，而不是通过一次真实的周更巡检运行。合入后的第一次定时运行是剩余的端到端确认。

## 验证与验收标准

全部命令在本变更的 worktree 中、Node 22（`.nvmrc`）下运行：

- `node scripts/ts-file-size-ratchet.mjs` —— 以 `0` 退出：`4373 production files measured, 35 pinned (threshold=5000, globalMaxLines=31250)`。**未改动的**门禁接受转换后的清单。
- `npm run test:scripts:unit -- scripts/tests/ts-file-size-ratchet.test.js` —— **未改动的**套件 9/9 通过，因此本变更可以先于并行的 PR 1 合入而不打红 `main`。
- `npm run test:scripts:unit -- scripts/tests/ratchet-step-down.test.js` —— 30/30：`stepCeiling` 边界与 `1..step` 余量性质、周更模式的每个分支（不足一档不抖动、一档与多档收紧、漂移不抬高、stale 移除、超阈纳入、全局天花板同步、ASCII 排序、自定义台阶、幂等）、初始化模式、Markdown 渲染、临时仓库中的 CLI 端到端（`--json`、按 mtime 判定写/不写的 `--write`、被未改动门禁接受的 `--initialize --write`、`--markdown`、`--summary-file`、漂移 exit `0`、参数拒绝），以及真实清单（无 stale pin、每个天花板都在台阶上、门禁绿、周更模式绝不抬高 pin）。
- `npm run test:scripts:unit -- scripts/tests/qwen-repo-hygiene-workflow.test.js` —— 39/39，其中五条新增的步骤正文重放：纯棘轮周创建分支与两份 PR 文件、已收紧周什么都不创建、脏树留给门禁、漂移以 `0` 退出且不抬高天花板、已有 agent 分支保留其标题与正文而棘轮提交叠加其上。
- `node scripts/ratchet-step-down.mjs --json` / `--markdown` —— 在转换后的树上 `changed: false`，全部分类为空。
- `bash .github/scripts/check-workflow-size.sh` 与 `node .github/scripts/check-ci-budget.mjs` —— 均以 `0` 退出。
- `actionlint .github/workflows/repo-hygiene.yml` —— 以 `0` 退出。
- Prettier 与 ESLint 在所有改动文件上通过。

验收标准：

1. 没有 pin 处于零余量；每个天花板都是 50 的正整数倍，且转换时每个被 pin 的文件与其天花板的距离都在 `1..50` 行之间。
2. 未改动的门禁及其未改动的测试套件在转换后的清单上通过。
3. 在转换后的树上运行周更模式是无操作，且不重写文件。
4. 漂移绝不抬高天花板，也绝不让巡检失败。
5. 巡检的 job 数量、权限、模型预算与推送路径不变。
6. 与并行的 PR diff-scoped 门禁变更零文件交集；任意合入顺序都绿。

## 后续

- 观察合入后的第一次定时巡检，确认步骤摘要正常渲染，且纯棘轮周能开出干净的 PR。
- 随着被 pin 集群瘦身，继续下调 `largeFileThreshold`（`5000 -> 3000 -> 2000`）；收紧脚本无需为此改动。
- 拆分周更报告点名的漂移文件，从超出量最大的开始。

相关设计：[TypeScript 生产文件体积棘轮](2026-12-03-ts-file-size-ratchet.zh-CN.md)。
