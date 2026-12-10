# Web Shell 会话内 PR 状态

[English](web-shell-session-pr-status.md) | [简体中文](web-shell-session-pr-status.zh-CN.md)

状态：2026-12-10 已实现并在本地验证。改动前已在全局安装的 `qwen` 0.29.8 Web Shell 复现缺口。聚焦单测、既有 App 测试、桌面和移动浏览器验证、仓库 build/typecheck/bundle 均通过。尚未单独执行的迟到响应场景与 Linux WebKit 不等于真实 iOS 的边界详见 `.qwen/e2e-tests/web-shell-session-pr-status.md`。已完成的功能和合并最新 main 后的验证已发布于 [PR #19800](https://github.com/QwenLM/qwen-code/pull/19800)；独立[验证报告](https://github.com/QwenLM/qwen-code/pull/19800#issuecomment-7577535432)记录了逐项执行结果、截图及已声明的平台验证边界。

## 问题与现状

会话侧栏已经通过紧凑徽章和 hover/点击详情展示绑定的 PR。详情包含生命周期、合并与检查信号、评审状态、评论、远端更新和快照时间。然而，普通会话头部只渲染会话标题，没有使用 `currentSessionSummary.prs`。

因此，在窄屏触摸设备上进入会话后，PR 状态就被收进了侧栏抽屉。用户如果打开 daemon Web UI 判断 PR 是否需要处理，就必须离开当前会话并重新展开会话列表。daemon 已经持有快照时，把打开 GitHub 当作主要兜底并不可取。

所需数据和大部分展示已经存在：

- `DaemonSessionSummary.prs` 携带绑定及其 activity 快照。
- `derivePrAttention` 和 `describePrAttention` 提供共享状态语义。
- `SessionPrStateIcon`、`PrAttentionSignals` 和 `PrAttentionDetailList` 提供现有视觉语言。
- `SessionDetailsContent` 按最新在前列出全部可打开绑定。
- `SessionDetailsTooltip openOnClick` 提供可键盘操作的桌面 Popover。
- `SessionActionSheet` 已经嵌入同一详情，并处理 safe-area、滚动、portal 和焦点。

## 目标

1. 不重新打开侧栏，也能在会话内看到 PR 摘要。
2. 窄屏用户点按摘要后，能在既有详情 Popover 查看完整 PR 状态。
3. 不打开 GitHub 也能理解摘要：明确指出 PR 和当前最重要的结论，包括待完成事项而不只是失败。
4. 复用既有状态派生和详情，不建立第二套 PR 状态合同。
5. 打开详情时，通过既有状态加载链路刷新当前会话摘要。

## 非目标

- 不做 rerun、approve、merge 或其他 GitHub 写操作。
- 不新增全局轮询，也不加快全局 PR-watch 周期。
- 本切片不重构 Change Overview，也不整合 PR 文件差异。
- 不在聊天消息、composer/status row 或转录正文里增加全宽 PR 信息流。
- 不改变绑定来源、绑定上限或「最新一条加溢出数量」的摘要约定。
- 不新增 daemon 或 SDK 响应字段。

## 方案

### 头部摘要

普通 `ChatContextHeader` 接收可选的次级内容。当前会话有至少一个可打开的 PR 绑定时，`App.tsx` 提供 `SessionPrHeaderStatus` 控件；否则头部保持当前布局。

宽布局下，控件位于标题旁；`compactShell` 下，控件位于整个标题/动作区下方的全宽短行，而不是继承标题槽的受限宽度。这样状态结论仍可读，并保留现有 workspace 图标、标题截断与头部动作。

摘要沿用侧栏约定：

- 最新可打开绑定显示为 `#N`，额外绑定显示 `+M`。
- 复用生命周期/draft 图标和 attention 图标。
- 显示 `describePrAttention` 中优先级最高的现有文字结论，例如冲突、失败或待完成检查、未解决评审事项或可合并状态。没有 attention 项时显示生命周期标签。
- 即使可见文字被截断，按钮的可访问名称仍包含 PR 编号、生命周期和全部当前 attention 标签。
- 不因摘要或详情打开就确认评论或远端更新；既有 acknowledgement 仍只在实际打开外部 PR 后发生。

摘要是打开详情的按钮，不是把既有外链徽章再包进另一个交互控件。

### 详情展示

宽布局与紧凑布局统一使用设置了 `openOnClick` 和 `side="bottom"` 的 `SessionDetailsTooltip`。它渲染 `SessionDetailsContent`，按最新在前列出全部可打开绑定，并使用与侧栏一致的 activity 和 issue 语义。既有 portal、碰撞处理、纵向滚动、Escape 和焦点恢复均直接共享，不重新实现。

窄屏保留一整行供触摸使用，摘要按内容定宽并居中，但详情不再在底部 Sheet 与 Popover 之间切换。统一使用一层 overlay 实现，避免双实现的打开态归属和焦点竞态。resize 后摘要与结论文字必须仍然可达；既有 Tooltip 继续负责自身内容的定位或关闭，本切片不新增跨布局焦点或 portal 生命周期规则。

### 快照刷新与时效

打开详情时递增一个 session-status 刷新 token，让既有 summary effect 重跑。该 effect 继续沿用当前的会话类型分派、请求序号、逻辑会话键和所有权守卫，不新增并行 fetch 实现或轮询定时器。

刷新进行中继续显示当前快照。现有 `observedAt`、评论观察时间和远端 head 展示继续说明快照时效。刷新失败不会清空可见标题，也不会用空 PR 状态覆盖有效快照。

## 涉及文件

- `packages/web-shell/client/App.tsx`：提供当前摘要、紧凑布局状态、头部元信息与刷新触发。
- `packages/web-shell/client/components/ChatContextHeader.tsx` 及其 CSS/测试：增加可选次级内容和自适应放置。
- `packages/web-shell/client/components/SessionPrHeaderStatus.tsx` 及其 CSS/测试：实现摘要按钮与共享详情组合。
- `packages/web-shell/client/e2e/web-shell.session-pr-status.mobile.spec.ts`：在移动浏览器证明真实 compact-shell 点按链路；可另以桌面 spec 覆盖 Popover。

现有 PR 派生、详情与 daemon/SDK 实现只做复用，不改变行为，除非验证发现直接集成缺陷。

## 约束与风险

- 在 320 px 与 390 px 下，头部必须保留 `min-width: 0`、标题截断和不可收缩动作区。
- 摘要按钮不得包含外链徽章，也不得形成嵌套交互控件。
- 多 PR 摘要仍只描述最新绑定；详情必须列出全部绑定，不得把最新状态暗示为聚合状态。
- 过期或部分 activity 继续使用现有保守语义，缺失观察不得变成绿色可合并结论。
- 改变布局不得混用两层 overlay 实现；显式打开和关闭沿共享 Tooltip 的焦点恢复。
- 桌面 Chromium 的窄视口测试不是 iOS 触摸证据；验收必须运行 `mobile-webkit` 并保留 WebKit 截图。

## 验证与验收标准

1. 有一个绑定 PR 的会话，不打开侧栏也能看到与侧栏一致的最新编号和状态语义。
2. 多个绑定时，摘要显示最新加溢出数量，详情按最新在前列出全部可打开绑定。
3. 宽布局点击与紧凑布局点按都打开既有可滚动详情 Popover；resize 后摘要仍可见，且可正常重新打开详情。
4. 打开详情通过既有 summary loader 请求刷新；先前会话的迟到响应不得覆盖当前会话。
5. 320 px 与 390 px 布局没有横向溢出，标题、摘要和现有动作都可触达。
6. 各展示形态下的键盘激活、Escape、外链激活和焦点恢复均正常。
7. `mobile-webkit` 与 `mobile-chromium` E2E 使用真实点按；WebKit 截图覆盖 open 与失败/待完成 PR 状态，包括长状态文本和多 PR。
8. 聚焦单测、Web Shell typecheck/lint/format、仓库 build/typecheck 和 bundle 均完成。结果及环境限制记录在 E2E 计划中。

## 待决问题

本切片没有。Change Overview 整合或更多 GitHub 操作需要另行决策。
