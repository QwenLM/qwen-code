# Web Shell 统一 Cmd+K 快捷命令面板

> 语言：[English](web-shell-unified-cmdk-palette.md) | **中文**

## 概述

Web Shell 此前已具备流式会话全文搜索（`SessionSearchDialog` / `SearchDialogShell`）、设置页内搜索索引（`settings-search.ts`）以及工作区级斜杠命令（`supportedCommands` / `.qwen/commands` / skills）。但这些能力分散在不同页面与点击入口中，且 `Cmd/Ctrl+K` 尚未绑定。

本设计在现有搜索弹窗基础上演进为统一的 `Cmd/Ctrl+K` 快捷命令面板，融合以下能力：

1. **本地 Frecency 与置顶存储**：基于浏览器 `localStorage` 记录时间衰减频次与置顶项（`command-palette-frecency.ts`）。
2. **本地同步即时匹配**：直接复用已有设置搜索索引（`settings-search.ts`），并融合高频工作区动作、工作区切换与自定义斜杠命令（`command-palette-items.ts`）。
3. **无损保留既有流式会话检索**：下方完整保留 `use-session-search.ts` 的流式结果、进度条、停止与重试能力。
4. **设置项直达聚焦**：选中设置项后关闭面板，直接打开目标设置分类/作用域，并自动滚动与聚焦到具体设置行。

## 目标与非目标

### 目标

- 支持通过 `Cmd+K`（macOS）/ `Ctrl+K`（Windows/Linux）全局唤起并切换关闭统一面板，不在顶栏新增常驻占宽按钮。
- 空查询态优先展示已置顶项、按时间衰减频次排序的常用项、推荐快捷动作与最近会话，支持 `↑`/`↓` + `Enter` 一步直达。
- 有查询态同步本地即时匹配设置项、工作区动作、工作区切换以及已注册的斜杠命令（`custom` / `skill` / `system`），同时下方完整保留流式会话搜索结果、工作区范围切换、进度/停止与部分失败重试。
- 支持在面板内快速切换分组过滤（全部 / 会话 / 设置 / 命令），以及对常用命令、动作与设置项一键置顶/取消置顶。
- 兼顾移动端触控热区与交互体验，严格遵循 `useWebShellPortalRoot()` 作用域隔离、`React.forwardRef`（兼容 React 18/19）及 `sidebar-core` 零后端依赖边界。

### 非目标

- 不新建后端全文检索索引或新增 daemon 搜索接口。
- 不另造第三套 Prompt/片段存储（直接复用现有 `.qwen/commands` 与 `supportedCommands`）。
- 不在顶栏增加新的常驻入口或占宽按钮。

## 架构与模块边界

| 模块                                                                                                                 | 职责                                                                                                                                                                                             |
| -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `packages/web-shell/client/components/sidebar/command-palette-frecency.ts`                                           | 零外部依赖的 `localStorage` frecency 与置顶存储；实现 7 天半衰期时间衰减、容量上限剪枝、原型污染键过滤、存储异常静默降级，以及支持跨标签页 `storage` 同步的 `useCommandPaletteStore` hook。      |
| `packages/web-shell/client/components/sidebar/command-palette-i18n.ts`                                               | 独立轻量的面板多语言文案模块（`en`、`zh-CN`、`zh-TW`，其余回退英文），中英文键严格对称，避免修改全局翻译大文件引发并行切片冲突。                                                                 |
| `packages/web-shell/client/components/sidebar/command-palette-items.ts`                                              | 纯数据索引、过滤与排序逻辑：设置项直接复用 `buildSettingsPageCategories`、`matchesSettingQuery`、`matchesLocalSettingQuery`、`matchesSectionCardQuery`，并聚合工作区动作、工作区切换与斜杠命令。 |
| `packages/web-shell/client/components/sidebar/CommandPaletteParts.tsx`                                               | 共享 UI 部件（`CommandPaletteFilterBar`、基于 `React.forwardRef` 的 `CommandPaletteRow`、`PaletteSectionHeading`、`PaletteHighlight` 及图标映射）。                                              |
| `packages/web-shell/client/components/sidebar/use-command-palette-shortcut.ts`                                       | 捕获阶段监听全局 `Cmd/Ctrl+K` 开关的 hook，遵守 IME 输入法组合态、已打开弹窗、内置 Web Terminal（`[data-web-terminal]`）与非聊天输入框的编辑态守卫。                                             |
| `packages/web-shell/client/components/sidebar/command-palette-app-wiring.ts`                                         | 极简连线 hook（`useAppCommandPalette`、`useSidebarPalette`、`runPaletteSlashCommand`），确保 `App.tsx` 与 `WebShellSidebar.tsx` 增量严格控制在文件大小 ratchet 限额内。                          |
| `packages/web-shell/client/sidebar-core/SearchDialogShell.tsx`                                                       | 后端无关的搜索弹窗壳，仅扩展可选 `ariaLabel`、`placeholder`、`filterBar`、`footerExtraHints` 插槽（零 daemon/managed 导入）。                                                                    |
| `packages/web-shell/client/components/sidebar/SessionSearchDialog.tsx`                                               | 统一列表宿主：传入 `commandPalette` 时融合本地分组与流式会话检索；未传入时 100% 保持原有纯会话搜索行为。                                                                                         |
| `packages/web-shell/client/hooks/use-settings-panel-navigation.ts`、`SettingsMessage.tsx`、`SettingsPageRowItem.tsx` | 设置深链聚焦请求（`{ targetId, nonce }`）、稳定的 `data-settings-focus-id` 行标识、`Model` 高级折叠区自动展开及短时高亮反馈。                                                                    |

## 关键设计决策

### 1. 本地 Frecency 与置顶存储（`command-palette-frecency.ts`）

- **存储键**：`qwen-web-shell:command-palette-frecency:v1`，存储结构为 `{ version: 1, frecency: Record<string, { count, lastUsed }>, pinnedIds: string[] }`。
- **时间衰减公式**：`score = count * Math.pow(0.5, Math.max(0, now - lastUsed) / HALF_LIFE_MS)`，半衰期 `HALF_LIFE_MS = 7 天`；针对时钟回拨将 `age` 下限钳制为 `0`。
- **容量与安全边界**：
  - `MAX_FRECENCY_ENTRIES = 120`：超出上限时优先保留已置顶项与高分项，淘汰最低分项。
  - `MAX_PINNED_ITEMS = 24`：最新置顶排在最前并自动去重。
  - 读写阶段过滤 `__proto__`、`constructor`、`prototype` 等原型污染键。
  - 所有 `localStorage` 读写删均包裹在 `try/catch` 内，隐私模式、配额满或损坏 JSON 均静默降级为空快照，永不抛错。
- **命名空间 ID**：`action:<id>`、`command:<lowercase-name>`、`setting:<key>`、`setting:local:<localKey>`、`setting:card:<cardKey>`、`session:<workspaceCwd>:<sessionId>`，确保不同类型条目的 ID 互不冲突。

### 2. 直接复用既有设置搜索索引

- 设置候选集通过 `buildSettingsPageCategories({ forScope: 'user', ... })` 构建，隐藏项、仅 Live 项及宿主 `presentation` 裁剪规则与 `SettingsMessage` 自动保持一致。
- 查询过滤直接调用 `settings-search.ts` 的 `matchesSettingQuery`、`matchesLocalSettingQuery` 与 `matchesSectionCardQuery`，保证中英文关键词、枚举值选项、设置键名及浏览器本地设置（如关怀模式、朗读语速）的搜索行为与设置页完全一致。
- 选中 `user-only` 设置项（或当前会话不可写工作区设置时）自动附带 `scope: 'user'`，确保跳转后目标行立即可见。
- `SettingsMessage` 收到新的 `focusRequest.nonce` 后会清空旧搜索/已修改筛选、切入目标分类、在目标位于 `Model` 折叠高级区时自动展开、滚动定位并聚焦首个交互控件，同时附带 1.8 秒 `data-settings-focused="true"` 高亮边框。

### 3. 统一排序、分组过滤与命令执行语义

- **空查询态（`全部` 分组）**：`已置顶` -> `常用`（最多 5 条 frecency > 0.01 的条目）-> `快捷动作`（首次使用尚无频次数据时自动补齐至最多 6 条本地快捷入口）-> `最近会话`。
- **有查询态（`全部` 分组）**：本地同步结果（`命令与动作`、`设置项` 各最多预览 6 条，超出时提供「查看全部 N 项」按钮一键切到对应分组 tab）紧接下方的流式 `会话` 结果。
- **分组过滤条**：采用标准无障碍 `role="tablist"` / `role="tab"`（全部 / 会话 / 设置 / 命令），输入查询词后显示各分组实时命中数；鼠标点击时通过 `onMouseDown` `preventDefault` 保留输入框焦点便于连续输入；切换到纯 `设置` 或 `命令` 分组时隐藏会话搜索进度条与工作区范围切换器。
- **斜杠命令执行策略**：
  - 对声明 `autoSubmit === true` 且无 `argumentHint` / `subcommands` 的命令直接一键提交执行（`editor.submit({ text: '/<name>' })`）。
  - 对需要参数或确认的命令自动填入 `/<name> ` 并聚焦输入框。
  - 在任意高亮斜杠命令上按 `Cmd/Ctrl+Enter` 可强制立即执行。

### 4. 全局 `Cmd/Ctrl+K` 快捷键与防误触守卫

- 在捕获阶段监听，确保焦点位于主聊天输入框（`[data-web-shell-composer-editor]`）时也可直接唤起。
- 面板已打开时再次按 `Cmd/Ctrl+K` 直接关闭并恢复打开前的焦点元素。
- 面板未打开时，在 IME 组合输入中（`isComposing` / `keyCode === 229`）、存在其他模态框（`hasOpenModalSurface(portalRoot)`）、外壳级弹窗/全屏态（`shortcutDisabled`）、内置终端（`[data-web-terminal], .xterm`）以及非主聊天输入框的其他编辑控件内均放行不拦截。

### 5. 移动端触控与无障碍设计

- 分组过滤芯片单行横向可滚动，移动端采用 `max-md:min-h-9` 触控热区。
- 列表行在移动端采用 `max-md:min-h-12`；Pin 按钮置于 `<div role="option">` 内（避免嵌套 `<button>` 语义冲突），在粗指针/无 hover 设备上常显并具备 `max-md:size-9` 热区，点击阻止事件冒泡且不关闭面板。
- 仅桌面端有意义的键盘提示（回车图标、参数提示、底部快捷键条）在移动端/触控设备上隐藏，不侵占横向与纵向空间。
- `SearchDialogShell` 保留 `data-web-shell-dialog` 与 `data-keyboard-scope` 标记，继续通过 `useWebShellPortalRoot()` 渲染。

## 约束与兼容性

- 当 `SessionSearchDialog` 未传入 `commandPalette`（或传入 `customContent`）时，行为、ARIA 结构与文案与改造前完全一致。
- `sidebar-core/SearchDialogShell.tsx` 保持零 daemon 与零 managed 导入，通过 `sidebar-core/boundary.test.ts` 门禁。
- 不引入任何 raw-px CSS `font-size` 声明，通过 `raw-px-font-size-ratchet.test.ts` 门禁。
- `App.tsx` 与 `WebShellSidebar.tsx` 的净增行数严格控制在 `scripts/ts-file-size-ratchet.mjs` 的 30 行上限之内。

## 验收标准

1. 在对话页与主聊天输入框焦点下按 `Cmd/Ctrl+K` 可打开并再次按切换关闭统一面板；在普通输入框、内置终端与已有弹窗下不误触发。
2. 空查询态按「已置顶 -> 常用 -> 快捷动作 -> 最近会话」展示，键盘 `↑`/`↓` + `Enter` 可跨分组直达执行并写入本地 frecency。
3. 有查询态同步即时匹配设置项（中英文均与 `settings-search.ts` 同源一致）、工作区动作/切换与斜杠命令，同时下方完整保留流式会话搜索结果、进度条、停止、范围切换与重试。
4. 选中设置项后关闭面板，直达对应设置分类与作用域，并滚动聚焦高亮目标设置行。
5. 分组过滤标签（全部 / 会话 / 设置 / 命令）与一键置顶/取消置顶在桌面端与移动端均正常可用，且不破坏既有会话搜索单测。
6. 新增 `command-palette-frecency.test.ts` 与 `command-palette.test.tsx`，以及既有侧栏、设置、依赖边界与大小 ratchet 测试全部通过。
