# Web Shell 实时预览点选审查与运行时诊断桥接

[English](web-shell-live-preview-inspector.md) | [简体中文](web-shell-live-preview-inspector.zh-CN.md)

- **状态**：已定稿 — 已实现阶段 1 与阶段 2（对应 [#16209](https://github.com/QwenLM/qwen-code/issues/16209)）
- **前置依赖**：[Web Shell 实时开发预览](web-shell-live-preview.zh-CN.md)、Desktop 实时预览导航白名单修复（[#21395](https://github.com/QwenLM/qwen-code/issues/21395) / [#21397](https://github.com/QwenLM/qwen-code/pull/21397)，已合入）

## 问题背景与现状

当前的 **Web Preview** 标签页通过跨域沙箱 `srcDoc` 包装层渲染实时开发服务器（例如 `http://localhost:3000`，实现位于 `packages/web-shell/client/components/preview/WebPreviewPanel.tsx` 和 `web-preview.ts`）。这层隔离防止了预览页面访问 Web Shell 或 daemon 来源，但也导致预览目前只是纯展示界面：

1. **缺少点选审查（click-to-inspect）桥接。** 用户无法在 Web Preview 中点击某个页面元素，将其 CSS selector、DOM 片段和位置边界直接带入当前会话的输入框（例如：_“修复这个按钮的对齐问题”_）。
2. **缺少来自预览窗口的运行时诊断信息。** 预览页面内的 JavaScript 未捕获异常、`console.error` 输出以及失败的网络请求对 Web Shell 和 agent 均不可见，用户只能手工复制或切到外部 Chrome + Browser Use / CDP 路径。
3. **外部浏览器链路摩擦大。** 仅为简单样式或布局调整就依赖外部浏览器自动化和整页截图，会带来较高的 token 成本和交互延迟。

在 `web-shell-live-preview.zh-CN.md` 的「后续增量」中已明确预留：元素标注需要受控的页面桥接，并正确路由到所属会话的输入框。

## 目标

- 在 **Web Preview** 工具栏中提供 **Inspect** 开关，支持悬停高亮元素并点击选中，将该元素的结构化信息（CSS selector、标签/无障碍角色、文本摘要、边界框、裁剪后的 outerHTML 及当前预览 URL）插入所属会话的输入框。
- 在有界环形缓冲区内捕获预览页面中的运行时 JS 错误（`window.onerror`、`unhandledrejection`）与 `console.error` / `console.warn` 日志，在预览工具栏展示错误计数角标，并支持一键发送到对话。
- 在 `qwen serve` Web Shell（普通浏览器）与 Qwen Code Desktop（macOS、Linux、Windows 上的 Tauri 2）中表现一致，无需在 Desktop 中额外打包浏览器引擎。
- 维持预览应用与 daemon 提供的 Web Shell 之间的来源隔离与安全边界。

## 非目标

- 不在 Qwen Code Desktop 中内嵌 Chromium、Electron 或 Playwright。
- 不替代 Browser Use（`packages/browser-use`）或 CDP 自动化去执行多步自主浏览器操控。
- 默认不对公网第三方站点进行代理拦截或审查。
- 不在未经用户明确操作的情况下静默把运行时日志注入 agent 提示词，也不自动修改用户项目源码。

## 方案对比与设计决策

| 方案                                                   | 概要                                                                                                                                                                                             | 优点                                                                                                                    | 缺点                                                                                                                                                  | 结论                                           |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| **A. 独立隔离源的本地预览代理 + 按需注入桥接（推荐）** | `qwen serve` 在独立来源上启动临时回环反向代理（复用 `mcp-app-sandbox.ts` 的隔离思路），转发 HTTP + WebSocket/HMR 到本地开发服务器，并在开启桥接模式时向 `text/html` 响应注入轻量审查与诊断脚本。 | Web Shell 与 Desktop 全平台一致；无额外客户端包体积；用户项目零配置；与 daemon 强隔离；完整支持 Vite/Next/Webpack HMR。 | 默认仅限本地回环开发服务器（SSRF 防护）；HTML 注入需妥善处理 CSP 与压缩编码；部分环境下 `*.localhost` DNS 需提供回环端口回退。                        | **MVP 采用**                                   |
| **B. 内嵌浏览器引擎 / CDP 桥接**                       | 通过内嵌或受控浏览器引擎走 CDP / `cua-driver` 驱动预览面板。                                                                                                                                     | 无需改写 HTML；可获得完整 DevTools 能力（DOM、CSS、全量网络）。                                                         | Tauri 2 使用系统 WebView（WKWebView / WebKitGTK / WebView2）而非 Chromium；打包 Chromium 会显著增大 Desktop 体积，且无法覆盖浏览器访问 `qwen serve`。 | **暂缓**（自主验证继续复用 Browser Use / CDP） |
| **C. 要求用户项目自行接入脚本/插件**                   | 让用户在项目中引入 `<script>` 或 Vite 插件。                                                                                                                                                     | 无需代理。                                                                                                              | 违背零配置目标，无法跨框架通用。                                                                                                                      | **不作为主方案**                               |

**决策：** 采用 **方案 A**。当用户访问非回环 URL 或未开启审查/诊断模式时，保持现有直连 iframe 行为不变；当用户针对本地回环开发地址开启 **Inspect** 或 **诊断捕获** 时，启用独立隔离源的本地代理桥接。

## 总体架构

```mermaid
flowchart LR
  User["WebPreviewPanel 中的用户"] -->|"1. 开启 Inspect / 诊断"| Shell["Web Shell (http://127.0.0.1:daemonPort)"]
  Shell -->|"2. POST /api/preview-bridge/sessions (鉴权)"| Daemon["qwen serve daemon"]
  Daemon -->|"3. 分配隔离代理来源与 nonce"| Proxy["临时预览代理 (127.0.0.1:proxyPort)"]
  Shell -->|"4. 注册代理来源 (仅 Desktop)"| Desktop["Desktop set_web_preview_origin"]
  Shell -->|"5. 将 iframe 指向代理来源"| Frame["沙箱预览框架"]
  Frame <-->|"HTTP + WS/HMR"| Proxy
  Proxy <-->|"本地回环上游"| DevServer["本地开发服务器 (localhost:3000)"]
  Frame -->|"6. postMessage (origin + nonce)"| Shell
  Shell -->|"7. 插入标签/上下文到所属输入框"| Composer["会话输入框"]
```

### 1. Daemon 路由归属与生命周期

按仓库 daemon 路由所有权规范，新增端点归属如下：

- **`POST /api/preview-bridge/sessions`**（需鉴权，归属 `selected-runtime` / `live-session-owner`）：
  - 校验 `targetUrl`：必须为 `http:` 或 `https:`、不含凭据，且默认**仅允许回环地址**（`localhost`、`127.0.0.1`、`[::1]`）；拒绝所有回环别名下指向 daemon 自身端口的地址。
  - 为每个桥接按需启动一个独立临时回环 HTTP/WebSocket 代理服务，严格绑定 `127.0.0.1:0`，并通过 `http://localhost:<proxyPort>` 访问（避免 Linux/企业内网下 `*.localhost` 子域名解析失败，同时既与 `127.0.0.1:<daemonPort>` 来源隔离，又不在 Desktop 的 `http://127.0.0.1:*` 远程能力匹配范围内）。
  - 生成随机 `bridgeId` 与 128 位随机 `nonce`，返回 `{ bridgeId, proxyUrl, proxyOrigin, nonce, expiresAt }`。
- **`DELETE /api/preview-bridge/sessions/:bridgeId`**（需鉴权，同归属）：
  - 立即撤销该桥接条目，并关闭对应 `bridgeId` 的已代理 WebSocket 连接。
- **自动清理：**
  - 单 daemon 进程最多维护 16 个活跃桥接条目（超限时按 LRU 清理过期或最久空闲条目）。
  - 空闲 TTL（例如 30 分钟无 HTTP/WS 流量或心跳）自动回收，daemon 关闭时完整销毁（`server.close()` + `closeAllConnections()`）。

### 2. 代理转发与 HTML 桥接注入

- **HTTP 透传：**
  - 转发请求方法、路径、查询参数、安全请求头和请求体到已注册的回环 `targetUrl`。
  - 合理重写 `Host` 为上游主机，并将匹配代理来源的 `Origin` 重写为上游来源，确保 Vite/Next/Webpack 开发服务器接受请求。
  - 绝不转发 daemon 的 `Authorization` 请求头或 Web Shell cookie。
  - 仅在临时回环预览代理返回的响应中移除 `X-Frame-Options` 与 `frame-ancestors`（使默认带 `X-Frame-Options: SAMEORIGIN` 的开发服务器也能在预览面板内渲染），同时为 HTML 文档设置 `Origin-Agent-Cluster: ?1`、`Referrer-Policy: no-referrer` 和 `Cache-Control: no-store`。
- **WebSocket / HMR 透传：**
  - 在代理服务器上处理 HTTP `Upgrade: websocket`，将帧双向透传给上游开发服务器，保证 Vite HMR、Next.js Fast Refresh 与 webpack-dev-server 热更新正常工作。
- **受控 HTML 注入：**
  - 仅在响应 `Content-Type` 为 `text/html` 时注入；向本地回环上游请求 `Accept-Encoding: identity`（回环带宽充足，省去多算法解压/重压缩复杂度并避免编码错位）。
  - 在 `</head>` 之前（或回退到 `<body>` 起始处/文档末尾）注入单个 `<script data-qwen-preview-bridge>` 脚本，仅内嵌精确的 `hostOrigin`（Web Shell 来源）和 `nonce`。
  - 若上游响应带有包含 `script-src` 的 `Content-Security-Policy` 响应头，仅补充该注入脚本的 hash 或对应 script nonce，不削弱其他指令。

### 3. `postMessage` 桥接协议

双向消息必须携带 `{ channel: 'qwen-preview-bridge', nonce, type, payload }`。注入脚本与 `WebPreviewPanel` 两侧均须校验 `event.origin`（精确匹配 `hostOrigin` / `proxyOrigin`）、`event.source`、`channel` 和 `nonce`。

- **宿主 -> 桥接脚本：**
  - `set-inspect-mode`：`{ enabled: boolean }` —— 切换指针捕获、悬停高亮遮罩和点击拦截。
- **桥接脚本 -> 宿主：**
  - `bridge-ready`：`{ href: string, title: string }` —— 确认桥接就绪并上报当前路由。
  - `inspect-mode-changed`：`{ enabled: false }` —— 页面侧取消点选（在 iframe 内按下 Esc）。只有宿主工具栏可以开启点选，因此宿主会丢弃其它任何取值。
  - `navigation-changed`：`{ href: string, title: string }` —— 在 `popstate` / `hashchange` / History API 变更时上报，供面板展示当前路径。
  - `element-picked`：
    ```ts
    interface PickedElementPayload {
      url: string;
      selector: string; // 稳定 CSS selector（优先 data-testid/id，回退 nth-of-type 路径）
      tagName: string;
      role?: string;
      accessibleName?: string;
      textPreview: string; // 裁剪后 <= 200 字符
      outerHtmlSnippet: string; // 裁剪后 <= 1500 字符，敏感输入框脱敏
      bounds: { x: number; y: number; width: number; height: number };
      viewport: { width: number; height: number };
      reactComponentHint?: string; // 可选：开发模式下尽量提取组件名
    }
    ```
  - `diagnostic-event`：
    ```ts
    interface PreviewDiagnosticEvent {
      id: string;
      kind:
        | 'console-error'
        | 'console-warn'
        | 'runtime-error'
        | 'unhandled-rejection'
        | 'network-error';
      timestamp: number;
      message: string; // 裁剪后 <= 1000 字符
      stack?: string; // 裁剪后 <= 2000 字符
      sourceUrl?: string;
      status?: number; // 用于 network-error（阶段 3）
    }
    ```
    - 环形缓冲区由宿主侧持有，上限 **50 条**，控制内存与提示词体积；注入脚本自身不缓存，诊断产生即转发，清空抽屉也只是宿主侧行为。
    - 发射 `outerHtmlSnippet` 前对 `<input type="password">` 及标记为敏感字段的值进行脱敏。

### 4. Web Shell 界面与输入框集成

- **`WebPreviewPanel.tsx` 工具栏扩展：**
  - 在刷新与桌面/手机视口切换按钮旁增加 **Inspect element** 开关按钮；当当前 URL 为受支持的本地回环开发服务器时可用，非回环地址则禁用并提示原因。
  - 在桥接模式激活时展示 **Console / Errors** 按钮及错误计数角标，点击打开紧凑抽屉/浮层展示近期诊断，提供 **Send to chat** 与 **Clear** 操作。
  - 在桥接模式激活时展示 **停止捕获** 按钮：点击后退出 Inspect 模式、关闭诊断浮层，通过 `DELETE /api/preview-bridge/sessions/:bridgeId` 撤销桥接会话并恢复直连 `srcDoc` 预览。刷新也会重新申请会话，避免复用已被空闲回收的代理。
- **路由到所属会话的输入框：**
  - 从 `App.tsx` 经 `ArtifactPanel.tsx` 向 `WebPreviewPanel.tsx` 透传 `onInsertPreviewContext?: (context: PreviewComposerContext) => void`，复用 `onReferenceFile`（`packages/web-shell/client/App.tsx`）相同的 `workspaceContextActive && !dialogOpen && mainView === 'chat'` 与 `tab.workspaceCwd === workspaceCwd` 守卫。
  - 用户点选元素（或点击「发送错误到对话」）后，向输入框插入可移除的紧凑上下文标签（或结构化片段）并自动聚焦输入框，方便直接输入 _“修一下这个元素的对齐”_ 并发送。
  - 点选元素默认单次生效并退出 Inspect 模式（按住 `Shift` 可连续多选）。

### 5. Desktop 桌面壳兼容性

- `#21397` 已使 `WebPreviewPanel` 在挂载预览框架前通过 `set_web_preview_origin(id, url)` 向 Desktop 注册活跃预览来源，因此**无需新增 Desktop Rust 命令或放宽权限配置**：
  - `WebPreviewPanel` 只需在挂载桥接 iframe 前注册 `proxyOrigin`（`http://localhost:<proxyPort>`），并在卸载或切回直连模式时清理。
  - 桥接模式激活时，`WebPreviewPanel` 直接挂载单个沙箱 iframe（`<iframe src={bridge.proxyUrl} sandbox="allow-scripts allow-same-origin allow-forms" referrerpolicy="no-referrer" />`，不再套无脚本的 `srcDoc` 包装层），确保代理页面内的 `window.parent` 即为 `WebPreviewPanel` 且 `postMessage` 的 `origin`/`source` 校验准确成立；关闭桥接时，直连模式保持现有 `srcDoc` 包装层不变。

## 安全与隔离约束

1. **SSRF 防护：** 预览代理默认**仅接受回环目标**（`localhost`、`127.0.0.1`、`[::1]`），并显式拒绝所有回环别名下指向 daemon 自身监听端口的地址（与 `parseWebPreviewUrl` 及 Desktop 的 `preview_origin_of` 对齐）。拒绝任意局域网地址及云元数据 IP（如 `169.254.169.254`、RFC1918 私网段）。
2. **来源与 cookie 隔离：** 代理文档从临时桥接来源（`http://localhost:<proxyPort>`）提供并附带 `Origin-Agent-Cluster: ?1`，绝不使用 daemon 自身来源（`http://127.0.0.1:<daemonPort>`），因此被预览应用无法读取 Web Shell 的 `localStorage`，也无法调用需要 token 鉴权的 daemon API。浏览器 cookie 按主机名而非端口划分作用域，仅有独立来源并不足以隔离 cookie：代理在 HTTP 与 WebSocket 两条路径上都整体丢弃 `Cookie` 请求头。因此被预览应用既拿不到 Web Shell 的会话 cookie，也无法在代理刷新后保留自己的登录态。
3. **框架沙箱：** 两种模式都保持 `sandbox="allow-scripts allow-same-origin allow-forms"`（不授予 `allow-top-navigation` 与 `allow-popups`）与 `referrerpolicy="no-referrer"`。直连模式仍套在无脚本的 `srcDoc` 包装层内（其 CSP 固定 `frame-src ${url.origin}`）；桥接模式按 §5 直接挂载 `<iframe src={proxyUrl}>` 以保证 `window.parent` 通信成立，依赖 Web Shell 页面自身的 CSP（`frame-src http: https: blob:`）。
4. **鉴权与消息校验：** `POST`/`DELETE /api/preview-bridge/sessions` 必须通过现有 daemon bearer token 鉴权；`postMessage` 桥接同时校验精确 `event.origin` 与每桥接随机 `nonce`。
5. **敏感数据脱敏：** 密码输入框与隐藏 `<input>` 的值、以及任何 `[data-sensitive]` 子树在进入输入框上下文前脱敏，DOM 与控制台载荷按上限裁剪。HTML 片段与文本预览均取自脱敏后的克隆节点；若元素无法克隆脱敏，则省略该片段，绝不回退发送未脱敏内容。

## 分阶段落地计划

- **阶段 1 — 本地代理 + 点选审查（Click-to-Inspect）：**
  - Daemon `preview-bridge` 模块（回环 HTTP + WebSocket/HMR 代理、桥接会话注册表、HTML 脚本注入）。
  - 页面内悬停高亮、元素选择器与 `postMessage` 桥接脚本。
  - `WebPreviewPanel` 的 Inspect 开关与所属会话输入框插入。
- **阶段 2 — 运行时控制台与错误诊断：**
  - 捕获 `console.error`、`console.warn`、`window.onerror` 和 `unhandledrejection` 到 50 条环形缓冲区。
  - 工具栏错误角标、诊断浮层与一键发送到对话。
- **阶段 3 — 失败网络请求与当前路由显示（可选后续）：**
  - 轻量捕获失败的 `fetch` / `XMLHttpRequest`（状态码 >= 400 或网络失败，默认仅记录 URL、方法与状态码，不含请求/响应体）。
  - 通过 `navigation-changed` 在预览工具栏同步展示当前路由。

## 验证计划与验收标准

### 自动化测试

- **Daemon 单测**（`packages/cli/src/serve/preview-bridge.test.ts`）：
  - 拒绝非回环 URL、云元数据 IP、带凭据 URL 以及 daemon 自身端口（含全部回环别名）。
  - 验证 HTML 注入不影响非 HTML 资源（JS/CSS/JSON/图片），注入脚本同时被 `script-src` 与 `script-src-elem` 放行，`frame-ancestors` 被剥离，且 WebSocket 升级正常透传。
  - 验证空闲 TTL 回收（活跃使用中的 HMR 桥接不被回收）、含并发创建在内的 16 条上限、`DELETE` 立即撤销、上游 cookie 隔离，以及进行中上游请求的取消。
  - 暂未覆盖：daemon 关闭时清理全部剩余桥接。
- **Web Shell 单测**（`packages/web-shell/client/components/preview/`）：
  - 拒绝错误 `origin`、错误 `source`、错误 `nonce` 以及载荷不符合声明结构的 `postMessage` 消息。
  - 验证 Inspect 开关生命周期（工具栏开启、宿主或页面内 Esc 取消、被预览页面永远无法自行开启）、点选元素到输入框回调路由、50 条诊断上限，以及 Desktop 下对直连预览 origin 调用 `set_web_preview_origin`。
  - 暂未覆盖：在真实 Desktop 运行时下对代理 origin 的注册（CI 无 Tauri 运行时；两种 URL 由同一 effect 产生）。
- **浏览器 E2E 测试**（规划中，本次改动不含）：
  - 启动真实本地 Vite/HTTP 开发服务器（含 HMR 与主动触发的运行时错误）。
  - 验证开启 Inspect 后悬停高亮并点选元素，输入框收到准确的 selector 与边界框。
  - 验证 `console.error` / 未捕获异常会使角标递增，并可一键带入输入框。
  - 验证恶意重定向与跨域 `postMessage` 伪造均被拦截。

### 验收标准

- 用户在 `qwen serve` Web Shell 和 Qwen Code Desktop 中均可打开 `http://localhost:<port>`，点击 **Inspect** 选中元素并直接向 agent 提问，无需配置外部 Chrome。
- 开启预览桥接后，Vite HMR 保持正常工作。
- 未开启 Inspect 时无任何代理开销，现有直连 iframe 行为不变。
- 所有安全不变量（回环 SSRF 校验、桥接来源与 cookie 隔离、nonce/origin 校验的 `postMessage`、拒绝 daemon 端口、16 条桥接上限）均有单元测试固定。

## 已确认的设计决策

1. **回环 URL 的默认模式：** 仅在用户点击 **Inspect** 或 **诊断** 时懒启动代理桥接——默认零开销，保持现有直连 iframe 行为完全不变。
2. **隔离代理来源形态：** 每个桥接独立监听 `127.0.0.1:0` 并通过 `http://localhost:<proxyPort>` 访问——在 macOS、Linux、Windows 上均不依赖 `*.localhost` DNS，同时与 `http://127.0.0.1:<daemonPort>` 严格隔离。
3. **输入框载荷展示形式：** 通过 `editorRef.current?.insertText(...)` 向所属会话的输入框插入紧凑、可直接编辑的结构化上下文片段并自动聚焦。
4. **上游目标白名单：** 阶段 1–2 严格仅允许回环目标（`localhost`、`127.*`、`[::1]`），确保 SSRF 防护边界严密。

## 后续工作

- 阶段 3 可选跟进：轻量捕获失败的 `fetch` / `XMLHttpRequest`（仅 URL + 方法 + 状态码），以及按需评估需用户显式确认的私网局域网开发服支持。
