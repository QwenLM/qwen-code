# Web Shell 会话 PR 活跃优先排序与多 PR 概览

[English](2026-12-11-web-shell-active-pr-priority.md) | [简体中文](2026-12-11-web-shell-active-pr-priority.zh-CN.md)

**状态：** 已实现
**日期：** 2026-12-11

## 问题背景与现状

会话的 PR sidecar（`<chatsDir>/<sessionId>.pr.json`）按绑定时间正序存储 PR（最旧在前、最新在尾）。此前 Web Shell 展示层严格按数组位置投影：

1. 紧凑徽章（侧栏会话行、`SessionOverviewPanel` 卡片、`SessionRow` 选择器共用的 `SessionPrBadge`）始终固定取最后一条可打开绑定（`openable[openable.length - 1]`）。
2. 当同一会话里最后绑定的 PR 变为 `merged` 或 `closed`，而更早绑定的 PR 仍处于未合入状态时，徽章会被已终态的 PR 占据：所有关注信号消失（`derivePrAttention` 对终态返回空）、autofix 监视圆点被屏蔽（受 `isPrOpenForAutofix(latest.state)` 门控），且点击徽章直接打开已完结的 PR。
3. 徽章悬停 Tooltip 在 `multiple` 为 `true` 时只显示主 PR，看不到同一会话其余 PR 的编号和状态。
4. `SessionDetailsContent`（桌面详情弹窗与移动端 `SessionActionSheet` 共用）和侧栏 autofix 菜单只是机械反转 `session.prs`，导致已合入/已关闭 PR 排在未合入 PR 上方，尤其在手机端需要向下翻越历史 PR 才能看到当前活跃 PR。

## 目标

1. 保持 sidecar 持久化顺序不变（绑定时间正序继续作为存储契约）。
2. 在 Web Shell 徽章、详情弹窗/移动端抽屉和侧栏 autofix 菜单中，通过统一纯函数将活跃（未终态）PR 排在已终态（`merged` / `closed`）PR 之前。
3. 当最后绑定的 PR 合入或关闭后，自动恢复剩余未合入 PR 的关注信号、autofix 监视圆点与点击直达能力。
4. 提升多 PR 场景的可读性：在徽章 Tooltip 中补充其余 PR 概览，并在 `SessionDetailsContent` 中于活跃与终态共存时折叠多条已终态 PR。

## 非目标

- 不修改 `session-pr-service.ts` 的 sidecar 写入顺序、上限淘汰策略或 daemon 目录序列化格式。
- 不按告警严重度动态重排主 PR（避免 CI 状态或评论已读变化导致徽章上的 `#编号` 频繁跳变）。
- 不修改右侧 `ChangeOverviewPanel`（`useChangeOverview.ts`），其用于展示按时间倒序的变更产出而非待办 PR 监控。
- 不在 Radix 徽章 Tooltip 内放置可点击链接（Tooltip 保持只读摘要；交互链接、单条刷新与 autofix 操作保留在 `SessionDetailsContent`）。

## 设计方案

### 1. 共享展示排序与主 PR 选取

在 `packages/web-shell/client/components/SessionPrBadge.tsx` 中导出三个纯函数：

- `isTerminalSessionPr(pr)`：实现为 `!isPrOpenForAutofix(pr.state)`，使分区谓词与 autofix 启动门禁始终互补。`'open'`（含草稿，草稿位在 `activity.isDraft` 而非 `state`）与 `undefined`（刚绑定尚未刷新状态）均视为活跃。测试用 `satisfies Record<NonNullable<DaemonSessionPrInfo['state']>, boolean>` 表格钉住 `open: false`、`merged: true`、`closed: true`，另覆盖 `undefined` 为活跃，而不是比较函数与其自身取反。
- `partitionSessionPrsForDisplay(prs)`：先经 `openableSessionPrs` 过滤非法 URL，再按绑定倒序单趟分区为 `{ active, terminal }`，两组内部均保持最新绑定在前。
- `orderSessionPrsForDisplay(prs)`：返回 `[...active, ...terminal]`，首项始终为最新绑定的活跃 PR（存在活跃 PR 时）或最新绑定的终态 PR（全部终态时）。

活跃组内采用最新绑定在前的原因：当会话已有未合入的 `#101` 又新创建 `#102` 时，徽章会立即切换到新提的 `#102` 符合直觉；待 `#102` 合入后，徽章再自动回落到 `#101`。

### 2. 紧凑 PR 徽章与悬停 Tooltip 概览

- `SessionPrBadge` 调用 `partitionSessionPrsForDisplay(prs)` 得到 `ordered = [...active, ...terminal]` 并取 `primary = ordered[0]`。
- 跳转链接、状态图标、`#N (+M)` 文案、`aria-label`、点击确认已读、关注信号以及 `isPrOpenForAutofix(primary.state)` 监视守卫全部绑定到 `primary`。当全部 PR 均为终态时，`isPrOpenForAutofix(primary.state)` 为 `false`，防止残留监视将已合入/已关闭 PR 误报为监视中。
- 当 `ordered.length > 1` 时，Tooltip 底部追加「其他 PR」小节展示 `otherPrs = ordered.slice(1)`：
  - 其余活跃 PR 全部逐条列出，包含状态图标、`#编号` 及最高优先级信号（`selectPrimaryPrAttentionItem(described) ?? described.items[0]`）或状态标签（如「草稿」）。
  - 其余已终态 PR 在数量不超过 2 条（`TOOLTIP_MAX_INDIVIDUAL_TERMINAL_PRS = 2`）时逐条列出；超过 2 条时合并为一行计数摘要（`已合入 / 已关闭 PR（N）`）。

### 3. 详情弹窗 / 移动端抽屉排序与终态折叠

- `SessionDetailsContent` 调用 `openableSessionPrs(session.prs ?? []).reverse()`，再逐条配对为 `{ catalogPr, pr }`（`pr` 已应用单条刷新覆盖 `refreshedPrOverrides`），随后用 `isTerminalSessionPr(entry.pr)` 分区为 `activeEntries` 和 `terminalEntries`。必须先去重再反转，重复绑定才会保留最新出现的一次。
- 将 `catalogPr` 与 `pr` 成对绑定，避免活跃 PR 提前到终态 PR 之前后触发单条刷新时索引错位。
- 关联 Issue 去重先遍历会持续刷新的非 merged 绑定，再遍历 merged 绑定冻结的快照；每组内部仍按最新绑定优先。这样 Issue 重开后的最新 `open` 不会被冻结的 `completed` 覆盖。没有非 merged 绑定携带同一 Issue 时仍展示 merged 快照，被折叠终态 PR 关闭的 Issue 也保持可见。
- 折叠条件为 `shouldCollapseTerminalPrs = activeEntries.length > 0 && terminalEntries.length > 1`：
  - 当仅存在 1 条终态 PR 且与活跃 PR 共存时直接保留在末尾 1 行，避免用 1 行折叠按钮替换 1 行直达链接（不省高度反而增加一次点击）。
  - 当存在 2 条及以上终态 PR 且与活跃 PR 共存时，默认收起在切换按钮后（带 `aria-expanded`，`variant="sheet"` 下 `min-height: 44px`），点击就地展开/收起且不关闭弹窗或抽屉。
  - 全部为终态 PR 的会话永不折叠。
  - 切换 `session.sessionId` 或 `resetSignal` 变化（重新打开）时自动重置为默认收起状态。
- `WebShellSidebar` 的会话菜单 autofix PR 列表复用 `orderSessionPrsForDisplay`；行尾操作宽度预留只问是否存在可打开的绑定（`hasPrBadge`）：去重不可能把非空集合清空，所以两个 helper 都不调用。

### 4. 多语言文案

在全部五种语言（`en`、`zh-CN`、`zh-TW`、`ru`、`ar`）中新增 `sidebar.sessionPrOtherHeading` 和 `sidebar.sessionPrCompletedCount`，并保持 `pr-attention-messages.transcript-stub.ts` 为空对象。

## 验证计划与验收标准

- 在 `SessionPrBadge.test.tsx`、`SessionDetailsTooltip.test.tsx` 与 `i18n.test.ts` 中覆盖：
  - 活跃优先分区、组内最新在前、草稿/无状态处理、全终态回退及非法 URL 过滤；
  - 尾部 PR 合入后主 PR 切换、信号恢复、autofix 监视圆点展示，以及全终态不误报监视；
  - Tooltip「其他 PR」小节在 0 条、1–2 条、3+ 条终态 PR 及活跃 PR 信号配色下的渲染；
  - 详情列表排序、1 条终态不折叠 vs 2+ 条终态折叠、全终态不折叠、重开/切会话重置、Issue 去重在不同新鲜度组之间的优先级与各组内部最新绑定顺序、closed/无状态分支、状态驱动重排时的 Issue 行标识稳定，以及重排后单 PR 刷新配对；
  - 五语种完整度与 `zh-TW` 字形校验。
- 通过 typecheck、lint、format 检查、`ts-file-size-ratchet.mjs`，以及 `packages/web-shell` 单元测试与 Playwright 桌面/移动端验证。

## 跟进：首次合入后遗留的评审项

第一段改动以 `ba2942d2881` 合入。针对它仍开放的五条评审项由本次跟进全部修尽，动手前均已在该合入提交上逐条复核仍成立。

1. **行标识不得依赖展示分组。** 分组前缀的行 key（`active-0-402` → `terminal-0-402`）会让后台目录更新翻转 PR 状态时 React 卸载该行，丢失停留在其上的键盘焦点——相对改动前的单数组渲染属于回退。现在行按目录 URL 作 key（它本就是本组件唯一的绑定标识），且不折叠场景从**单个**数组槽渲染。两条机制各自独立承重：恢复状态相关 key，或保留 URL key 但把行拆回两个兄弟 JSX 槽，都会让焦点见证变红。由于 key 改为 URL 而非索引组合，条目列表同时按 URL 折叠重复绑定并保留最新那次——读取侧只校验形状不校验唯一性，因此手改 sidecar 重复同一绑定时必须只渲染一行，而不是产生重复 key。
2. **其余 PR 的关注状态仅在 tooltip 挂载时计算。** 该小节抽为独立组件，Portal 关闭时不再在徽章渲染体内对每行执行推导。见证改为统计推导调用次数而非计时，并配正对照证明 spy 确实观察到主 PR 的推导。
3. **逐行状态图标已被钉住。** 行文案来自信号/状态文本，因此「所有行都画主 PR 图标」的回退此前不会触及文本、属性与色调 class。tooltip 用例现在逐行断言图标 class，并补一条草稿态活跃行。
4. **终态集合单一来源。** `isTerminalSessionPr` 改为 autofix 启动门禁的补集，不再重复声明同两个字面量，让新增状态同时影响两个谓词。补集是**实现方式**，分类本身由 `satisfies Record<NonNullable<DaemonSessionPrInfo['state']>, boolean>` 表格逐个钉住；`undefined` 仍为活跃，不把该用例写成与自身实现相反数的空比较。
5. **徽章宽度布尔判断不再构建数组。** 排序与去重都不可能把非空绑定列表变空，因此行尾操作宽度预留只问是否存在可打开的绑定；排序 helper 只保留在真正消费顺序的位置。

本轮验证：9 个 Web Shell 单测文件 289/289，六条定向变异全部击杀（状态相关 key、两个 JSX 槽、常量行图标、终态字面量分叉并给门禁加新状态、徽章体内预先推导、移除重复 URL 折叠），typecheck、lint、format 检查与行数棘轮全部通过，且 `WebShellSidebar.tsx` 维持在既有上限未抬升。第 5 项是语义完全一致的分配开销清理，无行为变异可跑，由未改动的侧栏套件覆盖。

## 跟进第 2 轮：合并 main、测试体积门禁与 triage 升级

合并 `main` 带进了 diff-scoped 测试文件体积门禁。用它自己的 evaluator 判定，把新套件追加到两个既有测试文件是**阻塞**的：详情套件已超过 2,500 行硬上限且净增超过允许的 +30 行，徽章套件则触发 advisory。因此新覆盖落到两个 topic 兄弟文件——一个承载 PR 行标识，一个承载徽章「其他 PR」概览——两个原文件回到改动前内容。门禁 evaluator 现在既无 red 也无 yellow，未使用豁免标签。

triage 评审向维护者升级了三点。其中两点与代码事实不符，现改为用断言钉住而非仅靠文字辩驳：

- **全终态 DOM 并未丢容器。** 折叠列表包裹层从来只存在于展开的折叠分支内；非折叠分支在改动前后都是直接渲染终态行。新增用例钉住全终态会话渲染内联行、且无 toggle、无折叠列表、无 section 包裹。
- **无状态绑定不是终态。** 启动门禁对 `undefined` 返回 `true`，其补集为 `false`。补集用例在全状态域中断言 `isTerminalSessionPr({}) === false`，因此分区语义未变、更未扩大。

第三点是真实覆盖缺口，现已闭合：已打开的 tooltip 必须接住后台目录更新对非主 PR 的改动。新增用例先打开 tooltip，再通过目录（而非确认已读）改变该 PR 的 activity，断言已打开的行随之更新；把概览行冻结在首次挂载即变红。

残余边界（本 PR 未改变）：行标识保证**只覆盖非折叠分支**。该分支中状态翻转仍走同一个 JSX children 槽，可保留 DOM 节点与键盘焦点。终态折叠激活后，终态行位于独立的折叠列表槽：激活折叠使焦点行离开视图时，焦点回落到 document body；若用户已展开该列表，行仍可见但会重新挂载。行在活跃列表与已展开的终态列表之间移动时同样如此。还原此前两槽渲染的对照臂给出完全相同结果，故这是折叠功能的固有边界，而非标识改动带来的回退。

随后一轮无方向审计抓到本 PR 引入的跨表面漂移：只在详情列表折叠重复 URL，会让徽章仍在计数一个列表已不再渲染的绑定（`#902 +2` /「3 total」对应两行）。移除此前折叠的对照臂在同一徽章下恢复三行，确认漂移来自局部去重而非徽章。因此折叠上移到共享的可打开绑定 helper，使徽章计数、详情行、autofix 菜单与行宽预留读同一集合（行宽预留在第七轮改为布尔判断后不再读该集合，见下文）；详情侧不再保留第二次去重。新增跨表面用例把徽章溢出数与行数钉在一起，移除共享折叠即变红。

第 2 轮验证：两个 topic 兄弟文件加还原后的原文件与相邻套件，在补见证前 223/223 通过；补上「打开态刷新」「全终态形态」「跨表面」三条后，9 个相关文件 277/277、总览与选择器套件 198/198。三条新见证均被变异击杀（冻结概览快照、把全终态行套进折叠列表、移除共享 URL 折叠）。全仓构建 exit 0。

真实环境验证（零 mock daemon）：用打包后的 CLI 起一次性 runtime 与 workspace，会话经真实会话路由创建、绑定经真实 metadata 路由写入，再用真实浏览器驱动所服务的 Web Shell。12 条断言全过：徽章把未合入 PR 提到已合入尾部之前，溢出计数与详情顺序一致；真实 metadata 翻转把已合入状态送达**已打开的非折叠**弹窗，焦点所在行保持同一 DOM 节点与键盘焦点，单条终态 PR 保持内联；手改 sidecar 重复同一绑定 URL 时徽章与行数一致。daemon **仅在目录合并存在 live 匹配条目时**才折叠同号重复绑定；仅有持久化记录的读取路径会保留每个合法条目，因此这些会话中的客户端规范化 URL 去重是唯一守卫。独立 `/pr` 输出与 `ChangeOverviewPanel` 保留各自投影，可能仍显示重复绑定；改造这些表面或在 core 读取层去重不在本 PR 范围内。

## 跟进第 3 轮：规范化绑定标识与证据加固

复审在第一次跟进中提出七条问题。绑定 helper 现在仅用 `canonicalSessionPrUrl(pr.url)` **作判等键**，保留入选条目的原始目录 URL 作为行标识、点击目标与刷新覆盖键。尾部斜杠变体因此能合并，但不会破坏原始 URL 契约；重复绑定仍保留最新出现的一次，独立用例同时钉住单行、徽章无溢出与合并态图标。

终态见证改为 `satisfies Record<NonNullable<DaemonSessionPrInfo['state']>, boolean>` 表格，逐个钉住 `open: false`、`merged: true`、`closed: true`，并单独覆盖 `undefined: false`；草稿仍由 `activity.isDraft` 描述，而非虚构的 `state: 'draft'`。关闭态 Tooltip 的缺席断言改为查询 `document`，因为内容通过 portal 渲染在徽章挂载容器之外。详情视图的实际调用顺序是 `openableSessionPrs(...).reverse()`，先去重再选最新绑定。

两条保证按真实代码边界收紧，而不是静默扩大。daemon 目录合并仅在存在 live 匹配条目时折叠同号重复绑定；仅有持久化记录的读取器会保留合法重复条目，因此这部分会话必须依赖客户端规范化去重。独立 `/pr` 列表与变更总览投影仍可能显示重复，这不属于本 PR 修正面。行标识与焦点保证明确只覆盖非折叠分支：进入已展开终态列表的行仍可见但会重新挂载，与既有行为相同，不能描述成“已不再渲染”。

本轮验证（实测提交 `9ca8a066db9`）：11 个受改动面的 Web Shell 单测文件 491/491，非全仓套件计数；四项定向变异全部击杀（原始 URL 判等、保留最旧副本、open 分类翻转、closed 终态遗漏）。生产行数棘轮、typecheck、lint 与 Prettier 全过。桌面与移动 Chromium E2E 为 8/8。真实 CLI daemon 与真实浏览器场景为 17/17，覆盖活跃 PR 优先、非折叠行标识与焦点保持、持久化会话的尾部斜杠重复绑定，以及已披露的展开列表重挂载边界；两个 daemon 均由退出事件确认停止。

## 跟进第 4 轮：ChatPane 绑定顺序与 session-tree 共存

第二轮评审指出 `ChatPane` 在调用去重 helper 前预先 reverse 输入，使 helper 的「最新副本获胜」规则反而保留最旧副本。调用方现改为 `openableSessionPrs(prs).at(-1)`，helper 也明确输入须按绑定顺序（旧→新）。聚焦 pane 用例让同一规范化绑定重复、merged 副本位于末尾：旧调用会渲染 `#602` 并失败，新调用渲染 `#601` 与 merged 图标并通过。

与 session-tree 合并时两项功能均保留在同一详情视图中：父/子会话行位于活跃与终态 PR 行之前；侧栏操作宽度预留同时考虑可打开 PR、goal 标记与 tree 子节点数。联合用例钉住 `parent → children → active PR → terminal PR` 的节点顺序，避免任一侧静默挤掉另一侧。

本轮验证（实测提交 `3d42b3a1276`，使用 CI 同款的 Node 22；记录本段的提交只改文档）：15 个相关的 Web Shell 单测文件 556/556，覆盖改动面及其相邻套件，非全仓套件计数。三条定向变异各自在目标断言处被击杀：恢复 pane 调用方的预反转写法会让 pane 用例在 `#602` 上失败；把 PR 行移到血缘行之前会让联合顺序用例失败；去掉行宽预留里的 PR 项会让侧栏徽章行用例失败。全仓构建与 typecheck、Web Shell 包的 lint（Oxlint 与 ESLint）、该包与这两份文档的 Prettier 检查、diff-scoped 测试体积门禁（0 red、0 yellow）与行数棘轮全部通过；本 PR 未改动任何上限。

Playwright 在 Chromium 上 18/18（桌面 16 条、移动 2 条），移动端 PR 决策 spec 在 Debian 12 容器的 WebKit 上 2/2。该 spec 的两条触摸目标断言重新改为测量渲染盒高，并留 0.01px 容差：WebKit 曾把 44px 的盒读成 43.99997，这是其设备像素几何里的浮点噪声，而非目标变小。本轮较早的修订改为读取声明的 CSS `min-height`，现已替换，因为声明值不随渲染盒变化——两个引擎上实测，`min-height: 44px` 的控件在半缩放祖先下盒高为 22px、以 inline 显示时为 19px，声明值仍是 `44px`。把两个控件都降到 40px，两条断言都会变红（`Received: 40`）。

真实环境验证（零 mock daemon）：用打包后的 CLI 起一次性 runtime 与 workspace，会话经真实会话路由创建、两条绑定经真实 metadata 路由写入；daemon 重启后，用真实浏览器驱动所服务的 Web Shell 进入 Split View。六条断言全过：会话路由创建成功；手改 sidecar 追加首条 PR 的尾部斜杠 merged 副本后，持久化读取器返回全部三条绑定；live 目录返回两条；pane 徽章读数为 `#602`；其图标与 live 的未合入状态一致；页面无报错。两个 daemon 均由退出事件确认停止。该场景刻意窄于缺陷本身：只要会话的 live 条目含有该编号，daemon 的目录合并就会折叠同号重复绑定，因此真实路径只把两条绑定交给 pane，旧调用与修正后的调用在此都选中 `#602`。它只验证修正后调用的真实链路；哪一条重复项胜出由上文的 pane 用例钉住。

## 第四轮评审跟进：规范化兜底对齐 core，与行 key 的见证

第四轮评审留下三条建议，全部采纳。共享 helper 的文档现在写明其契约——输入为绑定顺序，被后续条目重复的绑定算一条、保留最新一次出现——不再只放在函数体注释里，规则于是位于每个调用方都会读到的签名处。客户端的规范化 PR URL 兜底现在与 core 一致：通过 scheme 检查但被 URL 解析器拒绝的 URL（越界端口）会被转小写并去掉尾部斜杠，而此前客户端只去掉首尾空白后返回（自下文第九轮起，该兜底还会去掉 query 与 fragment）。来自不同仓库的两条同号绑定现在被钉为两行。

本次跟进的验证（实测提交 `f98f41f6150`，Node 22）：16 个相关的 Web Shell 单测文件 595/595。两条新用例钉住兜底——被拒绝 URL 的规范化值，以及被拒绝的一对折叠为最新副本——在旧兜底上都为红。第三条钉住双仓库同号对：两个分组都带该编号、各自有自己的链接、无重复 key 的控制台报错；把行 key 改成编号会让它在该警告断言上失败。此前三条变异仍被击杀。Playwright 在 Chromium 上 18/18、容器 WebKit 上 2/2，真实 daemon 场景 6/6，均在这棵树上重跑；两者都走不到兜底分支，因为其中的 URL 都能被解析。为兜底记一处精确说明：daemon 写入绑定时按它自己的规范化键匹配，因此两份被拒绝的副本只会出现在手改的 sidecar 里。

## 第五轮评审跟进：行 key 的行为级见证

第五轮评审指出，双仓库用例区分 URL key 与数字 key 的唯一依据是 React 开发态警告的文案，而 `react-dom` 一旦改写该文案、或在生产构建下运行，这条警告就不会出现。该用例现在会在后台更新把较新绑定合入之后再次渲染——该行因此移到仍未合入的那一行之后——并断言：更新前显示较新 PR 的链接更新后仍显示该 PR 且带 merged 图标、另一行保持 open 图标、`console.error` 没有任何输出。若行按编号作 key，每条更新后的行会接管其所处位置上的那一行，于是原本显示较新 PR 的链接回来时显示的是较旧的 PR：变异在该链接断言处失败，完全不依赖警告文案。

本次跟进的验证（实测提交 `21f4a4d1807`，Node 22）：行标识用例文件 6/6，数字 key 变异让本用例在链接断言处失败。Web Shell 包的 lint、Prettier 与 typecheck 通过。本次跟进没有改动生产代码，因此为 `f98f41f6150` 记录的 Playwright 与真实 daemon 结果仍描述这棵树。

## 跟进：第二次合并 main

在 `f197feea1c4` 合入 `main`，带进了此前让每个 PR 的 `Linux unit tests (shard 2/2)` 都为红的两处修复，二者都不属于本次改动：broker 门禁的端口用例（#20056），以及与 #16771 重试契约对齐的 4 条 bridge shutdown 用例（#20065）。`packages/web-shell` 下没有任何文件与 `21f4a4d1807` 不同，上文记录的变异结论仍然描述这棵树。

验证（在合并提交 `841c5c0e6a3` 上实测，Node 22）：仓库构建、Web Shell 包的 lint、Prettier 与 typecheck、diff 范围的测试体积 evaluator（0 red、0 yellow）、文件行数棘轮、CI 预算与工作流体积门禁通过；16 个相关 Web Shell 单测文件 595/595；Playwright 在 Chromium 上 18/18、容器 WebKit 上 2/2。

真实 daemon 场景 6/6 通过，另有一处披露：它的第一次运行在创建会话时得到 `504`——普通创建若超过子进程的初始化预算，按文档返回 `init_timeout` 并带 `Retry-After` 与 `sideEffectPossible: false`；当时机器 1 分钟负载约 42；同一棵树上的重跑在首次尝试即创建成功并通过全部 6 条断言。第一次运行的响应体没有被保留，所以错误码是由状态码与契约推断的，不是读到的。该场景现在按契约对这个状态重试，与仓库自己的过程测试做法一致。

## 第七轮评审跟进：先过门禁再算去重键，并让宽度预留更便宜

第七轮评审在正文里记了两条延后的建议，不在任何行内线程中。两条都对着代码核实过，均已采纳。

共享 helper 原先在可打开性门禁之前就计算绑定的规范化去重键。daemon 的读取器会拒绝 URL 缺失或畸形的 sidecar 条目，所以这种绑定到不了客户端；但合并基线上的 helper 会把它过滤掉，新 helper 却会抛错——键在 `undefined` 上回退到 `url.toLowerCase()`。现在门禁先执行，并有一条用例钉住「没有 URL 的绑定被丢弃而不是抛错」。把顺序还原后，这条用例以 `TypeError` 失败。

侧栏的动作宽度预留只是为了知道徽标会不会渲染，却调用了做去重的 helper，每次渲染都规范化每条绑定的 URL。现在它只问是否存在可打开的绑定——这是同一个布尔值，因为去重不可能把非空集合清空。在 100 行、每行一到三条绑定上实测，一次遍历从 0.17 ms 降到 0.008 ms。既有的侧栏用例仍能区分几种错误写法：忽略门禁、去掉这一项、把任何 URL 都当作可打开，各自都会让它变红。

本轮验证（在提交 `0c8209917c0` 上实测，Node 22）：16 个相关 Web Shell 单测文件 596/596；Web Shell 包的 lint、Prettier 与 typecheck 通过；diff 范围的测试体积 evaluator 报 0 red、0 yellow；文件行数棘轮、CI 预算与工作流体积门禁通过。Playwright 在 Chromium 上 18/18、容器 WebKit 上 2/2；真实 daemon 场景 6/6，在约 20 的负载下首次尝试即创建会话。

## 第八轮：再次合并 main；第八轮评审延后的三条建议

自上次合并以来 `main` 前进了三十个提交（含 #19931 与 #19883），本 PR 在两个文件上与之冲突。侧栏里，#19931 已把徽标布尔值提升为 `hasPrBadge`；合并保留了这个名字与它的三处使用，只有它的定义与 `main` 不同：它问的是是否存在可打开的绑定，而不是调用排序 helper——两者是同一个布尔值。移动端 PR 决策 spec 里，#19931 已经把触摸目标量成渲染盒并带有自己的容差，因此本 PR 对该断言的那份改动被丢弃，文件现在与 `main` 完全一致。其余每个文件上，本 PR 的净增量与合并前逐行相同。

第八轮评审在正文里记了三条延后的建议，不在任何行内线程中。三条都对着代码核实过，均已采纳。

**过时的表述——本 PR 自己的疏漏。** 上一轮让宽度预留不再调用去重 helper 之后，该 helper 的 JSDoc 与本文档仍写着预留在使用它。现在两处都写明预留只问是否存在可打开的绑定。

**徽标对同一份列表去重了两次。** 它每次渲染都经去重 helper 做分区，又在建立关注基线的 effect 里再 dedupe 一次。现在去重对每份绑定列表只运行一次并按它记忆；分区与基线 effect 读取同一份结果。有一条用例统计 URL 构造：非主绑定的 URL 在挂载时只解析一次，绑定未变的重渲染不再解析。恢复第二次去重会让第一条断言失败（挂载时解析两次）；去掉记忆会让第二条失败（重渲染时再次解析）。

**行标识见证抓不到重挂载。** 它在目录更新前捕获较新 PR 的链接，更新后断言被捕获节点的 `href`。重挂载会让该节点脱离文档但保留旧 `href`，所以这条断言对重挂载同样成立——已实测：把行 key 改成随状态翻转而变化后，旧断言全部通过。该用例现在还要求被捕获的链接仍连接在文档里，并且就是渲染该 PR 的那个节点。用这种 key 时它在「仍连接」断言处失败；key 用 PR 编号时，它仍在 `href` 断言处失败。

本轮验证（在提交 `c7cbb780ffc` 上实测，Node 22，机器 1 分钟负载在 35 到 72 之间）：仓库构建通过；16 个相关 Web Shell 单测文件在把该次本地运行的测试超时放大到 60 秒后 599/599。在默认的 5 秒下，总览面板 delete-batch 家族有 1 到 4 条用例在四次运行中的三次超时；把本轮徽标改动还原后做交错 A/B，两臂耗时相同（四条用例的中位数分别为 7.4 / 3.9 / 4.2 / 4.5 秒与 7.4 / 4.2 / 4.9 / 4.1 秒），所以这些超时来自负载，而非本次改动。Web Shell 包的 lint、Prettier 与 typecheck 通过；diff 范围的测试体积 evaluator 报 0 red、0 yellow；文件行数棘轮、CI 预算与工作流体积门禁通过。Playwright 在 Chromium 与移动端 Chromium 上 18/18，在 Debian 12 容器的 WebKit 上 PR 决策 spec 2/2。此前几个 head 上 CI 里为红的用例在合并后的树上通过：settings-mobile 的 smoke 用例在 WebKit 与移动端 Chromium 上各 2/2，files 的 smoke 用例在 Chromium 上 1/1。真实 daemon 场景 6/6，首次尝试即创建会话。

## 第九轮：第四次合并 main；第九轮评审延后的三条建议

自上次合并以来 `main` 又前进了，`Linux unit tests (shard 2/2)` 也因一个新的原因在 `main` 上变红：`hosted-harness-telemetry.test.ts` 的一条用例自 #20093 起挂起，#20109 修复了它。在上一个 head 上，该分片恰好只败在这一条用例上（`1 failed | 19313 passed`），本 PR 涉及的区域没有任何失败。本次合并带进了那处修复，且没有改动 `packages/web-shell` 下的任何文件；在每个文件上，本 PR 的净增量与合并前逐行相同。

第九轮评审在正文里记了三条延后的建议，不在任何行内线程中。三条都对着代码核实过，均已采纳。

**解析器拒绝时的键保留了 query 与 fragment。** 客户端 `canonicalSessionPrUrl` 的解析分支按 origin 与 path 给 URL 定键，但解析器拒绝的 URL 却以整串小写后的文本为键，于是这样的 URL 与它的 cache-buster 被算作两个 PR。daemon 的读取校验只检查绑定 URL 的长度、`http(s)` 前缀与是否含控制字符，客户端的可打开性门禁只检查前缀，所以该兜底从手改的 sidecar 可达——正是去重为之存在的那类输入。现在兜底与解析分支一样丢弃 query 与 fragment。两条用例钉住它：键本身（`…/pull/42/?w=1#diff` 变为 `…/pull/42`）与去重（同一绑定带与不带 cache-buster 重复出现时折叠为最新副本）。恢复此前的兜底恰好只让这两条变红，尾斜杠那条用例仍为绿，所以每条用例各有自己的见证。core 的 `canonicalSessionPrUrl` 对解析器拒绝的 URL 保留 query 与 fragment；它的键决定 daemon 的写入方如何匹配重新绑定，因此保持原样，客户端的文档注释写明了这一差异。

**第二轮小节与本文档其余部分矛盾。** 它仍写着行宽预留读取共享的去重集合，而这件事在第七轮就已不再成立。该句现在写明它是何时改变的，并指向下文。

**autofix 菜单没有驱动重复绑定的用例。** 该菜单读取共享的排序 helper，因此静默地获得了去重。现在有一条侧栏用例绑定五条记录，其中 #401 出现两次、较新的一份已合入，并断言菜单只为两个活跃 PR 各提供一次 autofix，最新绑定在前。跳过去重与保留最旧副本都会多出 `#401` 那一项；菜单直接读原始绑定顺序则只有这条用例失败——三种写法都让它变红。

本轮验证（在提交 `a45060b9954` 上实测，Node 22，机器 1 分钟负载在 5 到 44 之间）：仓库构建通过；16 个相关 Web Shell 单测文件在把该次本地运行的测试超时放大到 60 秒后 601/601；Web Shell 包的 lint、Prettier 与 typecheck 通过；diff 范围的测试体积 evaluator 报 0 red、0 yellow；文件行数棘轮、CI 预算与工作流体积门禁通过。Playwright 在 Chromium 与移动端 Chromium 上 18/18，在 Debian 12 容器的 WebKit 上 PR 决策 spec 2/2、settings-mobile smoke 用例 2/2，该 smoke 用例在移动端 Chromium 上 2/2，files 的 smoke 用例在 Chromium 上 1/1。真实 daemon 场景针对由合并后的树构建出的 daemon 通过 6/6，首次尝试即创建会话。九条单测变异见证与两条触摸目标 CSS 变异都各自在目标断言处被击杀：其中四条单测变异为本轮新增（此前的兜底、跳过去重、保留最旧副本、菜单读原始顺序），其余七条沿用自此前各轮。

## 第十轮：第十轮评审的一条延后建议

第十轮评审在正文里记了一条延后的建议，不在任何行内线程中。对着代码核实并实测后采纳，代码提交为 `f31521ae998`。

**解析器拒绝时的键不再忽略首尾空白。** 第四轮把兜底对齐 core 时替换掉了合并基线的 `url.trim()`，trim 因此丢失。解析分支对首尾填充不敏感，因为 URL 解析器会忽略首尾空白；但兜底随后把带尾部空格的副本与无空白的副本定成不同的键——已实测：`…/pull/42  ` 对 `…/pull/42`。尾部空格确实能到达兜底：它能通过 daemon 的校验（校验拒绝控制字符，但不拒绝空格），而客户端门禁只为自己的前缀测试做 trim。首部空格或制表符则会被 daemon 连同整份列表一起拒绝，经那条路不可达。现在兜底先 trim。两条用例钉住它：键本身，以及去重（同一绑定以带尾部空格的副本重复出现时折叠为最新副本）。只去掉 trim 恰好让这两条变红，而仅差 query 与尾斜杠的用例保持绿。core 的兜底同样保留这类 URL 的空白；客户端的文档注释写明了全部三处差异。

本轮验证（在提交 `f31521ae998` 上实测，Node 22；门禁与验证链期间机器 1 分钟负载在 38 到 61 之间，本段末尾提到的复跑期间在 60 到 103 之间）：Web Shell 包构建通过；16 个相关 Web Shell 单测文件在把该次本地运行的测试超时放大到 60 秒后 602/602；Web Shell 包的 lint、Prettier 与 typecheck 通过；diff 范围的测试体积 evaluator 报 0 red、0 yellow；文件行数棘轮、CI 预算与工作流体积门禁通过。Playwright 在 Chromium 与移动端 Chromium 上 18/18，在 Debian 12 容器的 WebKit 上 PR 决策 spec 2/2、settings-mobile smoke 用例 2/2，files 的 smoke 用例在 Chromium 上 1/1。真实 daemon 场景 6/6，首次尝试即创建会话。十条单测变异见证与两条触摸目标 CSS 变异都各自在目标断言处被击杀；只去掉 trim 恰好让两条新用例变红。有一条本地臂如实披露，不计为首跑通过：settings-mobile smoke 用例（移动端 Chromium）在验证链里失败过一次——重载后 20 秒内导航尚未渲染——同一命令原样复跑 2/2 通过。

`4885f7b4e0e`（本轮之前的 head）的 CI：合并 ruleset 要求的检查里，除等待评审的 `Approval gate` 外全部通过，其中包括 `Test (ubuntu-latest, Node 22.x)` 及其下的 `Linux unit tests (shard 2/2)`——它在此前几个 head 上一直为红。`web-shell E2E Smoke` 的两个分片为红，而 ruleset 并不要求它们。shard 2/2 报三条 60 秒测试超时，全部位于本次改动未触及的 spec（`web-shell.standalone.spec.ts` 与 `web-shell.transcript-composer-alignment.spec.ts`），这三条用例在本树上本地通过（3/3）。shard 1/2 的 446 条用例全部启动，但作业在时限处被终止、未打印汇总，没有报告任何失败用例。同一时间窗内 #19881 的 smoke 分片出现了同型超时签名（1 failed、3 flaky、1.2 小时）。两个分片都记为 runner 偏慢，而非本次改动。
