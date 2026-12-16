# Web Shell 前端与 Daemon 版本失配刷新提示

[English](2026-12-16-web-shell-client-version-reload-prompt.md) | [简体中文](2026-12-16-web-shell-client-version-reload-prompt.zh-CN.md)

## 状态

已提案 / 已在 `feat/web-shell-client-version-banner` 实现（2026-12-16）。

## 问题背景

当 `qwen serve` daemon 原地升级（例如 `0.30.2` -> `0.30.3`）并重启时，只有点击了 `UpdateControl` 中**更新**按钮的那一个浏览器标签页会自动执行页面刷新。其他早已打开的浏览器标签页，以及后台常驻的移动端主屏幕 PWA，内存里仍在运行升级前的旧版 JavaScript 产物。

由于侧栏版本号直接展示从新 daemon 拉取的 `capabilities.qwenCodeVersion`，这些旧页面会在界面上显示新版本号，实际上却继续执行旧前端逻辑。用户因此可能反复踩中新版已修复的前端缺陷（例如 `0.30.3` 之前工作区建会话的 `modelServiceId` 守卫报错），却误以为自己已经运行在新版上。

## 现状

- `vite.config.ts` 已在构建期从 `packages/web-shell/package.json` 注入 `__WEB_SHELL_VERSION__`，但运行时仅用于 `sw.js` 缓存命名与旧版导出链接。
- `UpdateControl` 每 60 秒轮询一次 `GET /daemon/update`，但仅在 `restarting !== null`（即本标签页发起重启）时才重载页面；其他标签页的空闲轮询会忽略 `currentVersion` 变化。
- `DaemonWorkspaceProvider` 监听 `visibilitychange` 时，仅在连接态为 `unavailable` 或 `auth-required` 时触发 `availability.check(true)`。后台标签页或被系统挂起的 iOS PWA 如果错过了几秒钟的重启窗口，切回前台时不会重新拉取 `/capabilities`。

## 目标

1. 检测由同源 daemon 托管的 Web Shell 页面何时正在运行与服务端版本不一致的旧前端产物。
2. 展示紧凑、可关闭的刷新提示条，同时标明服务端新版与当前页面旧版，消除版本号认知错位。
3. 让后台标签页和移动端 PWA 在切回前台或现有空闲轮询周期内及时感知 daemon 升级，且不新增后台轮询定时器。
4. 在开发模式（`vite dev`）、单元测试、E2E/视觉测试低版本夹具、Tauri Desktop 客户端、跨源远程 daemon、库嵌入宿主与 Managed 模式下做到零误报。
5. 保障鉴权安全：当页面仅持有无法跨刷新保留的内存态 daemon token 时，不提供一键刷新按钮以免把用户刷成未登录态。

## 范围边界

- **范围内**：
  - 纯函数版本比较与失配检测逻辑（`client-version-mismatch.ts`）。
  - 顶部紧凑提示条（`ClientVersionBanner.tsx`）与 5 语组件专属文案（`client-version-messages.ts`）。
  - `DaemonWorkspaceProvider.tsx` 中切回前台时的节流条件 `GET /capabilities` 刷新。
  - `UpdateControl.tsx` 在空闲轮询发现 daemon 版本变化时的回调，并在 `WebShellSidebar.tsx` 接入。
- **范围外**：
  - 静默自动强制刷新（会打断未发送草稿、阅读或审批操作）。
  - 修改 daemon API 或 `/capabilities` 协议字段。
  - Desktop App（Tauri）原生更新流程。

## 方案设计

### 1. 适用性门禁

仅当以下条件全部满足时启用失配检测：

- `StandaloneContext` 为 `true`（由 daemon 托管的独立 HTML 壳，而非引入 `@qwen-code/web-shell` 库的第三方宿主）。
- `!isDesktopShell()`（非打包的 Tauri Desktop 外壳）。
- `!managedMode`（非 Managed Agent 模式）。
- `!developmentMode`（非 `vite dev` 开发模式；开发模式下两条检测轨都禁用）。
- `isPageOriginDaemon(baseUrl)` 为 `true`（刷新当前页面确实会从刚升级的同一 daemon 重新拉取静态资源，而不是跨源站点）。

### 2. 双轨失配检测

对符合条件的同源 daemon，`detectClientVersionMismatch` 基于归一化后的 `daemonVersion`（优先 `workspace.capabilities?.qwenCodeVersion`，回退 `connection.capabilities?.qwenCodeVersion`，忽略空串与 `unknown` 等占位值）执行两条检测轨：

1. **运行时漂移（`runtime_drift`）**：按 daemon origin 记录当前页面首次观察到的有效 daemon 版本（`baselineDaemonVersion`）。后续 capabilities 更新返回了不同的有效版本（升级或回滚），且构建期 `clientVersion` 尚未等于 `daemonVersion` 时，判定失配（`pageVersion = clientVersion ?? baselineDaemonVersion`），提示文案保持中性以同时覆盖升级与回滚。
2. **过期生产包（`stale_bundle`）**：读取 `__WEB_SHELL_VERSION__`。当 `daemonVersion` 与 `clientVersion` 均为合法 SemVer 2.0.0 且 `compareSemver(daemonVersion, clientVersion) > 0` 时，首次加载即判定失配（覆盖从旧缓存恢复或升级后打开旧包的场景）。E2E/预览测试中常用的低版本夹具（如 `0.0.0-e2e`、`0.24.4`、`0.29.9`）满足 `compareSemver <= 0`，不会误报。

### 3. 零新增定时器的版本感知

- **切回前台条件刷新**：在 `DaemonWorkspaceProvider.tsx` 中记录最近一次 `capabilities` 同步时间及页面是否进入过 `hidden`。当 `visibilitychange` 由 `hidden` 切回 `visible`、当前 `availability` 为 `available` 且距上次同步已满 `30_000 ms` 时，发起一次被动 `client.capabilities()`（已自带 `If-None-Match` / `304 Not Modified`）。显式 `refreshCapabilities` 在途时会跳过被动请求，且通过 generation 检查丢弃被取代的被动响应，保证显式刷新优先；被动刷新失败不会把工作区 `status` 改写为 `'error'`。
- **`UpdateControl` 空闲同步**：当 `UpdateControl` 未处于本页重启流程（`restarting === null`），且现有 60 秒 `daemonUpdateStatus()` 轮询看到 `currentVersion` 与已知版本不同时，按每个新版本触发一次可选回调 `onDaemonVersionChanged`，由 `WebShellSidebar` 接到 `workspace.refreshCapabilities()`。

### 4. 提示条 UI 与安全重载

`ClientVersionBanner` 挂载在 `App.tsx` 中 `DaemonConnectionBanner` 紧邻位置：

- `availability !== 'available'` 时隐藏，避免断联横幅与刷新提示叠加。
- 桌面端为单行紧凑条（`py-1.5 text-xs`），移动端自适应换行且操作按钮保持 `>= 44px`（`min-h-11 sm:min-h-7`）触控热区。
- 通过 `canReload = !(workspace?.token || getDaemonToken(baseUrl)) || hasReloadSurvivableDaemonToken()` 判定是否可安全刷新：可刷新时提供**刷新页面**按钮调用 `window.location.reload()`；若仅存在不可跨刷新存活的内存态 token，则隐藏刷新按钮并展示通过访问链接重新打开的简短提示。
- 关闭按钮（`×`）按 `(daemonOrigin, daemonVersion)` 维度记录忽略状态；若后续再次升级到更高版本，提示条会自动重新出现。
- 通过组件专属 `client-version-messages.ts` 完整覆盖 `en`、`zh-CN`、`zh-TW`、`ru`、`ar` 五种语言，不影响导出 transcript 包体积预算。

## 设计决策与权衡

- **组件专属消息模块而非扩展共享 `i18n.tsx`**：改动共享目录需同步加 transcript stub 以免拉高 `packages/web-templates` 导出 HTML 体积；使用 `satisfies Record<WebShellLanguage, ...>` 的独立模块可在编译期保证 5 语齐全且零导出包增量。
- **被动前台同步与 `refreshCapabilities()` 分离**：显式 `refreshCapabilities()` 失败时有意置 `status = 'error'`；被动切回前台同步保持只读更新，避免手机唤醒瞬时断网打断当前健康视图。
- **不做静默自动刷新**：避免丢失未发草稿或打断阅读与审批操作。

## 约束与风险

- 若本地开发构建重编重启 daemon 但未改变 `qwenCodeVersion` 字符串，基于版本号的检测不会触发。
- 在发布流程保持 `packages/web-shell/package.json` 与 `packages/cli/package.json` 版本同步的前提下，`stale_bundle` 可稳定捕获任何严格更高 SemVer 的升级。

## 验证计划

1. 单元测试（`vitest`）：
   - `client-version-mismatch.test.ts`：SemVer 比较（主版本与 prerelease）、占位串过滤、各项适用性门禁（含 `developmentMode`）、Track 1 升级与回滚、Track 2 过期包与 E2E 低版本夹具不误报、以及已匹配抑制。
   - `client-version-messages.test.ts`：5 语全覆盖与 `zh-TW` 禁用简体字门禁。
   - `ClientVersionBanner.test.tsx`：中英文渲染、刷新点击、内存态 token 降级文案、按版本忽略与二次升级复现、以及断联/Desktop/跨源/非独立宿主/Managed 隐藏。
   - `UpdateControl.test.tsx`：空闲轮询版本变化仅通知一次、主动重启期（即使轮询版本与渲染版本不同）不误触发、以及 `currentVersion` 追上后重置去重。
   - `capabilities-foreground-refresh.test.tsx`：`hidden -> visible` 30 秒节流刷新、仅 visible 事件不刷新、被动失败不污染状态、显式 `refreshCapabilities` 在途跳过被动并优先。
2. 构建、类型检查、ESLint 与 Prettier 验证。
3. 真实环境验证：构建 `packages/web-shell` 生产包并通过 `vite preview` + 真实无头 Chromium 模拟同源 daemon 从 `0.30.2` 升级到 `0.30.3`，验证桌面端与移动端（390px）提示条渲染、移动端按钮 `>= 44px` 渲染盒与点击刷新生效。

## 验收标准

- [ ] 已打开的同源 Web Shell 标签页在 daemon 升级并同步 capabilities 后（断联恢复、切回前台或 `UpdateControl` 空闲轮询）展示 `ClientVersionBanner`。
- [ ] 旧生产包在首次加载即连上严格更高版本的同源 daemon 时立即展示 `ClientVersionBanner`。
- [ ] `vite dev`、单元测试、E2E 低版本夹具、Desktop 外壳、跨源远程 daemon、库嵌入宿主与 Managed 模式下均不误报。
- [ ] 仅存在不可跨刷新存活的内存态 token 时不展示一键刷新按钮，改为重新打开提示。
- [ ] 5 种语言（`en`、`zh-CN`、`zh-TW`、`ru`、`ar`）文案齐全并通过单测校验。
