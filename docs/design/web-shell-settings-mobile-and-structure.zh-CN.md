# Web Shell 设置页移动端体验优化、URL 深链同步与结构收口

[English](web-shell-settings-mobile-and-structure.md) | [简体中文](web-shell-settings-mobile-and-structure.zh-CN.md)

状态：已实现（2026-12-10）

## 问题背景

Web Shell 设置面板目前在移动端/窄屏交互、路由持久化与信息架构上存在三类体验和结构问题：

1. **移动端与窄屏体验摩擦**：
   - `max-md` 窄屏下的横向分类导航 `<nav>` 在通过深链打开靠后分类（如 `initialCategory="Daemon"`）或异步加载描述符将分类挤出屏幕后，不会自动把激活项滚入可视区域，也缺少左右可滚动的视觉提示；分类按钮沿用桌面 `size="sm"`（`28px`），小于舒适的 `44px` 触控目标。
   - 顶部作用域栏（`Workspace` / `User` 标签页 + 多工作区选择器 `w-48`）在 `390px` 手机视口下容易折成两行，多层头部占满上半屏空间。
   - `OutputLanguageCombobox` 使用非 Portal 的 `absolute start-0 top-full z-20` 浮层，在滚动容器底部容易被裁切，且在触屏/iOS Safari 上易受 blur 早于 click 竞态影响（输入失焦先关闭浮层并提交草稿，导致点选候选项失效）。
2. **分类与作用域未同步到 URL**：
   - `/settings` 不包含当前分类与作用域查询参数，页面刷新或分享深链后会重置回默认分类与默认作用域。
3. **分类密度失衡、Daemon 访问入口分散与死代码残留**：
   - `General` 分类塞入 18 项设置（其中 7 项为 `review.*` 代码评审配置），而 `Privacy` 仅剩 1 项（`privacy.usageStatisticsEnabled`）形成孤岛。
   - Daemon 访问与连接功能分散在 `Settings -> Daemon`（`LocalControlSettingsCard`）、`Settings -> Connections`（`RemoteAccessSettingsCard` 与连接目标切换）以及 `DaemonStatusDialog` 三处，手机端需反复返回并在面板间翻找。
   - `SettingsMessage.tsx` 中遗留了无生产消费的 `FlatRow` / `nextSettingIdx`（及其唯一测试 `SettingsMessage.test.ts`），`App.tsx` 中遗留了不可达的 `else if (key === 'tools.approvalMode')` 分支。

## 目标与范围边界

### 目标

- 优化设置页移动端体验：激活分类自动滚入可视区、窄屏横向导航提供边缘滚动提示与 ≥44px 触控目标、精简窄屏顶部作用域栏单行排布、将 `OutputLanguageCombobox` 迁移至 Portal Popover。
- 扩展 `/settings` 路由支持可选 `?category=<id>&scope=<workspace|user>` 深链，用户切换分类或作用域时以 `history.replaceState` 同步 URL（不污染后退栈），完全兼容裸 `/settings`。
- 在展示层重组分类（`review.*` 独立为 `Review`，`privacy.usageStatisticsEnabled` 并入 `General`），不改动后端 schema 与 `WEB_SHELL_SETTING_ITEM_IDS` / `presentation` 外部契约。
- 在 `Settings -> Daemon`、`Settings -> Connections` 与 `DaemonStatusDialog` 之间补充轻量双向互链。
- 清理确认无消费的遗留死代码（`FlatRow`、`nextSettingIdx`、`SettingsMessage.test.ts` 及不可达的 `tools.approvalMode` `onSubDialog` 分支）。

### 非目标

- 不修改后端 `settingsSchema.ts` 分类定义，也不新增 Daemon 协议接口。
- 不涉及设置搜索、重置覆盖或作用域徽章（由独立 PR 承担）。
- 不变更 `WEB_SHELL_SETTING_ITEM_IDS`、`presentation.includeItems` 与 `presentation.excludeItems` 语义。

## 方案设计

### 1. 移动端与窄屏优化

- **激活分类自动滚入可视区**：在 `SettingsMessage` 中按分类 ID 记录导航按钮 ref；当 `activeCategory` 或可见分类有序列表变化（覆盖设置异步加载完成后把靠后分类推离首屏的场景）时，执行 `button.scrollIntoView({ inline: 'center', block: 'nearest' })`，并做 `typeof button.scrollIntoView === 'function'` 守卫以兼容 jsdom。
- **横向滚动视觉提示与触控目标**：为 `<nav>` 增加外层相对定位容器，通过 `scroll` 与 `ResizeObserver` 比较首尾按钮与导航容器的包围盒（同时兼容 LTR 与 RTL，规避不同浏览器 RTL `scrollLeft` 符号差异），在 `max-md` 存在溢出的一侧渲染轻量 `pointer-events-none` 渐隐边缘遮罩。窄屏下分类按钮使用 `max-md:min-h-11 max-md:px-3`（44px 高度），并为 `TabsContent` 显式声明 `max-md:grid-rows-[auto_minmax(0,1fr)]` 防止导航条被挤压。
- **精简窄屏顶部 Chrome 叠层**：在 `max-md` 紧凑排列作用域 `TabsList` 与多工作区选择器（`SelectTrigger` 使用 `max-md:w-full max-md:max-w-[180px] max-md:min-w-0`），使 `390px` 宽度下保持单行展示；右侧无控件或重启提示时不渲染空容器；适度收紧窄屏下的行内边距与间距。
- **`OutputLanguageCombobox` 迁移至 Portal Popover**：
  - 将 `OutputLanguageCombobox` 抽取为独立组件 `packages/web-shell/client/components/messages/OutputLanguageCombobox.tsx`，复用 `packages/web-shell/client/components/ui/popover.tsx` 的 `Popover`、`PopoverAnchor`、`PopoverContent`（同时将 `PopoverAnchor` 补齐 `React.forwardRef` 以与 `PopoverTrigger` / `PopoverContent` 保持 React 18/19 兼容）。
  - 候选列表通过 `useWebShellPortalRoot()` 渲染至 Web Shell Portal 根节点并开启碰撞翻转，避免滚动容器底部裁切。
  - 阻止 Radix 弹层自动抢焦（`onOpenAutoFocus` / `onCloseAutoFocus` 调用 `preventDefault()`），保证键盘连续输入留在输入框内。
  - 保留 `[role="listbox"]` 的 `onMouseDown={(e) => e.preventDefault()}` 以维持桌面焦点与既有测试，同时增加触屏防失焦竞态保护（在列表 `onPointerDown` 记录选中态，在 `onBlur` 检查该标记及 `relatedTarget` 包含关系，并在 `pointerup`/`pointercancel`/卸载时安全清理），确保 iOS Safari 与移动端触控点选不会在 `click` 前被 `blur` 吞掉。完整保留键盘导航、自由输入、精确/唯一前缀匹配、并发提交去重与拒绝提交恢复原值逻辑。

### 2. URL 深链同步（`/settings?category=...&scope=...`）

- **路由解析与构造（`navigationUrl.ts`）**：
  - 导出 `SettingsScope = 'workspace' | 'user'`。
  - 为 `WebShellRoute` 的 `settings` 分支增加可选字段 `category?: string` 与 `scope?: SettingsScope`。
  - `parseNavigationUrl` 解析去空白后的非空 `category` 与合法 `scope`（仅接受 `'workspace' | 'user'`），非法或空值自动忽略以优雅回退。
  - `buildNavigationUrl` 总是先清理 `category` 与 `scope`，仅当 `route.page === 'settings'` 且存在有效值时写入，确保离开 `/settings` 时自动剥离设置查询参数，同时保留宿主查询参数（如 `instanceId`、`sidebar`、`fanout`）。
- **导航控制器（`navigation.tsx`）**：
  - 扩展 `routesEqual` 在 `settings` 路由上比对 `category` 与 `scope`。
  - 扩展 `openPage('settings', options)` 支持传入可选 `{ category, scope }`（已在 `settings` 页时用 `'replace'`，否则 `'push'`）。
  - 新增 `replaceSettingsParams(params)`：仅在当前位于 `settings` 路由时合并更新参数并调用 `history.replaceState`，不增加浏览器历史栈。
- **应用集成（`App.tsx` 与 `SettingsMessage.tsx`）**：
  - 直接打开 `/settings` 且未显式切换分类/作用域时，保持裸 `/settings` URL 不变，完全兼容既有 URL 导航测试。
  - 用户手动切换分类或作用域时触发 `onNavigationChange`，以 `replaceSettingsParams` 同步 URL。
  - 直接访问深链、刷新页面或浏览器前进/后退（`popstate`）时自动恢复 `initialCategory` 与 `initialScope`；遇到未知/不可见分类或非法作用域时回退到首个可见分类与默认作用域。

### 3. 分类重组、Daemon 入口互链与死代码清理

- **展示层分类重组（`SettingsMessage.tsx`）**：
  - 通过 `resolveDisplayCategory(setting)` 将 `review.*` 设置归入独立 `Review` 分类（配 `FileSearchIcon` 及 EN / ZH-CN / ZH-TW / RU / AR 五语标题），将 `privacy.usageStatisticsEnabled` 并入 `General` 分类以消除单条孤岛。
  - 后端 schema 分类、`WEB_SHELL_SETTING_ITEM_IDS` 以及 `presentation` 过滤契约保持不变。
- **Daemon 访问入口双向互链**：
  - 在 `Settings -> Daemon` 中（受 `showLocalControl` 门控，从而完全遵守 `presentation` 的 allowlist/exclusion 规则），当 `Connections` 分类可见或传入 `onOpenDaemonStatus` 时，展示轻量的快捷跳转按钮（**远程访问与连接**、**守护进程状态**）。
  - 为 `DaemonStatusDialog` 与 `DaemonConnectionsSettings` 增加可选回调 `onOpenDaemonSettings?: () => void`；当 `App` 满足 `settingsAvailable && isItemVisible('builtin:local-control', settingsPresentation)` 时传入该回调，在连接卡片底部展示 **在设置中打开本地控制** 快捷按钮，一键直达 `/settings?category=Daemon`。
- **遗留死代码清理**：
  - 从 `SettingsMessage.tsx` 移除无消费的 `FlatRow` 与 `nextSettingIdx`，并删除仅测试它们的 `SettingsMessage.test.ts`。
  - 移除 `App.tsx` 中 `onSubDialog` 不可达的 `else if (key === 'tools.approvalMode')` 分支。

## 约束与风险

- **TS 行数棘轮约束**：`App.tsx`（上限 `31414`）、`SettingsMessage.tsx`（须 `<= 2000`）与 `DaemonStatusDialog.tsx`（须 `<= 2000`）受 `npm run test:scripts:unit` 守卫。将 `OutputLanguageCombobox.tsx` 拆分为独立文件可确保三者均留有充足余量。
- **既有 E2E URL 预期**：`web-shell.model-configuration.spec.ts` 与 `web-shell.remote-workspace-add.spec.ts` 会在点击分类后校验刷新或返回 URL，需同步更新以匹配新的 `?category=...` 保活行为；打开裸 `/settings` 的既有测试保持零改动。
- **iOS Safari 模拟边界**：由于宿主机缺少 `libx264`，本地 WebKit 验证在 `node:22-bookworm` 容器内以 Playwright WebKit（`iPhone 13` 配置）实跑。Linux WebKit 与真机 iOS Safari 在 `maxTouchPoints`（`0`）与 `-webkit-touch-callout`（`false`）上存在已知差异，但该差异不影响本次改动的 Portal 定位、响应式布局及触控 blur/click 竞态守卫，报告中将如实披露真机未实测边界。

## 验证计划与验收标准

- **单元测试**：
  - `navigation.test.tsx`：覆盖 `/settings?category=...&scope=...` 解析与构造、非法/空值回退、宿主参数保留、离开页面剥离、`replaceSettingsParams` 不污染历史栈与 `openPage('settings', { category })`。
  - `SettingsMessage.dom.test.tsx`：覆盖 `Review` 独立与 `Privacy` 并入 `General` 且保留 `presentation` 过滤契约；深链/切换/异步加载后激活分类自动 `scrollIntoView({ inline: 'center', block: 'nearest' })` 及无 `scrollIntoView` 安全降级；Portal Popover `OutputLanguageCombobox` 渲染至 portal root、触控 `pointerdown -> blur -> click` 选值及完整键盘/拒收行为；`initialScope` 恢复与仅用户交互时触发 `onNavigationChange`；Daemon 互链及 `builtin:local-control` 排除门控。
  - `DaemonStatusDialog.test.tsx`：覆盖 `DaemonStatusDialog` 与 `DaemonConnectionsSettings` 在传入与省略 `onOpenDaemonSettings` 时的渲染和点击行为。
  - `AppVoiceAndSettings.test.tsx`：覆盖 `/settings?category=Daemon&scope=user` 深链恢复、`replaceState` 同步及 `DaemonStatusDialog` 与 `Settings -> Daemon` 双向跳转。
  - `i18n.test.ts`：覆盖 EN / ZH-CN / ZH-TW / RU / AR 五语新增文案完整性及 `zh-TW` 无简体字守卫。
- **双引擎浏览器视觉与交互验证**：
  - 使用本机 Playwright Chromium 与 `node:22-bookworm` 容器内 Playwright WebKit（`iPhone 13`）抓取移动端（`390x844`）与桌面端（`1280x900`）改前/改后截图，确认无裁切、无横向溢出、激活分类自动滚入可视区、窄屏头部紧凑单行、触控点选输出语言候选正常提交。
- **仓库门禁**：
  - `npm run build`、`npm run typecheck`、`npm run lint`、相关 vitest 套件以及 `npm run test:scripts:unit` 全部通过。
