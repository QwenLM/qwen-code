# 会话菜单 P1

[English](session-menu-p1.md) | [简体中文](session-menu-p1.zh-CN.md)

## 问题与范围

P0（#20186）统一了桌面、触屏与最近会话的菜单排序。在主线上跑真实 WebKit 实拍复审后，仍有四类体验与信息密度问题：

1. 会话绑定多个开启中的 PR 时，每条「Watch and fix」都平铺在一级菜单。桌面端在 288 px 宽度下全部截断并把菜单撑高到 430 px 以上；390 px 手机端 Action Sheet 溢出 314 px。
2. 桌面端「会话详情」只能靠悬停触发，键盘用户和最近会话行缺少显式入口。
3. 带多行禁用原因的菜单项把左侧图标垂直居中悬在文字中部，且浅色模式下 `opacity-50` 叠加 `text-muted-foreground` 导致原因文字几乎融进白底。
4. 右侧分组色点复用了左列 14 px 圆点，压过 12 px 次级文字；手机详情卡 PR 行空间紧张时会切掉 PR 编号尾数。

本次 P1 为纯前端改动，不修改 daemon 接口或数据结构，也不包含 P2 项（标记未读、批量操作整合、撤销）。

## 设计

### PR 二级菜单（`pullRequests`）

- PR 动作仍在 `WebShellSidebar.tsx` 单点构建。
- 可操作 `autofix*` 数量为 0 或 1 条时保持一级平铺，确保单 PR 高频场景一步直达且不改变既有单 PR 测试契约。
- 可操作 `autofix*` 达到 2 条及以上时，将全部 `autofix*` 与 `Bind PR`（可用时）合并为第 2 组单一一级项（`id: 'pullRequests'`，右侧摘要 `#<首位号> +<其余数>`）。
- 桌面端渲染 Radix `DropdownMenuSub`（行忙碌时直接渲染禁用的 `DropdownMenuItem`，保持禁用原因可见）。
- 触屏端给 `sidebar-core/SidebarActionSheet` 增加向后兼容的 `subpages` 映射与项级 `subpageId`。原有 `subpage` 与 `opensSubpage` 属性作为共享组件的兼容面保留，并非 Managed 依赖：当前没有任何生产调用方传入它们（仅 `SidebarActionSheet.test.tsx` 覆盖该路径），因此日后移除属于清理而非对 Managed 宿主的破坏性变更。点击「拉取请求」同步切入子页，展示各 PR 动作、分隔线和 `Bind PR`（经 `closeAndRun` 交接焦点给弹窗）。

### 桌面显式「会话详情」入口（`details`）

- 仅当桌面渲染菜单（`!useActionSheet` 且 `menuActions.length > 0`）并且 `sessionActionItems.has('details')` 为真时，在第 3 组 `export` 之前加入「会话详情」（`id: 'details'`）。
- 仅配置 `items: ['details']` 或全部动作都在行内时，依然不渲染「更多操作」触发器。触屏 Action Sheet 顶部已内嵌 `SessionDetailsContent`，不重复列该菜单项。
- 点击「会话详情」打开 `DialogShell` 包裹的 `SessionDetailsContent`（`variant="sheet"`），与 `actionSheetModel` 共用目录实时解析逻辑。弹窗打开时抑制行悬停提示、阻止收起态侧栏自动关闭、所属工作区被移除时同步关闭，并在关闭后把焦点还给菜单触发器。

### 视觉与信息密度打磨

- 存在禁用原因时菜单项/按钮改用顶部对齐（`items-start` + 图标 `mt-0.5`）。原因子标签改为 `text-[11px] leading-snug text-popover-foreground/75`，在深/浅主题叠加 `opacity-50` 下都保持清晰可读。
- 右侧分组色点改为 8 px（`size-2 rounded-full`），分组选择器左列的 14 px 色点保持不变。桌面菜单最大宽度放宽至 `max-w-80`，右侧次级标签放宽至 `max-w-40`。
- 详情卡 PR 行（`.sessionDetailsPrRow`）在超窄视口允许换行兜底，同时在 `sm` 以下隐藏 `Refresh` 按钮文字（`max-sm:sr-only`，保留旋转图标与完整 `aria-label`），使 390 px 手机端单行稳稳容纳完整的 `#<编号>` 链接、刷新图标与 Watch and fix 按钮，既不截断数字也不留换行空洞。

## 验收与验证

- 单元测试与变异测试覆盖桌面/触屏多 PR 二级菜单（含忙碌禁用、`Bind PR` 弹窗焦点交接、单 PR 保持平铺）、桌面「会话详情」弹窗（含 `items: ['details']` 非回归、工作区移除关闭、PR 刷新）、视觉与可访问性回归，以及 P0 遗留守卫补钉。
- 通过 `npm run typecheck`、`ts-file-size-ratchet`、`check-test-file-size`、Prettier、oxlint 与 ESLint。
- 用构建产物 `dist/cli.js serve` 搭配 Playwright WebKit 在桌面（1440×960）与手机（390×844）的深/浅主题下实拍验证，并重跑 P0 菜单探针与分屏选择器探针。无待决问题。
