# Web Shell 侧栏子会话展开控制

[English](2027-01-02-web-shell-sidebar-child-disclosure.md) | [简体中文](2027-01-02-web-shell-sidebar-child-disclosure.zh-CN.md)

## 问题与范围

一个父会话可能有几十甚至上百个子会话。当前侧栏虽然先展示有限预览，但点击子会话展开按钮后会直接切换为展示所有已加载子会话。大型会话族因此会占满整个导航区域，展开按钮也很难再次触达。

本次改动只作用于 Web Shell 侧栏。不修改 Daemon 协议、会话目录请求、服务端分页、归档行为或用户设置。

## 目标

- 桌面端首次保持 5 行子会话预览，触屏端保持 3 行。
- 继续使用已有的每批 10 行步进，而不是一次挂载所有剩余子会话。
- 在有界预览中保留需关注、当前、编辑中、聚焦中和打开行菜单锚点的子会话。
- 用户无需先展示全部子会话，就能把已展开的会话族恢复到有界预览。
- 父子树的展开偏好与临时子会话预览数量分离。
- 保持焦点、展开按钮滚动处理、搜索强制展开、定时任务分组、Working 折叠、选择和 PR 栈顺序不变。

## 当前状态

`sessionTree.ts` 负责选择首次子会话预览，并在最后一个可见子会话之后生成展开按钮。`useSessionTree.ts` 以 `showAllParentIds` 的形式在内存中保存完整展开状态，因此一次点击会展示某个父会话的全部已加载子会话。`SessionTreeControls.tsx` 渲染按钮，并负责焦点和滚动位置协调。`WorkspaceSection.tsx` 与 `WebShellSidebar.tsx` 分别为次工作区和主工作区构建同一棵树。

## 方案

### 子会话分批预览

把每个父会话的布尔型“完整展开”状态替换为内存中的可见子会话数量 `Map`。初始限制仍为 5 或 3。每次点击子会话展开按钮按 `Math.min(SIDEBAR_SESSION_EXPAND_STEP, attention.length || hidden.length)` 增加请求数量——最多增加 10 个；存在隐藏需关注子会话时，本批止于需关注队列末尾（以 10 个为上限），否则展示至多 10 个普通子会话——避免为了查看剩余活跃项而顺带摊开普通历史子会话。已有的当前行、需关注行等固定行选择仍会在请求数量范围内生效，避免大型会话族因为固定行而失去边界。当某次点击揭示了最后一批隐藏子会话时，父会话会记录无上限的请求数量，使已全量展开的会话族在后续新增子会话到来时继续保持全量展示（在展开区域保持挂载期间，直到用户复位/折叠，或搜索/会话族收缩回基础预览）。

只要仍有隐藏子会话，或者当前展示数量超出基础/固定预览边界，展开区域就会继续渲染，包含：

- 主按钮：仍有隐藏项时显示 `再显示 N 个`（有隐藏需关注项时附最高优先级状态汇总），全部已加载子会话可见后切换为 `收起`；
- 次按钮：当已超出默认预览且仍有隐藏项时，在 `再显示 N 个` 旁边提供 `收起` 按钮。

`收起` 只把子会话预览数量恢复到默认有界值，不关闭父会话，并将焦点稳定保留在主展开按钮上。父会话树按钮仍负责完全收起整个会话族，并清理临时子会话预览。

搜索继续绕过子会话限制；切换工作区存储作用域、会话族离开当前列表或父会话被显式收起时，临时数量会被重置。

### 需关注状态优先级

继续使用已有的状态优先级：审批、输入、接续、错误、运行中、未读，最后是普通子会话。实现也会按侧栏行状态识别 `needsContinuation`。需关注行优先占用有界预览，但不会在没有导航或焦点固定时突破预览上限。

本切片不单独增加“已完成”分组，因为会话摘要对所有已加载子会话没有可靠的统一完成状态判别。渐进式展开是第一层改进中更安全的历史项控制方式。

### 按会话族复位

复位操作放在子会话展开按钮旁边。当某个会话族已经超出桌面 5 行或触屏 3 行的有界预览、且仍有子会话隐藏时，第二个 `收起` 操作只删除该父会话的临时子会话预览数量，将其恢复到基础预览。当所有已加载子会话都可见时，主展开按钮变为 `收起` 并执行相同复位。父会话树按钮仍负责收起整个会话族。

这样无需增加常驻侧栏控件、全局批量操作或显示菜单入口，就能在当前会话族旁边完成复位。其他父会话、工作区展开、Working 折叠和服务端分页均不变。

## 受影响文件

- `packages/web-shell/client/components/sidebar/sessionTree.ts`
- `packages/web-shell/client/components/sidebar/useSessionTree.ts`
- `packages/web-shell/client/components/sidebar/SessionTreeControls.tsx`
- `packages/web-shell/client/components/sidebar/sessionTree.test.ts`
- `packages/web-shell/client/components/sidebar/useSessionTree.child-batch.test.tsx`
- `packages/web-shell/client/components/sidebar/WebShellSidebar.session-tree.test.tsx`
- `packages/web-shell/client/components/sidebar/WebShellSidebar.css.test.ts`
- `packages/web-shell/client/components/sidebar/WebShellSidebar.module.css`
- `packages/web-shell/client/e2e/web-shell.session-tree.spec.ts`
- `docs/design/2027-01-02-web-shell-sidebar-child-disclosure.md`
- `docs/design/2027-01-02-web-shell-sidebar-child-disclosure.zh-CN.md`

## 范围边界

- 不新增侧栏设置。
- 不改 `ActivityDateSessions`、Daemon API、SDK 类型、服务端分页或会话目录存储。
- 本切片不引入虚拟滚动；有界分批展示会消除一次点击挂载大型列表的问题。
- 不让所有需关注行无限突破边界；预览限制仍是导航护栏。
- 不把临时子会话数量持久化到 localStorage。

## 风险与缓解

- **展开状态变化导致焦点丢失：** 保留现有稳定 disclosure key 以及焦点/滚动协调逻辑，并增加中间批次和复位测试。
- **当前子会话被有界预览隐藏：** 保留现有固定行选择，并测试大型会话族末尾的当前子会话。
- **搜索或定时任务分组绕过新状态：** 保留搜索不限制子会话的路径，`withScheduledTaskRoots` 只转发控制器，不改变其分组语义。
- **选择包含隐藏子会话：** 保持在 `buildSessionTree` 中先裁剪，选择逻辑只接收已展示行。
- **触屏控件重叠：** 在 `.mobileOpen` 与 `@media (pointer: coarse)` 中都将展开和复位放在同一 flex 行，允许主操作收缩，并为复位按钮保留触屏目标宽度与尾部留白；验证 390px 与 320px 视口及 RTL/CSS 单测。

## 验证计划

- 运行 `sessionTree`、`useSessionTree.child-batch`、`useSessionTree.child-preview`、`WebShellSidebar.session-tree`、`WorkspaceSection.session-tree`、`WebShellSidebar.css.test.ts` 和 `WebShellSidebar.rtl.css.test.ts` 的定向单测。
- 运行 Web Shell lint、格式检查、typecheck、build，并在桌面和触屏项目运行定向会话树浏览器 E2E。
- 覆盖一个超过 100 个子会话的父会话、两个当前/需关注子会话、中间批次展开、预览复位、键盘焦点、搜索、选择和第二个会话族。
- 检查最终 diff，确认没有修改 Daemon、SDK 或服务端文件。

## 验收标准

- 一个包含 103 个已加载子会话的会话族，打开后桌面展示 5 个、触屏展示 3 个。
- 每次点击展开按钮最多增加 10 个子会话；存在隐藏需关注子会话时本批止于需关注队列末尾（仍以 10 个为上限），否则最多展示 10 个普通子会话，剩余不足 10 个时展示全部剩余子会话。
- 已全量展开的会话族在保持超出基础预览且未搜索/未收起期间，新增子会话到达时继续保持全量展示（并保持可收起），不会退回分批态。
- 中间批次可以把预览复位到有界数量，且父会话仍保持展开。
- 当前、编辑中、聚焦中、菜单锚点、审批、输入、接续、错误、运行中和未读子会话遵循现有有界优先级规则。
- 搜索仍展示所有匹配的子会话，且不持久化父会话展开。
- 既有工作区和父会话收起、选择、定时任务分组、Working 折叠及栈顺序保持不变。
