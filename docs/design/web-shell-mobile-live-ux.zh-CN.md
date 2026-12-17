# Web Shell 移动端 Live 体验改进设计

[English](./web-shell-mobile-live-ux.md)

## 背景

当 daemon 开启 Live Voice（`realtime_voice_web` / `realtime_voice`）后，移动端 Web Shell 相比桌面端及输入框收起态存在四处可达性与空间体验问题：

1. **`+` 菜单入口被埋在折线外且缺少滚动提示（S1）**：展开态输入框隐藏了工具栏 Live 按钮，将其放在 `+` 菜单（`AddMenu`）第 13 项（9 个附件/引用项与命令、输入历史、Shell 模式之后）。在 375×667、390×844、430×932 三档手机视口下均位于可视区下方（溢出 `75px`–`287px`）；iOS 默认不常显滚动条且菜单底部无溢出提示，导致用户直观以为没有该入口。
2. **收起态与展开态入口割裂（S2）**：收起输入框后 `CollapsedComposerBar` 直接露出 Live 按钮，而展开态 `ChatEditor` 一刀切隐藏了未通话时的内联按钮（`hideInactiveLiveTrigger = isMobile && Boolean(showAddMenuAction)`），即使在欢迎页/新会话（底部栏空出 `173px`–`228px`）和 390px/430px 已有会话空闲态（空间足以容纳 `44×44px` 按钮）也被屏蔽。
3. **`+` 菜单附件区纵向过长（S3）**：照片、拍照、添加文件附件、上传到工作区 4 项竖排占高约 `224px`，将下方工具项整体压出首屏。
4. **手机侧栏主导航里 `Live` 位置靠后（S4）**：手机窄屏（`<= 480px`）走 `SidebarNavigationSheet`，即便 Live 已启用，`Live` 仍排在第三组（`tools`）且位于 `Live monitor` 与 `Channels` 之后。

## 设计方案

### S1：`+` 菜单置顶「打开实时语音」+ 底部溢出渐隐提示（`AddMenu`）

- 当 `!disabled && !simpleMode && mobileActions.onLiveVoice` 为真时，将「打开实时语音」（`data-testid="composer-add-menu-live-voice"`）置顶到移动端 `+` 菜单根页第 1 项，继续在点击手势内同步执行 `onPrepareLiveVoice()` 以解锁 iOS Safari `AudioContext`。
- 用相对定位容器（`mobileScrollFrame`）包裹可滚动区域，仅在 `scrollHeight - scrollTop - clientHeight > 2` 时在底部叠加 `pointer-events: none` 渐隐遮罩（`mobileScrollFade`，渐变至 `var(--popover)` 与 `DrawerContent` 背景一致），滑到底部自动消失。
- 即便工具栏已显示内联 Live 按钮，仍保留 `+` 菜单顶部入口，保持肌肉记忆与既有移动端测试契约一致。

### S2：按宽度自适应的移动端内联 Live 按钮（`ChatEditor` + `LiveVoiceButton`）

- 在 `LiveVoiceButton` 内联触发按钮上标注稳定属性 `data-web-shell-live-inline-trigger=""`，避免依赖 CSS Module 类名子串测量。
- 调整移动端带 `+` 菜单时的 `hideInactiveLiveTrigger` 逻辑：
  - 语音听写录音中（`mobileVoiceActive`）始终隐藏，不挤占录音控制条。
  - 欢迎页/独立控制行（`showMobileControlsRow`）始终显示，底栏仅含 `+`、语音与发送（375px 仍富余 `>= 129px`）。
  - 已有会话紧凑单行工具栏（`!showMobileControlsRow`）复用既有工具栏 `ResizeObserver` `useLayoutEffect` 计算 `mobileLiveTriggerFits`（依赖纳入 `core.hasContent`、`voiceActive`、`mobileVoiceActive`、`voiceBridge.liveVoiceSupported` 与 `voiceBridge.liveVoiceActive`）：
    - 在空闲态和通话态均排除并扣除内联 Live 触发按钮宽度（`[data-web-shell-live-inline-trigger]`，`liveInlineSpace`），并在 `isMobile && liveVoiceSupported` 时以右侧其他可见子元素未换行宽度之和作下界，既防止瞬时换行导致误判或双周期抖动，也避免 390px+ 通话挂断瞬间误卸载按钮引起闪烁或失焦；
    - 当 Live 已启用且 `availableWidth >= Math.ceil(46 + rightGap)` 时，优先预留内联 Live 按钮槽位再将余量交给芯片文字标签展开，避免切换短模型名时把 Live 按钮挤掉；若窄屏（如 360px）未满足常驻槽位但通话中强制挂载触发按钮，则从 `labelBudget` 扣除其激活宽度，防止芯片标签展开撞进通话按钮；Live 未启用时预留为 `0px`，标签展开行为完全不变。在 360px 窄屏或运行带草稿出现停止按钮使 `availableWidth` 不足时，未激活内联按钮自动退回 `+` 菜单顶部。
- 桌面端（`!isMobile`）布局完全不变。

### S3：`+` 菜单媒体/文件操作压缩为双列网格（`AddMenu`）

- 将照片、拍照、添加文件附件、上传到工作区 4 项合并为双列紧凑网格（`mobileQuickGrid`，`gap: 6px`），每格 `min-height: 52px`（与移动端抽屉统一 52px 触控行高契约一致），为 `.mobileQuickTile .actionLabel` 启用 `overflow-wrap: anywhere` 防止 150% 大字号（Care Mode）下俄语等长词在双列格中横向溢出，并通过 `:last-child:nth-child(odd) { grid-column: 1 / -1; }` 使 1 项、3 项与 4 项均对称排布，兼顾俄语/阿拉伯语/英语等长文案不拥挤。
- 根页总高度减少约 `100px`–`110px`，保留所有按钮原有可访问文本与点击行为。

### S4：启用 Live 时在手机端主导航前移 `Live`（`SidebarRail` + `WebShellSidebar`）

- `WebShellSidebar` 同时检查当前 `workspace.capabilities.features` 与守护进程连接级 `connection.capabilities?.features` 是否包含 `realtime_voice` 或 `realtime_voice_web`，计算 `liveVoiceEnabled` 并作为 `promoteLive` 传给 `<Navigation />`，确保多工作区仅在 daemon 全局能力声明 Live 时也能正常前移。
- 仅手机端 `SidebarNavigationSheet`（`<= 480px`）消费 `promoteLive`：当 `promoteLive && remaining.has('live')` 为真时，将 `Live` 提至第一组（`work`）第二行首列（紧随 `Home` / `Session Overview`，位于 `Live monitor` 以及存在时的 `Event Inbox` 之前），同时 `Plugins` 与 `Agents` 在 `tools` 组配对成行，整体总行数不变。
- 桌面端 `SidebarRail` 与未开启 Live 时的默认排序保持不变。

## 非目标与约束

- 不在 360px 已有会话底栏或 390px 运行带草稿底栏硬塞常驻 `44px` 按钮，避免换行或跌破触控下限。
- 不向会话顶栏或编辑器上方辅助键行（`mobileEditingKeys`）新增 Live 图标。
- 不改动桌面端输入框工具栏、桌面端 `+` 下拉菜单与桌面端侧栏图标列。

## 验收标准

1. 在 375×667、390×844、430×932 视口下，移动端 `+` 菜单第 1 项为「打开实时语音」且 0px 滚动即完全位于可视区内。
2. 移动端 `+` 菜单附件/上传项按双列网格渲染，每格实际渲染高度 `>= 44px`（WebKit 容差 `43.5px`）。
3. `+` 菜单内容纵向溢出时显示底部渐隐遮罩，滚动到底部后自动消失。
4. 移动端欢迎页在 375px 下直接露出 `>= 44×44px` 内联 Live 按钮且零换行；已有会话在空间充足（如两侧边距各 12px 时的 375px 和 390px 空闲状态）时直接露出，在空间不足（如 360px 或运行带草稿出现停止按钮）时自动收起，全程零抖动、零水平溢出。
5. 手机端主导航在 Live 启用时将 `Live` 排在 `Live monitor` 与 `Channels` 之前，未启用时保持默认位置。
