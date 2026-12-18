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
- **横向滚动视觉提示与触控目标**：为 `<nav>` 增加外层相对定位容器，通过 `scroll` 与 `ResizeObserver`（同时观察 `<nav>` 和各个分类按钮，确保切换界面语言引起标签变宽时同样触发重测），将首尾按钮包围盒与导航内容盒（扣除水平内边距，同时兼容 LTR 与 RTL 并规避不同浏览器 RTL `scrollLeft` 符号差异）进行比较，在 `max-md` 存在溢出的一侧渲染轻量 `pointer-events-none` 渐隐边缘遮罩。窄屏下分类按钮使用 `max-md:min-h-11 max-md:px-3`（44px 高度），并为 `TabsContent` 显式声明 `max-md:grid-rows-[auto_minmax(0,1fr)]` 防止导航条被挤压。
- **精简窄屏顶部 Chrome 叠层**：在 `max-md` 紧凑排列作用域 `TabsList` 与多工作区选择器（`SelectTrigger` 使用 `max-md:w-full max-md:max-w-[180px] max-md:min-w-0`），使 `390px` 宽度下保持单行展示；右侧无控件或重启提示时不渲染空容器；适度收紧窄屏下的行内边距与间距。
- **`OutputLanguageCombobox` 迁移至 Portal Popover**：
  - 将 `OutputLanguageCombobox` 抽取为独立组件 `packages/web-shell/client/components/messages/OutputLanguageCombobox.tsx`，复用 `packages/web-shell/client/components/ui/popover.tsx` 中已具备 `React.forwardRef`（兼容 React 18/19）的 `Popover`、`PopoverAnchor`、`PopoverContent`。
  - 候选列表通过 `useWebShellPortalRoot()` 渲染至 Web Shell Portal 根节点并开启碰撞翻转，避免滚动容器底部裁切。
  - 阻止 Radix 弹层自动抢焦（`onOpenAutoFocus` / `onCloseAutoFocus` 调用 `preventDefault()`），保证键盘连续输入留在输入框内。
  - 保留 `[role="listbox"]` 的 `onMouseDown={(e) => e.preventDefault()}` 以维持桌面焦点与既有测试，同时增加触屏防失焦竞态保护（在列表 `onPointerDown` 记录选中态，在 `onBlur` 检查该标记及 `relatedTarget` 包含关系，并在 `pointerup`/`pointercancel` 后延迟一个宏任务复位、组件卸载时安全清理），确保 iOS Safari 与移动端触控点选不会在 `click` 前被 `blur` 吞掉。完整保留键盘导航、自由输入、精确/唯一前缀匹配、并发提交去重与拒绝提交恢复原值逻辑。

### 2. URL 深链同步（`/settings?category=...&scope=...`）

- **路由解析与构造（`navigationUrl.ts`）**：
  - 导出 `SettingsScope = 'workspace' | 'user'` 与 `parseSettingsScope`。
  - 为 `WebShellRoute` 的 `settings` 分支增加可选字段 `category?: string` 与 `scope?: SettingsScope`。
  - `readNavigationUrl` 解析去空白后的非空 `category` 与合法 `scope`（仅接受 `'workspace' | 'user'`），非法或空值自动忽略以优雅回退。
  - `buildNavigationUrl` 总是先清理 `category` 与 `scope`，仅当 `route.page === 'settings'` 且存在有效值时写入，确保离开 `/settings` 时自动剥离设置查询参数，同时保留宿主查询参数（如 `instanceId`、`sidebar`、`fanout`）。
- **导航控制器（`navigation.tsx`）**：
  - 扩展 `openPage('settings', options)` 支持传入可选 `{ category, scope }` 并内联比对 `category`/`scope` 相等性（已在 `settings` 页时用 `'replace'`，否则 `'push'`；已在 `settings` 页且未传 `options` 时保持现有参数不变）。
  - 新增 `replaceSettingsParams(params)`：仅在当前位于 `settings` 路由时生效（非 `settings` 页面为空操作），合并更新参数并调用 `history.replaceState`，不增加浏览器历史栈。
- **应用集成（`hooks/use-settings-panel-navigation.ts`、`App.tsx` 与 `SettingsMessage.tsx`）**：
  - 将设置导航状态、路由同步（`syncFromSettingsRoute`）、仅在离开设置面板时触发的过渡复位（避免 StrictMode 挂载重放清空冷加载深链分类）以及子弹窗分发（`dispatchSettingsSubDialog`）抽取至 `packages/web-shell/client/hooks/use-settings-panel-navigation.ts`。
  - 直接打开 `/settings` 且未显式切换分类/作用域时，保持裸 `/settings` URL 不变，完全兼容既有 URL 导航测试。
  - 用户手动切换分类或作用域时触发 `onNavigationChange`，以 `replaceSettingsParams` 同步 URL；若切换到不再包含当前分类的作用域（例如从仅工作区可见的 `Workspace` 切到 `User`），在同一次更新中一并发出回退后的分类，避免 URL 残留隐藏分类。
  - 直接访问深链、刷新页面或浏览器前进/后退（`popstate`）时自动恢复 `initialCategory` 与 `initialScope`；遇到未知/不可见分类或非法作用域时回退到首个可见分类与默认作用域；独立会话（`workspaceSettingsWritable={false}`）将深链 `scope=workspace` 钳制为 `User` 并同步修复 URL。
  - 当深链分类根本无法展示时（例如未启用归档管理却访问 `?category=Archived`），回退分支会一并发出解析后的分类，使 URL 不再声称一个面板并未显示的分类。该修复等到首次水合完成后才发出，且不消费待生效的深链，因此随后续描述符批次才出现的分类（如 `Model`）仍会正常生效。
  - 守护进程状态互链跨面板携带最近一次设置作用域，因此 `Settings -> 守护进程状态 -> 在设置中打开本地控制` 会回到用户此前选择的标签页，而不是默认标签页。

### 3. 分类重组、Daemon 入口互链与死代码清理

- **展示层分类重组（`SettingsMessage.tsx`）**：
  - 通过 `resolveDisplayCategory(setting)` 将 `review.*` 设置归入独立 `Review` 分类（配 `FileSearchIcon` 及 EN / ZH-CN / ZH-TW / RU / AR 五语标题），将 `privacy.usageStatisticsEnabled` 并入 `General` 分类以消除单条孤岛。
  - 后端 schema 分类、`WEB_SHELL_SETTING_ITEM_IDS` 以及 `presentation` 过滤契约保持不变。
- **Daemon 访问入口双向互链**：
  - 在 `Settings -> Daemon` 的 `local-control` 条目渲染块中（通过 `isItemVisible('builtin:local-control', presentation)` 过滤，从而完全遵守 `presentation` 的 allowlist/exclusion 规则），当 `Connections` 分类可见或由 `App` 传入 `onOpenDaemonStatus`（对称受 `!managedMode && hostSidebar?.footer !== false && (hostSidebar?.footer?.items?.includes('daemonStatus') ?? true)` 门控）时展示轻量的快捷跳转按钮（**远程访问与连接**、**守护进程状态**）；点击跳转到 `Connections` 时将键盘焦点移至目标导航按钮，防止按下按钮卸载后焦点掉回 `document.body`。
  - 为 `DaemonStatusDialog` 与 `DaemonConnectionsSettings` 增加可选回调 `onOpenDaemonSettings?: () => void`；当 `App` 满足与设置路由守卫一致的条件（`settingsAvailable && hostSidebar?.footer !== false && (hostSidebar?.footer?.items?.includes('settings') ?? true)`）且 `isItemVisible('builtin:local-control', settingsPresentation)` 为真时传入该回调，在连接卡片底部展示 **在设置中打开本地控制** 快捷按钮，一键直达 `/settings?category=Daemon`。
- **遗留死代码清理**：
  - 从 `SettingsMessage.tsx` 移除无消费的 `FlatRow` 与 `nextSettingIdx`，并删除仅测试它们的 `SettingsMessage.test.ts`。
  - 移除设置子弹窗分发中不可达的 `else if (key === 'tools.approvalMode')` 分支。

## 约束与风险

- **TS 行数棘轮约束**：`scripts/ts-file-size-ratchet.json` 设置 `largeFileThreshold: 5000`，并将 `packages/web-shell/client/App.tsx` 固定在 `31354` 行（`globalMaxLines: 31354`）；`SettingsMessage.tsx` 与 `DaemonStatusDialog.tsx` 未在清单中固定，均远低于 5000 行阈值。抽取 `OutputLanguageCombobox.tsx`、`SettingsWorkspaceSelector.tsx` 与 `hooks/use-settings-panel-navigation.ts` 后，`App.tsx` 保持在 `31354` 上限以内（当前 `31319` 行，余量 35 行），`DaemonStatusDialog.tsx` 为 `1771` 行。
- **diff 范围测试文件体积门禁**：`.github/scripts/check-test-file-size.mjs` 会阻断「超过 2,500 行且本 diff 净增超过 +30 行」的测试文件。因此新增设置用例放入主题套件（`SettingsMessage.mobile-nav.dom.test.tsx`、`OutputLanguageCombobox.dom.test.tsx`、`AppSettingsNavigation.test.tsx`）并共用 `test/settingsMessageHarness.tsx`，Daemon 互链用例改为复用套件自带 mount helper 的表驱动形式；该门禁对本 diff 评分为 0 红 / 0 黄。
- **既有 E2E URL 预期**：`web-shell.model-configuration.spec.ts` 与 `web-shell.remote-workspace-add.spec.ts` 会在点击分类后校验刷新或返回 URL，需同步更新以匹配新的 `?category=...` 保活行为；打开裸 `/settings` 的既有测试保持零改动。
- **iOS Safari 模拟边界**：由于宿主机缺少 `libx264`，本地 WebKit 验证在 `node:22-bookworm` 容器内以 Playwright WebKit（`iPhone 13` 配置）实跑。Linux WebKit 与真机 iOS Safari 在 `maxTouchPoints`（`0`）与 `-webkit-touch-callout`（`false`）上存在已知差异，但该差异不影响本次改动的 Portal 定位、响应式布局及触控 blur/click 竞态守卫，报告中将如实披露真机未实测边界。

## 验证计划与验收标准

- **单元测试**：
  - `navigation.test.tsx`：覆盖 `/settings?category=...&scope=...` 解析与构造、非法/空值回退、宿主参数保留、离开页面剥离、`replaceSettingsParams` 不污染历史栈、`openPage('settings', { category })` 与 `popstate` 恢复。
  - `SettingsMessage.mobile-nav.dom.test.tsx`（新增主题套件，与 `SettingsMessage.dom.test.tsx` 共用 `test/settingsMessageHarness.tsx`）：覆盖 `Review` 独立与 `Privacy` 并入 `General` 且保留 `presentation` 过滤契约；深链/切换/异步加载后激活分类自动 `scrollIntoView({ inline: 'center', block: 'nearest' })` 且校验调用目标元素（以及无 `scrollIntoView` 安全降级）；手动点击消费待生效深链分类；内容盒溢出提示、`ResizeObserver` 胶囊变宽重测、true→false 清空分支与 effect 清理（observer disconnect 及滚动监听移除）；`initialScope` 挂载、prop 变更重应用、独立会话钳制，以及以 `toStrictEqual` 钉住切换作用域清空分类（省略键无法冒充显式清空）；无法展示的深链的 URL 修复（含同步、异步水合后以及宿主排除全部分类的空态）及其水合门控；Daemon 互链焦点转移、`fetch` 桩隔离以及保留其他 Daemon 设置时的 `builtin:local-control` 排除门控。
  - `OutputLanguageCombobox.dom.test.tsx`（新增主题套件）：覆盖 Portal Popover `OutputLanguageCombobox` 渲染至 portal root、触控 `pointerdown -> pointerup -> gap focusout -> click` 与宏任务后失焦语义、拒绝回滚与键盘行为。
  - `DaemonStatusDialog.test.tsx`：以表驱动复用套件自带 mount helper，覆盖 `DaemonStatusDialog` / `DaemonConnectionsSettings` / 省略回调三态下 `onOpenDaemonSettings` 的渲染与点击。
  - `AppSettingsNavigation.test.tsx`（新增主题套件）：覆盖 `/settings?category=Daemon&scope=user` 深链恢复、`React.StrictMode` 下异步分类冷加载保活、`popstate` 路由同步、`replaceState` 同步、`DaemonStatusDialog` 与 `Settings -> Daemon` 双向跳转（含从用户显式选择的 User 作用域往返回保），以及排除 `builtin:local-control` 或宿主 footer 隐藏 `'settings'` / `'daemonStatus'` 时隐藏互链按钮。
  - `i18n.test.ts`：覆盖 EN / ZH-CN / ZH-TW / RU / AR 五语新增文案完整性、`zh-TW` 无简体字守卫，以及钉住四个新增设置导航键在每个已发布目录中都存在的 parity 用例。
- **端到端与双引擎浏览器视觉验证**：
  - `packages/web-shell/client/e2e/web-shell.settings-mobile.mobile.spec.ts`（`@smoke`）：在 `mobile-chromium` 与 `mobile-webkit` 上实跑，验证深链恢复、横向导航真实溢出（`navScrollWidth > navClientWidth`）+ 激活按钮居中滚入 + 44px 触控目标、单行作用域/工作区头部、分类重组、Portal 组合框点选、`replaceState` 刷新保活及 Daemon 跨面板往返。
  - 同步更新后的 `web-shell.model-configuration.spec.ts`（在 Vite dev/StrictMode 下刷新保留 `?category=Model`）与 `web-shell.remote-workspace-add.spec.ts`（返回 `/settings?category=Connections`），以及既有 `web-shell.url-navigation.spec.ts`。
  - 使用 Chromium 与 `node:22-bookworm` 容器内 WebKit（`iPhone 13`）抓取移动端（`390x844`）与桌面端（`1280x900`）改前/改后对比截图。
- **仓库门禁**：
  - `npm run build`、`npm run typecheck`、`npm run lint`、相关 vitest 套件、`scripts/tests/ts-file-size-ratchet.test.js` 以及 `npm run test:scripts:unit` 全部通过。

## 跟进：组合框 IME 安全性与分类 memo 稳定性

在首个切片合入后单独落地，闭合其随合并带入 `main` 的 4 条 non-blocking 评审意见。上文的计数与棘轮数值描述的是最初那次改动，作为其历史记录保留。

- **IME 组合态安全性**：输出语言字段接受自由填写的语言名，因此中文组合输入是主路径。两条 Escape 路径现在都忽略组合态输入——输入框的 `onKeyDown`，以及弹层的 `onEscapeKeyDown`（后者从 Radix 的 document 级监听收到原生事件，会绕过输入框守卫）。组合态 Enter 不再把半成品草稿持久化，组合态 Escape 也不再丢弃草稿或关闭候选列表。
- **Escape 重置高亮**：Escape 不会让输入框失焦，因此该路径上 `onFocus` 不会执行。两条 Escape 分支都重置激活索引，使下一次 ArrowDown 从首行开始，而不是沿用过期索引。
- **单一共享候选列表**：列表框与 Enter/失焦解析器消费同一个共享的候选 memo，因此两者不会在「有哪些候选与标签」上漂移。大小写折叠逐消费方施加、匹配谓词各自独立——列表框用 `includes()` 过滤、解析器用 `===` 与 `startsWith()` 解析——故共享 memo 对折叠与匹配都不构成保证；用例真正钉住的是标签匹配与大小写折叠承重。
- **分类 memo 稳定性**：分组改为依赖各区块的**存在性**布尔量，而非区块节点本身。App 每次渲染都传入全新 JSX 与全新的 model-management 对象，依赖节点会导致设置页打开期间每次 live-state 轮询都重建分组，并重跑选择与 URL 修复 effect。

### 跟进验证

- 变异见证：删除任一 IME 守卫（含弹层分支的 legacy `keyCode === 229` 半分支，由独立的 document 级 Escape 用例钉住）、删除弹层分支的索引重置、去掉解析器比较**两侧**的归一化、去掉唯一前缀分支两个比较的归一化、在精确与唯一前缀两个分支都删掉标签匹配、把唯一前缀解析换成直接提交原始片段、以及恢复基于节点的 deps，都会让对应用例变红。
- 解析器用例输入四种形态：三条各自承重，第四条是输入形态覆盖兼跨分支范围探针的唯一见证。与选项标签逐字节相同的标签草稿只钉住标签匹配、钉不住归一化——把比较两侧（项操作数与 query、跨两个分支）的小写化都去掉后它仍经原始标签相等命中，而把两个分支的标签匹配都删掉则会让它变红：后者正是这条草稿钉住的变异。**标签前缀**（`日本` 解析为 `Japanese`）既匹配不到任何 value、也匹配不到完整标签，是唯一能钉住唯一前缀分支标签比较的草稿。**大小写不同的前缀**（`engl` 解析为 `English`）就这条草稿自身而言只是唯一前缀分支归一化的「成对」见证：把两个比较的小写化都去掉会让这条草稿变红，而只去掉任一侧这条草稿仍命中——English 选项的 value 与 label 同文；其目标值不同于该用例此前任何一次提交，故并发去重无法替这条断言作答。在单操作数族（query 保持小写）内套件并非只成对钉住：IME 用例的 `Chi` 草稿独立钉住 value 操作数，单去该操作数的折叠会让该用例变红，两个操作数同去则红两条用例；对称族（raw value 对 raw draft、只作用于唯一前缀分支）则只成对钉住：单去任一比较的折叠存活、两个比较同去才经 `engl` 红一条。**大小写不同的完整 value**（`chinese` 解析为规范值 `Chinese`）是唯一经归一化走精确分支的草稿，且走的是 value 比较——该选项的标签是 `中文 (Chinese)`，任何大小写形态的草稿都不等于它——但没有任何单守卫变异依赖它：删掉这条草稿后，每一个单守卫的解析器与列表框击杀都保持不变，因为唯一前缀回退会解析同一段文本。它是下文边界段跨两个分支对称 value 比较探针的唯一见证，删掉它就会让该探针失去击杀；保留它既为输入形态覆盖——用户会输入小写的完整 value——也为该范围探针作证。提交断言点名规范值而非调用次数：把唯一前缀解析换成提交原始片段时，只数调用次数仍会全绿。
- 两处边界如实说明而非隐含。其一，共用一份列表属构造上的行为等价：保持归一化一致的重复是不可观测的，因此没有测试能区分该重构与旧的重复构造——用例真正钉住的是标签匹配与归一化承重，而该改动消除的是将来漂移的隐患。只删「精确标签匹配」、或删精确分支任一侧乃至两侧的归一化，都会经唯一前缀回退而存活。唯一前缀分支里、单操作数族（query 保持小写）内，单去 value 操作数的折叠由 IME 用例的 `Chi` 草稿钉住（1 红 5 绿）；单去 label 操作数的折叠在本夹具存活，因为这里没有任何前缀草稿需要标签大小写折叠（线上原生名标签可能需要：独立见证文件 `OutputLanguageCombobox.native-label.dom.test.tsx` 以 `deu` 草稿对 `Deutsch (German)` 选项钉住该折叠，两个消费方仍逐 query 折叠）；两个操作数同去红两条用例——IME 的 `Chi` 与 `engl`（2 红 4 绿）。只删该分支的标签比较则由「日本」这条草稿单独钉住。在本夹具内精确分支的归一化从不承重：每个精确命中某 value 的草稿都只前缀命中该选项，故唯一前缀回退总能覆盖。一般情形并不保证——若某草稿精确命中一个 value 却前缀命中多个，回退会提交原始片段，彼时精确折叠承重。上述单操作数数字保持 query 小写。本段所有红绿计数均为六用例文件级；点名的草稿即失败断言所在。更弱的对称族——只作用于唯一前缀分支、精确分支保持归一化——把比较的两个操作数都去大小写折叠（raw value 对 raw draft），分为两个点名变异：只去 value 比较的折叠 6/6 存活——`Chi` 本就大小写敏感地命中 `Chinese`；同时去 value 与 label 两个比较的折叠才由 `engl` 红一条（1 红 5 绿）。若改为跨两个分支施加，同样的 value 比较去折叠会经 `chinese` 草稿让解析器用例变红（1 红 5 绿），故分支范围是声称的一部分。其二，输入框分支的索引重置属防御性冗余（该手势下弹层分支同样执行），其变异存活，已如实披露而不声称承重。
- 真实环境：对隔离的真实 `qwen serve` 守护进程，Chromium 与容器 WebKit（`iPhone 13`）均确认正常输入/点选提交仍可用，且 Escape+ArrowDown 高亮首行。Chromium 额外通过 **CDP `Input.imeSetComposition` 驱动真实 IME 组合态**：组合中的草稿在 Enter 后保持原样，候选列表仍打开。
