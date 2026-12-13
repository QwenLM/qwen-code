# Web Shell iOS / Android 浏览器支持完善

[English](web-shell-ios-android-support-polish.md) | [简体中文](web-shell-ios-android-support-polish.zh-CN.md)

状态：提案。基线：`main` 的 `97227afc4bb`（2026-11-30）。

## 问题

Web Shell 已具备完整的移动端适配层：`viewport-fit=cover` 与安全区 padding、面向
Android Chrome 的 `interactive-widget=resizes-content`、固定 overscroll、
`touch-action: manipulation`、iOS 聚焦缩放字号下限（含 portal 输入框，#17938）、
带 `vh` 回退的动态视口单位、PWA manifest 与 service worker，以及移动端 textarea
编辑器。PR #17883 引入了基于 `visualViewport` 的底部 inset
（`--web-shell-visual-viewport-inset-bottom`），在 iOS 软键盘覆盖（而非缩小）布局
视口时，把流式布局中的移动端编辑栏与欢迎页编辑栏抬到键盘之上。

相对该基线仍有两处缺口：

1. **Portal 对话框不消费键盘 inset。** inset 目前只被应用根内的聊天面板与编辑栏
   包裹层消费。对话框 portal 到应用根之外，仍按完整布局视口居中：
   - `components/ui/dialog.tsx` 的 `DialogContent` 使用 `fixed top-1/2 -translate-y-1/2`。
   - `components/ui/alert-dialog.tsx` 的 `AlertDialogContent` 使用同样的居中方式，
     且 `max-h-[calc(100vh-2rem)]`。
   - `components/dialogs/DialogShell.module.css` 的 `.viewportPanel` 高度上限为
     `min(80dvh, calc(100dvh - 48px))`（全屏：`calc(100dvh - 32px)`）。
   - `components/ChatEditor.module.css` 的 `.mobileExpandedEditor` 为 `height: 85dvh`。

   iOS Safari 的软键盘大约覆盖屏幕底部 40%，且不缩小布局视口，因此这些界面的下半
   部分——包括展开编辑器 textarea 的下半部分，即移动端长文本输入的主要界面——落在
   键盘后面。`dvh` 跟踪的是浏览器 chrome 而非键盘，帮不上忙。

2. **缺少 iOS「添加到主屏幕」元数据。** `index.html` 有 manifest，但没有
   `apple-touch-icon` link，也没有 `apple-mobile-web-app-*` meta。在仅限欧盟的
   iOS 17.4+ manifest 安装路径之外，iOS 的「添加到主屏幕」读取 apple-\* 标签：没有
   图标 link 时主屏图标是页面截图；没有 capable meta 时安装后的应用以浏览器标签页
   而非独立窗口启动。Android 的可安装性已由 manifest 与 service worker 完整覆盖。

## 目标

- 只要现有 inset 报告遮挡，所有对话框界面（展开编辑器、DialogShell 面板、确认框）
  都完整可见、可交互地保持在软键盘之上；inset 为 0 时几何零变化。
- 让 iOS「添加到主屏幕」产出带 Qwen 图标、状态栏与主题一致的独立窗口。

## 范围外

- inset 计算本身：`visualViewportBottomInset`、其捏合缩放守卫、紧凑壳层门控，以及
  #17883 的应用根接线均不改动。
- iOS 启动闪屏（`apple-touch-startup-image`）、Web Push、离线会话，以及任何
  manifest 改动。
- 主屏图标的白标接线（manifest 图标目前是静态的；apple-touch-icon 沿用同一约定）。
- 非紧凑嵌入式宿主：inset 只在紧凑壳层计算，那里的对话框保持现状，与编辑栏一致。
- 底部抽屉（vaul）：它自行管理拖拽/吸附 transform，键盘避让是独立改动。添加菜单
  抽屉内的命令搜索输入在 iOS 上保持现状。

## 设计

### 键盘感知的对话框（纯 CSS）

应用根已通过 `App.tsx` 中的 MutationObserver + `requestAnimationFrame` 循环，把所
有计算后的 `--*` 自定义属性同步到 portal 根（及 shadow host），因此
`--web-shell-visual-viewport-inset-bottom` 已可被 portal 的对话框内容读取。无需
JavaScript 改动；四处 CSS 以 `0px` 回退消费它：

| 位置                                            | 改动                                                                                                               |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `ui/dialog.tsx` `DialogContent`                 | `top-1/2` → `top-[calc(50%_-_var(--web-shell-visual-viewport-inset-bottom,0px)/2)]`：在键盘之上的可见区域内居中。  |
| `ui/alert-dialog.tsx` `AlertDialogContent`      | 同样的居中偏移；`max-h` 额外减去 inset。                                                                           |
| `DialogShell.module.css` `.viewportPanel`       | 在 `vh` 回退与 `@supports (height: 100dvh)` 块中，从 `max-height` 上限及全屏 `height`/`max-height` 减去 inset。    |
| `ChatEditor.module.css` `.mobileExpandedEditor` | `height: 85dvh` → `height: min(85dvh, calc(100dvh - var(--web-shell-visual-viewport-inset-bottom, 0px) - 16px))`。 |

inset 为 `0` 时（桌面、键盘收起、Android `resizes-content`、捏合缩放），每个表达式
都精确退化为当前几何：`calc(50% - 0px/2)` = `50%`，`min(85dvh, 100dvh - 16px)` =
`85dvh`。

#### 高度上限闭环（评审 R1-1）

只做居中会回归任何高于可见带的对话框：盒子在 `[0, 100dvh - inset]` 内居中，更高的
盒子会把头部顶出屏幕上沿。三臂真实浏览器证据（839px 视口、键盘顶 437.5px、90vh
内容）：PR 前几何 y=41.95、底部被遮；只居中而无 inset 感知上限 y=-158.8（头部丢
失）；加上限后 y=8、底边 429.5，完整位于键盘之上。闭环如下：

- `DialogContent` 原语自身新增
  `max-h-[calc(100dvh_-_var(--web-shell-visual-viewport-inset-bottom,0px)_-_16px)]`
  与 `overflow-y-auto`，无自带上限的消费者也能落进可见带，超出时滚动而非溢出。
- 十个消费者经 `className` 覆盖 `max-h`（twMerge 保留消费者侧上限），逐一减去
  inset：ExtensionsManagerPage、AgentCreatePage、SkillInstallDialog、
  ManagedPermissionRulesDialog、ManagedExtensionsManagerPage、
  ManagedSessionWorktrees、ManagedSurfaceDecisionsDialog、
  ManagedArtifactLibraryPage、ManagedToolResultPanel、ManagedSideQueryPanel。
- Tailwind v4 工具类在层内，CSS Module 规则在层外、压过原语的层内上限。因此对话框
  内容上的 module 上限必须自身 inset 感知：DialogShell 与展开编辑器已是；
  `LiveVoiceButton.module.css` 的 `.dialog` 补上 inset 项。使用工具类 `h-[…]` 的
  消费者（ManagedTerminalPanel、ManagedTaskPanel、ManagedChildSessionView、
  ManagedDiagnosticsPanel）由原语 `max-height` 约束——max-height 优先于 height，
  与层序无关。
- 闭环钉（`dialog-keyboard-centering.test.ts`）断言每个覆盖点都带 inset 项且旧字面
  量已消失，回退任何单点都会打红套件。

展开编辑器 e2e 同时直接测量聚焦态：键盘打开且展开 textarea 持有焦点时，对话框与
textarea 两个盒子都必须越过键盘顶（实测：对话框 y=8 底边=429.5，textarea 底边
=417.5，键盘顶 437.5）。

### iOS「添加到主屏幕」元数据

在 `index.html` 的 manifest link 旁新增：

- `<link rel="apple-touch-icon" href="/assets/icon-192.png" />` —— 复用已提交、免
  bearer 鉴权提供的 PNG；iOS 会缩放到主屏尺寸。不新增二进制资源。
- `<meta name="apple-mobile-web-app-capable" content="yes" />` 与
  `<meta name="mobile-web-app-capable" content="yes" />` —— iOS 与旧式 Android
  主屏安装的独立启动。
- `<meta name="apple-mobile-web-app-status-bar-style" content="black" />` ——
  不透明黑底白字状态栏，两种主题下都可读。否决 `black-translucent`：该模式下 iOS
  强制白色状态栏文字，浅色主题下会不可读。`black` 时内容位于状态栏下方，独立模式
  中 `env(safe-area-inset-top)` 为 0，应用现有的安全区 padding 不会额外叠加。
- `<meta name="apple-mobile-web-app-title" content="Qwen Code" />` —— 主屏标签，
  与 manifest `short_name` 一致。

## 设计决策

- **复用现有 inset 与 portal 同步**，而非新增文档级 hook：单一事实来源，捏合缩放
  守卫与紧凑门控自动作用于对话框。
- **偏移居中参考，而非改锚定方式**：对话框保持居中外观；底部锚定会改变桌面外观，
  并与打开/关闭的缩放动画冲突。
- **`min()` 高度上限**在无键盘时保持展开编辑器 85dvh 的外观。
- **复用 icon-192.png**，不生成 180×180 资源：Apple 的 180px 建议并非硬性要求，新
  二进制资源需要独立的来源与发布门禁覆盖。
- **静态 apple-touch-icon** 与静态 manifest 图标一致；安装元数据的白标品牌化是独
  立议题。
- **`black` 优先于 `black-translucent`**：两种主题下的可读性优先于全面屏外观；黑
  色状态栏接近默认深色主题的 `#0d0d0d` 背景。浅色主题下它是一条可见黑带——已披露
  的外观取舍，而非可读性缺陷。

## 涉及文件

- `packages/web-shell/client/components/ui/dialog.tsx`
- `packages/web-shell/client/components/ui/alert-dialog.tsx`
- `packages/web-shell/client/components/ui/dialog-keyboard-centering.test.ts`
- `packages/web-shell/client/components/dialogs/DialogShell.module.css`
- `packages/web-shell/client/components/dialogs/DialogShell.test.tsx`
- `packages/web-shell/client/components/ChatEditor.module.css`
- `packages/web-shell/client/components/ChatEditor.css.test.ts`
- `packages/web-shell/client/index.html`
- `packages/web-shell/client/index-html.test.ts`
- `packages/web-shell/client/e2e/web-shell.composer.mobile.spec.ts`
- `packages/web-shell/client/live/LiveVoiceButton.module.css`
- `packages/web-shell/client/components/extensions/ExtensionsManagerPage.tsx`
- `packages/web-shell/client/components/agents/AgentCreatePage.tsx`
- `packages/web-shell/client/components/skills/SkillInstallDialog.tsx`
- `packages/web-shell/client/components/managed/ManagedPermissionRulesDialog.tsx`
- `packages/web-shell/client/components/managed/ManagedExtensionsManagerPage.tsx`
- `packages/web-shell/client/components/managed/ManagedSessionWorktrees.tsx`
- `packages/web-shell/client/components/managed/ManagedSurfaceDecisionsDialog.tsx`
- `packages/web-shell/client/components/managed/ManagedArtifactLibraryPage.tsx`
- `packages/web-shell/client/components/managed/ManagedToolResultPanel.tsx`
- `packages/web-shell/client/components/managed/ManagedSideQueryPanel.tsx`

## 约束与风险

- 开发主机跑不了 WebKit；Safari 证据由 `mobile-webkit` CI shard 与维护者真机轮提
  供。本地真实浏览器证据使用 `mobile-chromium` 加 #17883 既有的模拟
  `visualViewport` 键盘 harness。
- portal 变量同步经 rAF 防抖：键盘动画期间对话框最多比编辑栏滞后一帧。
- inset 以应用根 rect 为测量基准。独立移动壳层中它等于布局视口底部；紧凑嵌入式宿
  主中沿用编辑栏修复已有的同一近似。
- iOS 独立启动与图标的真机确认属于独立设备证据；自动化固定视口不能证明可安装性。

## 验证计划

- 单元：更新 DialogShell 源码钉（两个全屏对与普通上限均含 inset 项）；
  `ChatEditor.css.test.ts` 中 `.mobileExpandedEditor` 的 PostCSS 钉；
  `dialog-keyboard-centering.test.ts` 守卫，保持两个原语使用同一 inset 感知居中表
  达式、原语自身上限，以及每个 `max-h` 覆盖点（十个消费者加 LiveVoiceButton module
  上限）inset 感知；`index-html.test.ts` 的 apple meta 与 apple-touch-icon 目标文档
  契约（文件已提交、title 等于 manifest `short_name`）。
- E2E（`mobile-chromium`；PR CI smoke shard 以 `--grep @smoke` 跑全部 project，含
  `mobile-webkit`）：测试软键盘打开时，展开编辑器对话框底边保持在键盘顶边之上，
  textarea 中心通过 `elementFromPoint` 命中测试，聚焦态下对话框与 textarea 两个盒
  子都越过键盘顶；收起键盘后对话框重新居中。基线 dry-run 必须显示修复前对话框被
  遮挡。
- 高对话框 A/B（一次性探针，真实 App + portal 同步）：PR 前几何、只居中无 inset
  上限（头部顶出屏幕上沿）、加上限的 head 几何，在同一 harness 上测量。
- `npm run build && npm run typecheck`、定向 vitest 套件、lint 与 format。

## 验收标准

- 移动 project 下模拟键盘打开时，展开编辑器对话框完整位于键盘带之上且 textarea
  可点按，包括 textarea 自身持有焦点时；键盘收起后在完整视口重新居中。
- 高于可见带的对话框头部保持在屏幕内（原语上限加 inset 感知的消费者上限）；任何
  消费者上限的回退都会打红套件。
- inset 为 `0` 时对话框几何与基线一致（无桌面回归）。
- `index.html` 携带 apple-touch-icon link 与四个 meta；图标路由免 bearer 提供。
- 定向单元套件与移动 e2e 组通过；build 与 typecheck 绿。

## 开放问题

- iOS 独立启动、图标与状态栏的真机确认（设备臂；自动化无法证明）。
- 白标部署是否应随 manifest 图标一起品牌化 apple-touch-icon（此处范围外）。
