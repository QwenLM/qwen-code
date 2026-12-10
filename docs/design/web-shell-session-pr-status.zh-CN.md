# Web Shell 会话内 PR 状态

[English](web-shell-session-pr-status.md) | [简体中文](web-shell-session-pr-status.zh-CN.md)

状态：2026-12-10 已在 [PR #19800](https://github.com/QwenLM/qwen-code/pull/19800) 上完成修订实现并在本地验证。聚焦单测、既有 App 测试、桌面 Chromium、移动 Chromium、移动 WebKit（Debian 12 容器）及仓库 build/typecheck/bundle 均已通过。剩余平台验证边界（Linux WebKit 不等于真实 iOS，未测 macOS/Windows）记录在 `.qwen/e2e-tests/web-shell-session-pr-status.md`。

## 问题与现状

会话侧栏已经通过紧凑徽章和 hover/点击详情展示绑定的 PR。详情包含生命周期、合并与检查信号、评审状态、评论、远端更新和快照时间。然而，普通会话头部只渲染会话标题，没有使用 `currentSessionSummary.prs`。

因此，在窄屏触摸设备上进入会话后，PR 状态就被收进了侧栏抽屉。用户如果打开 daemon Web UI 判断 PR 是否需要处理，就必须离开当前会话并重新展开会话列表。daemon 已经持有快照时，把打开 GitHub 当作主要兜底并不可取。

所需数据和大部分展示已经存在：

- `DaemonSessionSummary.prs` 携带绑定及其 activity 快照。
- `derivePrAttention` 和 `describePrAttention` 提供共享状态语义。
- `SessionPrStateIcon`、`PrAttentionSignals` 和 `PrAttentionDetailList` 提供现有视觉语言。
- `SessionDetailsContent` 按最新在前列出全部可打开绑定，并同时支持 `popover` 与 `sheet` 变体。
- `SessionDetailsTooltip openOnClick` 提供可键盘操作的桌面 Popover。
- `SessionActionSheet` 已经以 `variant="sheet"` 嵌入 `SessionDetailsContent`，具备 `85dvh`、safe-area padding、纵向触摸滚动、明确关闭按钮、portal 层级和焦点恢复。

## 目标

1. 不重新打开侧栏，也能在会话内看到 PR 摘要。
2. 窄屏用户点按摘要后，能在既有底部抽屉（`variant="sheet"`）中查看完整 PR 状态，且打开时保持顶部 PR 结论可见，而不是自动滚到底部的复制按钮。
3. 不打开 GitHub 也能理解摘要：明确指出 PR 和当前最重要的结论，包括待完成事项而不只是失败。
4. 让会话内摘要与会话目录保持同步，避免进入会话时的布局跳动，也避免打开详情时附带重扫 200 条 legacy 目录。
5. 复用既有状态派生和详情，不建立第二套 PR 状态合同。

## 非目标

- 不做 rerun、approve、merge 或其他 GitHub 写操作。
- 不新增全局轮询，也不加快全局 PR-watch 周期。
- 本切片不重构 Change Overview，也不整合 PR 文件差异。
- 不在聊天消息、composer/status row 或转录正文里增加全宽 PR 信息流。
- 不改变绑定来源、绑定上限或「最新一条加溢出数量」的摘要约定。
- 不新增 daemon 或 SDK 响应字段。

## 方案

### 头部布局与摘要

当前会话有至少一个可打开 PR 绑定时，`App.tsx` 渲染 `SessionPrHeaderStatus` 控件；没有可打开 PR 时不渲染额外内容，完全保持原头部布局。

- **宽布局**：`ChatContextHeader` 在现有标题行内把 `secondaryContent` 放在标题旁。
- **紧凑布局（`compactShell`）**：`.chatHeaderRow` 保留原本的 3 层 DOM 祖先结构（`.appShell` → `.contextShell` → `.chatHeaderRow` → `header`），保持左侧汉堡菜单、`ChatContextHeader` 与工作流按钮在单行垂直居中对齐（有次级行时通过 `.chatHeaderRowWithPrSubrow` 隐藏自身底边框）。`.chatHeaderPrRow` 作为紧随其后的正常文档流兄弟节点承载底边框，不用绝对定位，也不硬编码外边距。手机软键盘弹起遮挡视口（`data-visual-viewport-occluded`）时，`.chatHeaderPrRow` 自动收起且 `.chatHeaderRowWithPrSubrow` 恢复底边框，把纵向空间让给输入和对话。

摘要沿用侧栏约定：

- 最新可打开绑定显示为 `#N`，额外绑定显示 `+M`。
- 复用生命周期/draft 图标和 attention 图标。
- 显示 `describePrAttention` 中优先级最高的现有文字结论，例如冲突、失败或待完成检查、未解决评审事项或可合并状态。没有 attention 项时显示生命周期标签。
- 仅剩终态 PR（`merged` 或 `closed` 且无开放 attention 项）时降低视觉权重，同时仍可点开查看历史详情。
- 即使可见文字被截断，按钮的可访问名称仍包含 PR 编号、生命周期和全部当前 attention 标签。
- 头部按钮不挂侧栏专用的 `data-web-shell-pr-badge` 标记，也不因摘要或详情打开就确认评论或远端更新；既有 acknowledgement 仍只在实际打开外部 PR 后发生。

摘要是打开详情的按钮，不是把既有外链徽章再包进另一个交互控件。

### 自适应详情展示

- **桌面端（宽布局）**使用 `SessionDetailsTooltip`（`openOnClick`、`side="bottom"`），以 Popover 变体渲染 `SessionDetailsContent`。
- **移动端（`compactShell`）**使用 `SessionActionSheet`（`showDetails`、空动作列表、通过 callback ref 指向当前已连接摘要按钮的 `returnFocusEl`）。它以 `variant="sheet"` 渲染 `SessionDetailsContent`，天然继承移动端决策增强（如移动端主结论视图与后续单 PR 刷新按钮），打开时保持 `scrollTop === 0`，并保留 `85dvh`、safe-area padding、`touch-action: pan-y`、下滑关闭与明确关闭按钮。

跨越 `compactShell` 断点时会关闭旧弹层，绝不同时出现 Popover 和 Sheet。

### 目录同步与轻量刷新

`SessionCatalogStore` 提供同步缓存读取（`peekSessionSummary`）与工作区页变更订阅（`subscribeWorkspacePages`），不额外调度网络请求。`useSessionPrHeaderSync` 统一协调三件事：

1. **首帧同步预读**：切换逻辑会话时，在与标题预读相同的 layout pass 里从目录缓存预填 `currentSessionSummary`，避免等 `/status` 返回后头部突然增高导致页面跳动。
2. **后台目录实时同步**：订阅工作区目录页提交，用户停留在会话内时，后台 PR watch 刷新结果会自动反映到顶部摘要。合并时权威替换 `prs` 与 `prsUnreadable`（解绑 PR 时立即清空头部），同时保留 `worktree`、`branch` 和 `displayName` 回退值。
3. **打开详情轻量单会话刷新**：打开详情时仅在共享的请求代际、逻辑会话键和 owner 守卫下调用 `sessionStatus(sid)`（standalone 会话调用 `getStandaloneSession(sid)`），绝不再触发 200 条 legacy 目录重扫。刷新失败时保留最后一份有效快照，先前会话的迟到响应会被丢弃。

## 涉及文件

- `packages/web-shell/client/session-catalog/session-catalog-store.ts` 及其测试：新增 `peekSessionSummary` 和 `subscribeWorkspacePages`。
- `packages/web-shell/client/hooks/use-session-pr-header-sync.ts` 及其测试：实现目录预读、后台订阅与轻量单会话刷新。
- `packages/web-shell/client/App.tsx` 与 `App.module.css`：接入 `useSessionPrHeaderSync`，实现正常文档流两行头部与软键盘自动收起。
- `packages/web-shell/client/components/ChatContextHeader.tsx` 及其 CSS/测试：支持宽布局标题旁的 `secondaryContent`。
- `packages/web-shell/client/components/SessionPrHeaderStatus.tsx` 及其 CSS/测试：实现摘要按钮、终态降噪样式、桌面 Popover 与紧凑底部 Sheet。
- `packages/web-shell/client/e2e/web-shell.session-pr-status.spec.ts`、`.mobile.spec.ts` 及 `mockDaemon.ts`：覆盖桌面及 Chromium/WebKit 真实触摸链路。

现有 PR 派生、`SessionDetailsContent`、`SessionActionSheet` 与 daemon/SDK 实现只做复用，不改变既有行为。

## 约束与风险

- 在 320 px 与 390 px 下，主行（含左侧汉堡按钮）必须保持单行垂直居中对齐且无横向溢出。
- 打开详情不得触发额外的 200 条 legacy 目录扫描。
- 多 PR 摘要仍只描述最新绑定；详情按最新在前列出全部绑定，不得把最新状态暗示为聚合状态。
- 过期或部分 activity 继续使用现有保守语义，缺失观察不得变成绿色可合并结论。
- 桌面 Chromium 的窄视口测试不是 iOS 触摸证据；验收必须运行 `mobile-webkit` 并目检 WebKit 截图。

## 验证与验收标准

1. 有一个绑定 PR 的会话，不打开侧栏也能看到与侧栏一致的最新编号和状态语义。
2. 多个绑定时，摘要显示最新加溢出数量，详情按最新在前列出全部可打开绑定。
3. 宽布局点击打开详情 Popover；紧凑布局点按打开底部抽屉（`variant="sheet"`），打开时 `scrollTop === 0`，可滚动、有明确关闭按钮，关闭后焦点恢复到摘要按钮。
4. 跨越紧凑/宽屏断点时绝不同时存在两个弹层；软键盘遮挡时紧凑 PR 行隐藏，键盘收起后恢复。
5. 打开详情执行轻量单会话状态刷新，不重扫 200 条 legacy 目录；刷新失败保留有效快照，会话 A 的迟到响应不得覆盖会话 B。
6. 无可打开 PR 的会话不渲染 PR 行或额外高度，汉堡、workspace 与动作控件保持同一行对齐。
7. 后台目录更新会自动同步到当前打开的会话，无需切换会话。
8. 聚焦单测、既有 App 测试、`mobile-chromium` 与 `mobile-webkit` E2E、WebKit 截图目检、lint、格式、build、typecheck 和 bundle 全部通过。

## 待决问题

本切片没有。daemon 侧单 PR 手动刷新和移动端主结论卡片由同伴切片 `mobile-pr-decision-view` 负责，并直接复用同一 `SessionActionSheet` / `SessionDetailsContent` `variant="sheet"` 接口。
