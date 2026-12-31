# 验证发布：把作业结论否认掉的报告找回来

状态：已实现。配套文档
[`2026-11-29-verify-pr-on-push.zh-CN.md`](2026-11-29-verify-pr-on-push.zh-CN.md)。

本文承载 `.github/workflows/qwen-triage.yml` 中 `publish-verify` step 原先内联的理由。之所以移到这里：该 workflow 距本仓自己的体积闸门只剩几 KB，而闸门的指引是把散文移进同级文档，而不是继续把文件撑大。workflow 里每处保留一行指针，指向下面对应小节。

## 1. 探测（`ROUND_REPORT`）为何存在

作业层面的结论与轮次自身的产出是**两件独立的事实**，可以互相矛盾：

- runner 解析 step stdout 里的 workflow command 失败时会把该 step 判红。agent 的 `stream-json` 转录就是 stdout，而本仓自己的 workflow 文件含 `##[...]` 字面量——agent 只要**读到**这类文件，就能把成功的轮次打红，而脚本本身 exit 0。
- `Upload verify results` 是 `if: always()`，所以被取消的作业同样可能上传完整报告。

因此在任何终态分支断言「未生成报告」之前，**只探测一次**产物。该断言此前仅凭 `needs.verify.result` 推断，把已完成的轮次对作者隐藏了：实测 run `46283853224`，判定 `merge-ready`、54/54 断言、572 KB 产物——而 PR 上写的是「未完成……未生成报告」。

探测使用与成功分支相同的 glob 与相同的判定词白名单。判定词是不可信的 PR 产出，不在名单内即丢弃而非引用。

`verdict.txt` 只有**一个**读取器（`read_round_verdict`）、计数只有**一条**规则（`ROUND_TALLY_VALID`）、产物检查只有**一个**实现（`run_artifact_check`），由探测与成功分支共用，使后续改动不可能只落在其中一处。成功分支取 `REPORT="$ROUND_REPORT"` 而不重跑选择，否则两条路径会对「哪个目录是本轮」产生分歧。

## 2. `merge-ready` 是主张，不是事实

成功路径只有在 `assertions.json` 同意（`fail == 0`）时才复述 agent 的判定词。recovered 路径套用同一规则，并采用同样的整对象校验：三个非负整数、total 为正、且 `total == pass + fail`。recovered 轮次不得呈现一个被本轮自己的数字否证却毫无保留的 `merge-ready`。

`assertions.json` **缺失**与**不可用**是两种状态，分别如实表述，避免让作者去一个从未带过该文件的产物里找计数。

## 3. 一致性检查同样把住这个判定词

成功路径只有在 `verify-pr-check.mjs` 接受其产物时才复述该词。recovered 路径套用同一规则：来自「产物会被拒绝」的轮次的伪造判定词，不得毫无保留地进入失败轮次的评论。

检查器**只在真正会渲染 recovered 报告的分支上**被调用。带有自身判定的已完成轮次改由成功路径检查，不得被检查两次。

两条 recovered 说明都带上与成功路径相同的指引——错误见工作流运行日志，或无法运行的原因见日志——因为诊断写在 publish step 的 stderr、位于一个很大的 run 之内，不明确告知作者根本找不到。

## 4. recovered 正文为何算 substantive

内嵌了报告的正文**就是** substantive，无论由哪个终态分支渲染。标记必须位于**header**、第一个空行之前，因为两个消费方都在那里读它：

- 所有权守卫不允许后续弱通知 `PATCH` 覆盖 substantive 正文；
- 下一轮只从带该标记的评论快照 `previous-report.md`。

没有该标记时，重跑的 attempt——其产物名带 `github.run_attempt`，因此下不到 attempt 1 的产物——会用「未生成报告」覆盖 recovered 报告，销毁该分支本就要发布的证据。

标记依据探测只盖一次。构建失败分支保留自有盖章，因为无报告时安装日志本身就是发现；但仅在探测尚未盖章时才盖，否则 header 会带两次标记。

## 5. recovered 路径刻意不做的事

报告通过与成功路径**同一个**脱敏器与同样的体积上限内嵌。**刻意不**调用证据托管：它与成功分支的保证绑定，一轮坏掉的验证不该扩这个面。

标题仍为 ⚠️ 未完成（抖动门下为 ❌ 不通过）。产出了报告只是证据，绝不升格为通过。

描述恢复的那段话讲的是作业层面的**结果**，而非作业失败：它同样渲染在取消臂与下载失败臂上，而那两处作业本身并没有失败。

## 6. 下载失败分支

`Download verify results` 是 `continue-on-error`，且该 action 把压缩包直接解压进 `verify-results`，没有「临时文件 + 改名」。因此部分解压会在 step 仍然失败的同时，在磁盘上留下可用报告。在那里否认它，等于把本次改动要消除的错误主张换个分支再讲一遍——所以该分支的普通形态与抖动门形态都查探测。

## 7. 在 agent stdout 期间暂停 workflow command 解析

三条容器车道（`triage`、`tmux-testing`、`verify`）都会把 agent 完整的
`stream-json` 转录流式写到 stdout，而 GitHub Actions runner 会逐行扫描 stdout
里的 workflow command。旧式 `##[cmd]` 标记在行内任意位置都能命中
（`ActionCommand.TryParse` 使用 `IndexOf`），因此工具结果只要引用了包含 matcher
注释的 workflow 文件，就会触发 runner 解析报错并置 `CommandResult=Failed`，哪怕
脚本本身 exit 0（实测于 run `46283853224`、PR #18686）。

因此三次流式调用均在启动 agent 前打印 `echo "::stop-commands::${stop_token}"`，
并在捕获 `PIPESTATUS[0]` 后立刻执行 `printf '\n::%s::\n' "$stop_token"` 恢复解析
（前导 `\n` 保证即便 agent 在行中被杀且未输出换行，恢复标记也独占一行；而
`echo` 不补前导换行，会接在残行末尾导致解析器一直保持暂停）。`stop_token` 每次
调用由纳秒时间戳加 `$RANDOM` 动态生成，使 agent 输出无法猜中并提前恢复解析。

散文和 workflow 注释中提及旧式 `## [add-matcher]` 形态时，刻意在 `##` 后保留
一个空格：若在 workflow 文件里写下完整不断开的标记，后续轮次只要读取该文件就会
再次触发解析器（实测于 run `46318837199`、PR #18700）。只有可执行代码行才携带
完整不断开的 workflow command 语法。
