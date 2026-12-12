# 共享侧栏外框（sidebar-core S3）

[English](shared-sidebar-shell.md) | [简体中文](shared-sidebar-shell.zh-CN.md)

状态：已在分支 `refactor/sidebar-core-shell-1228ca`（base `2b7e9e899d7`）本地
实现；未提交、未推送、未建 PR。Daemon 侧接入已完成；Managed 独立入口的接入
留待 S7 切片。

## 问题

Daemon 侧栏（`packages/web-shell/client/components/sidebar/WebShellSidebar.tsx`，
约 1.2 万行）把外框、导航 Rail、品牌 Header、Footer、折叠控件与拖宽交互全部
内联实现。Managed 独立入口（`ManagedSessionsPage`）自绘扁平导航，完全不共享
这套外框，两个产品在布局、键盘行为与主题上各自漂移。统一工程照 `chat-core`
的模式（contract + 共享视图 + 边界门禁）把共享侧栏表面抽到
`packages/web-shell/client/sidebar-core/`。S3 只覆盖外框。

## 目标

- 侧栏外框、Rail、品牌 Header、Footer、折叠控件与宽度/拖宽交互只有一份共享
  实现。
- Daemon 侧栏消费共享视图，行为与 DOM 零预期变更。
- 共享视图不带后端依赖、不含 `managedMode` 分支，S7 可以直接在
  `managed-host.tsx` 下挂载而不破坏 `chat-core/boundary.test.ts` 钉住的
  零 daemon 导入边界。

## 范围边界

S3 拥有（抽入 `client/sidebar-core/`）：

- `SidebarShell.tsx` —— `<aside>` 外框：类组合
  （`sidebar`/`railLayout`/`collapsed`/`resizing`/`mobileOpen`/`withVersion`）、
  宽度 CSS 变量、`data-compact`/`data-narrow`/`data-ultra-narrow`/
  `data-action-sheet` 属性、`role="separator"` 拖宽手柄与触摸握把。
- `useSidebarResize.ts` + `sidebarWidth.ts` —— 宽度偏好持久化
  （`qwen-code-web-shell-sidebar-width`）、窗口/容器夹取、拖拽折叠阈值、
  RTL 拖拽方向、指针捕获与收尾、窗口缩放重夹取、rail 布局最小宽度加成。
- `SidebarRail.tsx` —— rail 布局：Home 入口槽、溢出感知主导航
  （`RAIL_ITEM_HEIGHT=40`、`RAIL_ITEM_GAP=6`、`RAIL_SECTION_GAP=16`）、rail
  高度测量、导航提示弹层、带溢出条目的 More 弹层、rail 底栏
  （settings/More/折叠）。同时导出平铺布局的 `SidebarPrimaryNav`。
- `SidebarHeader.tsx` —— 品牌 `topRow`：内置 Qwen 标志（深/浅两套）、
  `BrandLogoImage` 解码失败回退、宿主 `branding.render` 覆盖、品牌名可见性、
  尾随 `actions` 插槽。
- `SidebarFooter.tsx` —— footer 布局：版本行、设置入口、主题切换
  （Dark↔Light 翻转）、宿主自定义条目，以及 update、local files、
  desktop relay、总览/状态按钮、折叠控件的插槽。
- `SidebarCollapseButton.tsx` —— 折叠/展开 vs 移动抽屉关闭。
- `contract.ts` —— `SidebarNavEntry`、`SidebarFooterCustomItem`。
- `boundary.test.ts` —— `sidebar-core/**` 零 daemon 导入（静态/动态/类型）
  加 `managedMode` token 门禁。

明确不碰：会话行、会话菜单、工作区区块、搜索/归档、移动端抽屉/Action Sheet/
长按行为、`App.tsx`、`ManagedSessionsPage`、`ManagedAgentWebShell` 与任何后端。
移动抽屉开合状态仍由宿主受控（`mobileOpen` / `onMobileClose` props）；S3 只
渲染其隐含的外框类。

## 设计决策

1. **受控 props + children/插槽，共享视图内无 controller。** 所有后端相关
   能力（更新控件、daemon 状态按钮、local files、desktop relay、总览页、
   健康条、activity/搜索开关、会话状态徽标）都以宿主渲染的 `ReactNode`
   插槽或已解析数据（`SidebarNavEntry`、`SidebarFooterCustomItem`）传入。
   共享视图从不读 capabilities、页面或连接状态。
2. **CSS 原地不动。** 共享组件直接导入
   `components/sidebar/WebShellSidebar.module.css`（S1 共享会话行已有的
   先例）。不复制、不搬移 CSS，哈希类名、RTL 规则与主题 token 逐字节不变，
   既有 CSS 契约测试保持原义。
3. **DOM 保真。** 抽取保留元素顺序、属性、`data-web-shell-*` 钩子、aria
   标签与 ref（`asideRef`、Home 触发器 ref）。`WebShellSidebar` 从
   `sidebar-core/sidebarWidth` 重导出 `SIDEBAR_RAIL_WIDTH` 供既有消费方
   （`App.tsx`）使用。
4. **状态归属。** 宽度状态、拖拽收尾、rail 高度测量与导航提示状态移入
   sidebar-core，因为它们是纯交互机制。`moreOpen`、`homePreviewOpen`、
   折叠偏好与移动端开合留在宿主，因为导航策略（`openNavigation`、列恢复）
   依赖它们。
5. **主题切换副作用留在宿主。** 共享 footer 只做 Dark↔Light 翻转并调用
   `onThemeChange`；Daemon 调用方照旧额外关闭 More 弹层。

## 约束

- `sidebar-core/**` 不得导入 `@qwen-code/sdk`、`daemon-react-sdk` 或任何
  `daemon/` 模块（值或类型、静态或动态）；由 `sidebar-core/boundary.test.ts`
  带负对照夹具强制执行。
- 共享视图内不得出现 `managedMode`（或等价后端模式）分支。
- 共享视图可用无后端依赖的 client 基础设施：`i18n`、`brandContext`、
  `themeContext`、`components/ui/popover` 与纯函数
  `mobile-sidebar-layout` 提示判定。

## 风险

- rail 溢出计算对测量高度敏感；回归会表现为条目过早/过晚收进 More。由桩掉
  rail 高度的单测与既有 rail E2E 规格覆盖。
- 拖宽持久化语义（容器上限 vs 窗口偏好）微妙；hook 逐字保留原分支，并由
  专门单测覆盖（含容器封顶与 RTL 臂）。
- `WebShellSidebar.current-session-delete.test.tsx` 的继承红（4 条多选/批删
  用例）在 base 提交同样存在（base 臂运行已验证）；与 S3 无关，未触碰。

## 验证

- `sidebar-core` 单测：8 文件 / 44 用例（宽度助手、resize hook 含拖拽折叠/
  点击/取消/RTL/容器封顶/窗口收缩、外框属性/ref/双拖宽面、折叠按钮、
  Header 品牌回退、Footer 主题/设置/自定义条目/插槽、rail 溢出/提示/设置、
  带负对照的边界门禁）。
- 回归：`WebShellSidebar.*` 家族 + `chat-core/boundary.test.ts` +
  `App.custom-sidebar.test.tsx` —— 26 文件，645 过 / 4 继承红（base 臂已
  验证）。相邻导航套件 —— 8 文件 / 298 过。
- `npm run build --workspace=@qwen-code/web-shell`、全仓 `npm run typecheck`
  （所有 workspace 绿）、定向 ESLint（0 错 0 警）与 Prettier（干净）、
  `build:managed-host`（绿）。重建期间出现的 `web-templates` 文档运行时体积
  警告属继承：transcript bundle 不含侧栏代码（`dist/transcript.js` 中侧栏
  标记零命中），且体积仍在硬上限之下。
- 浏览器验收：在本工作树专用 dev server 上，navigation-rail、footer-overflow、
  minimal-navigation、workspace-sidebar 四套 chromium E2E 共 26/27 绿。唯一
  失败（`navigation-rail.spec.ts:503`，composer 点击永不稳定）在 base 提交
  以完全相同的步骤与调用日志复现（base 臂已验证），属继承红。详见
  `.qwen/e2e-tests/shared-sidebar-shell.md`。

## 验收标准

- 外框区域 Daemon 侧栏渲染出与 base 提交相同的 DOM/属性/类；折叠、拖宽、
  rail More/溢出、主题切换与品牌回退行为一致。
- `sidebar-core` 通过边界门禁；`managed-host` 依赖图保持零 daemon。
- 改动不越出拥有面（diff 审计验证）。

## 后续

- S7：在 Managed 独立入口以 Managed controller 挂载共享外框；补 capability
  门控与双入口视觉回归。
- S2/S4–S6 切片（工作区分组、Managed 接入、搜索/归档、后端能力）仍各自独立。
