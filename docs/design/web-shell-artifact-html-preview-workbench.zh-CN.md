[English](web-shell-artifact-html-preview-workbench.md) | [简体中文](web-shell-artifact-html-preview-workbench.zh-CN.md)

# Web Shell HTML Artifact 预览工作台

## 问题与当前状态

HTML 工作区产物当前通过 `packages/web-shell/client/components/artifacts/ArtifactPanel.tsx` 中的 `HtmlArtifactPreview` 渲染。内容经由现有工作区文件权限链加载，再经过 `loadArtifactPreviewBody` 和 `wrapArtifactPreview` 处理，最终放在带有 `sandbox="allow-scripts"` 与 `referrerPolicy="no-referrer"` 的 iframe 中展示。渲染后的 HTML 视图需要本地设备视口控制，同时源码和刷新操作必须只有一个权威入口：`WorkspaceFileBrowser` 路径由外层拥有；没有外层控件的 `ArtifactDetail` 路径由工作台拥有。

因此用户无法在不调整宿主窗口的情况下，按常见的桌面、平板和手机宽度检查产物。现有实时 `WebPreviewPanel` 有相似的视口按钮，但它的 iframe 使用不同的运行时和更宽的 sandbox，不能直接复制到 artifact preview 中。

## 目标

- 在渲染后的 HTML 工作区产物周围增加紧凑、可键盘操作的工作台。
- 提供紧凑的 Desktop、Tablet、Mobile、Custom 视口预设，保持稳定的视口状态；详细尺寸放在状态行显示。
- 提供自定义视口宽度和高度，以及缩放控制；不能让工作台在窄屏下撑宽右侧面板。
- 仅在外层没有对应权威控件时提供刷新和渲染预览/源码切换，并用无需悬停的状态文本清楚说明当前视口。
- 保留现有大文件默认源码行为和现有面板级全屏行为。
- 保持当前 HTML 加载、资源处理、CSP、iframe sandbox、host ownership、工作区权限和下载行为不变。
- 在现有测试能力支持的范围内，验证桌面和窄屏/移动布局，并覆盖明暗主题。

## 范围边界

包含：

- `ArtifactPanel.tsx` 中的 `HtmlArtifactPreview` 和渲染 HTML 预览区域。
- `ArtifactPanel.module.css` 中工作台栏、预览舞台、自定义控件和窄屏布局所需样式。
- Web Shell catalog 中新控件的本地化文案。
- 针对新交互和布局的组件测试与浏览器回归测试。
- English 和简体中文设计文档以及 E2E 计划。

不包含：

- 不修改 `App.tsx`，不新增 daemon 或后端 API，不修改工作区库、产物列表或 B2 引用逻辑。
- 不修改 `WebPreviewPanel`、已发布产物 CSP、`loadArtifactPreviewBody`、`wrapArtifactPreview` 或 iframe sandbox 权限。
- 不使用浏览器 Fullscreen API，不在现有 sandboxed iframe 外执行 HTML。
- 不在关闭 tab、session reload 或工作区之间持久化视口、缩放或源码/渲染状态。
- 不为非 HTML 产物增加控件。

## 设计方案

### 预览状态

将工作台状态保留在 `HtmlArtifactPreview` 内部，使其在产物预览卸载时重置：

- `viewport`：`desktop`、`tablet`、`mobile` 或 `custom`。
- `customWidth` 与 `customHeight`：仅用于 custom 视口的有界像素值。
- `customWidthDraft` 与 `customHeightDraft`：保留多位数字输入的字符串草稿，在 blur 或 Enter 时才提交有界值。
- `scale`：有界百分比，用于视觉缩放渲染框，同时保留选定的视口尺寸。
- `sourceMode`：false 表示渲染 HTML，true 表示现有 CodeMirror 源码路径。
- `revision`：刷新时递增，并通过现有 `loadArtifactPreviewBody` 路径重建预览 body/iframe 文档。

使用以下视口尺寸：

| 预设    |             宽度 |             高度 |
| ------- | ---------------: | ---------------: |
| Desktop | 适应可用舞台宽度 | 适应可用舞台高度 |
| Tablet  |           768 px |          1024 px |
| Mobile  |           390 px |           844 px |

Desktop 保持流式布局。Tablet 和 Mobile 是固定逻辑视口，在空间充足时居中，超出舞台宽度时从起点对齐，确保可在横向滚动的舞台中访问全部像素。Custom 使用校验后的宽高字段。固定视口会把精确的逻辑宽高交给 iframe：可见边框绘制在外层舞台框上，不会占用 iframe 视口空间。Scale 限制在可读范围内，并作用于舞台框，而不是 iframe 的安全上下文；缩放原点跟随书写方向（LTR 使用 `top left`，RTL 使用 `top right`）。

### 工具栏与控件

在舞台上方渲染工具栏，包含：

- 四个紧凑的预设按钮（`Desktop`、`Tablet`、`Mobile`、`Custom`），复用现有 `Button` 原语并使用 `aria-pressed`。
- 只有选中 Custom 时才显示自定义宽高字符串草稿；多位数字可连续输入，blur 或 Enter 时提交并限制在合法范围内。
- 缩放 range 输入和可见百分比保留在紧凑工具栏中。
- 仅在调用方没有拥有这些操作时显示刷新与 Preview/Source。`WorkspaceFileBrowser` 传入隐藏参数，因为它的顶栏已经拥有源码/刷新并负责 source/version；仅预览附件 tab 会隐藏工作台源码按钮，因为附件预览按钮负责源码切换，而刷新仍由工作台本地负责；`LargeDocumentPreview` 在完整预览按钮负责源码时隐藏工作台源码按钮；`ArtifactDetail` 保留工作台控件。刷新只改变本地 revision，不改变内容加载权限或 HTML wrapper。
- 简短状态行，说明当前视口和缩放，因此无需悬停即可获得状态。

窄屏下工具栏分行，控件保持适合触摸的尺寸，横向溢出由舞台负责。舞台是可聚焦的 `region`（`tabIndex={0}`，并以视口标签命名），因此键盘用户也可以在 WebKit 中平移宽预览。右侧面板本身必须保持在视口内。CSS 定位需要时使用逻辑属性。

继续把现有 `RightPanelShell` 全屏控件作为唯一全屏入口。工作台不创建第二个全屏表面。

### 渲染舞台

保留现有 `RenderedHtmlPreview` 文档构造和 iframe 属性，只增加负责布局和视觉缩放的外层舞台。iframe 仍为 `sandbox="allow-scripts"`，保留 `referrerPolicy="no-referrer"`，并接收 `srcDoc={wrapArtifactPreview(...)}`。刷新仍经由同一安全文档路径重建。源码模式卸载渲染 iframe，使用现有 `FileArtifactPreview`，永不执行 HTML。

大 HTML 文件继续使用 `LargeDocumentPreview`：默认展示源码，用户主动选择后才进入工作台。非 HTML 分发保持不变。

## 设计决策与理由

1. **状态留在组件内部，而不是扩展 `ArtifactPanelTab`。** 这些控件是本次预览会话的临时操作，不是 session/workspace 状态。局部状态可以避免修改 `App.tsx`、tab 合同、持久化和其他面板消费者。
2. **复用现有安全预览链。** 设备控件只改变展示。复用 `loadArtifactPreviewBody`、`wrapArtifactPreview`、`sandbox="allow-scripts"` 和 `referrerPolicy="no-referrer"`，避免误把实时预览的更宽 sandbox 复制进 artifact preview。
3. **使用可滚动舞台，而不是撑宽面板。** 768px 或 390px 的逻辑框必须能在抽屉或窄屏宿主中检查，同时不造成面板 shell 横向溢出。
4. **使用显式标签和状态，而不是仅图标控件。** 设备与模式状态属于决策信息，触摸、键盘和屏幕阅读器用户都应能理解。
5. **使用外层 CSS 缩放。** 缩放框不会修改 HTML 内容、CSP、iframe origin 或导航行为；文档仍保留逻辑视口尺寸，用户又可以把预览适配到面板中。

## 受影响文件

- `packages/web-shell/client/components/artifacts/ArtifactPanel.tsx`
- `packages/web-shell/client/components/artifacts/ArtifactPanel.module.css`
- `packages/web-shell/client/components/artifacts/HtmlArtifactPreviewSurface.tsx`
- `packages/web-shell/client/components/artifacts/HtmlArtifactPreviewWorkbench.tsx`
- `packages/web-shell/client/components/artifacts/html-preview-workbench-messages.ts`
- `packages/web-shell/client/components/artifacts/html-preview-workbench-messages.transcript-stub.ts`
- `packages/web-shell/client/components/artifacts/HtmlArtifactPreviewWorkbench.test.tsx`
- `packages/web-shell/client/i18n.tsx`
- `packages/web-shell/client/i18n-zh-cn.ts`
- `packages/web-shell/client/i18n-zh-tw.ts`
- `packages/web-shell/client/i18n-ru.ts`
- `packages/web-shell/client/i18n-ar.ts`
- `packages/web-shell/client/i18n-ja.ts`
- `packages/web-shell/vite.lib.config.ts`
- `packages/web-shell/client/e2e/web-shell.artifact-html-preview.spec.ts`
- `docs/design/web-shell-artifact-html-preview-workbench.md`
- `docs/design/web-shell-artifact-html-preview-workbench.zh-CN.md`

交互工作台文案独立存放在 `html-preview-workbench-messages.ts`，并配套空 `.transcript-stub.ts` 接入 `vite.lib.config.ts` 的 `TRANSCRIPT_STUBS`，保证所有支持语言都有完整翻译，同时 `--mode transcript` 导出包体积保持在预算内。

## 约束与风险

- 实现不得添加 `allow-same-origin`、`allow-forms`、外部 `src`、网络权限或新的 CSP。
- 刷新必须通过现有效果清理中止过期预览加载，不得绕过 `useWorkspaceFileContent` 的 stat/version 校验。
- 自定义尺寸和缩放必须有界，避免不可用、零尺寸或意外巨大的布局框。
- 固定预览框不能遮挡工具栏、宿主面板的关闭/全屏控件或键盘焦点环。
- 源码/渲染切换时，选择源码必须卸载 iframe，避免旧 HTML 脚本继续活动。
- 现有面板全屏 dialog 和焦点包含逻辑在工作台之外，必须保持不变。
- 视觉测试可能受字体和浏览器视口影响；断言应关注可访问状态和几何不变量，而不是精确像素。

## 验证计划

1. 增加组件级覆盖：默认状态、预设切换、自定义校验、缩放、刷新、源码/渲染切换以及 iframe 安全属性。
2. 增加浏览器覆盖：打开 HTML 工作区产物，操作 desktop/tablet/mobile/custom 控件，在 320px 和 390px 下检查面板没有横向溢出，并验证 English 与简体中文标签。
3. 保留现有 artifact、源码、大文件、host ownership 和非 HTML 测试。
4. 针对本地构建运行 focused Web Shell 测试、格式化、lint、typecheck、build、bundle 及浏览器回归 spec。
5. 检查最终 diff，并在桌面和窄屏布局中验证工作台；在 PR 分支之外发布绑定 head 的 UI 验证证据，不注册 watch。

## 验收标准

- 渲染后的 HTML 产物提供 Desktop、Tablet、Mobile 和 custom 视口控件，并具有可访问的活动状态语义。
- 自定义宽高和缩放能明显作用于预览舞台，同时保持右侧面板在宿主视口内。
- 刷新通过现有安全 wrapper 重建预览，不改变 iframe sandbox 或 CSP 行为。
- Preview/source 模式清晰；源码模式不包含可执行 HTML iframe。
- 现有大文件行为、非 HTML renderer、面板全屏、host ownership 和工作区权限保持不变。
- 工具栏和舞台支持键盘与触摸，在 320px、390px、桌面和面板全屏尺寸下不裁切或重叠。
- 已运行 focused tests、Web Shell typecheck/lint/format、build、bundle 和目标浏览器回归，并将结果记录到 E2E 计划中。

## 开放问题

本切片没有开放问题。视口状态是临时组件状态，在 HTML 预览卸载时重置。
