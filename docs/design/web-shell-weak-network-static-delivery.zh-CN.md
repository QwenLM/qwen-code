# Web Shell 弱网静态资产交付与 Boot Watchdog 优化（切片 S1）

[English](web-shell-weak-network-static-delivery.md) | [简体中文](web-shell-weak-network-static-delivery.zh-CN.md)

## 状态

- **日期**：2026-12-21
- **状态**：已随 PR [#21605](https://github.com/QwenLM/qwen-code/pull/21605) 合入 `main`（`8e968fed7d5a`）。
- **已实现**：构建期 Brotli/Gzip 预压缩插件（`packages/web-shell/static-compression-build.ts` 并接入 `packages/web-shell/vite.config.ts`）、`scripts/copy_bundle_assets.js` 随包复制根文件 `.br`/`.gz` 伴随产物、`scripts/prepare-package.js` 在 `--host-runtime` 桌面运行时打包中裁剪 `.br` 仅保留 `.gz` + 原文以稳居 180 MiB host-runtime 上限之下、`packages/serve/src/web-shell-static.ts` 中的 RFC 9110 静态内容协商、以及 `packages/web-shell/client/index.html` 中的两阶段慢网/离线 Boot Watchdog。
- **已验证**：单元测试（`packages/web-shell`：8 个套件 / 217 条用例；`packages/cli`：5 个套件 / 331 条用例；`scripts/tests/package-assets.test.js`）、双包生产构建、`node scripts/copy_bundle_assets.js` 产出的 `dist/web-shell/` 伴随文件逐字节核对、TypeScript 类型检查、`oxlint`/`eslint`/`prettier`、`verify-publish-artifacts.mjs`、隔离真实 daemon 上的 `curl` 线上传输字节与条件请求校验，以及真实 Chromium CDP 弱网限速下的前后双臂 A/B 对比验证。

## 问题陈述

在带宽受限、高延迟或移动弱网环境下（例如 100–250 KiB/s、300–400 ms RTT），Web Shell 往往在 React 完成挂载前即报错退出：

1. **首屏 9.28 MiB 明文传输**：生产入口静态产物（`assets/index-*.js` 约 `8,662,144 B` + `assets/index-*.css` 约 `1,071,762 B`，合计 `9,733,906 B`）以未压缩明文直接传输。在 `200 KiB/s` 带宽下仅下载主 bundle 就需约 48.5 秒；此外，渲染阻塞的 `1.02 MiB` CSS 样式表会阻塞 HTML 解析与内联 `<script>` 执行长达约 11.3 秒，连 Boot Watchdog 自身都要延迟 11 秒多才能启动。
2. **15 秒终端性 Watchdog 误杀引发刷新死循环**：此前 `packages/web-shell/client/index.html` 在 `15000 ms` 未完成挂载时会无条件弹出终端性失败面板（`[data-boot-fallback]`），即便期间没有任何资源或脚本错误、主 bundle 仍在正常下载中。用户看到「Web Shell 加载失败 / failed to load」并点击「重新加载 / Reload」后会直接中止正在进行的传输、重新开始下一轮 48 秒下载，陷入「加载失败 → 刷新 → 再次失败」死循环。

## 现状

在本切片之前（基线 `a4cd82606bdb`）：

- 在 `packages/cli/src/serve/server.ts` 中，`mountWebShellAssets(...)`（第 2688 行）挂载在 `app.use(gzipJsonResponses())`（第 2916 行）**之前**；且 `packages/cli/src/serve/gzip-response.ts` 中的 `gzipJsonResponses()` 明确仅压缩 `application/json` 响应，对 JS/CSS/HTML 静态资产完全不生效。
- `mountWebShellAssets` 通过原生 `express.static(...)` 服务 `/assets/*`，并通过 `res.sendFile(...)`（或 `managedApp` 下的 `readFile` + 字符串替换）服务 `/`、`/index.html`、`WEB_SHELL_PAGE_PATHS`、`/session/:id`、`/sw.js` 和 `/manifest.webmanifest`。这些路由均不做 `Accept-Encoding` 协商、不返回 `Content-Encoding`，也不发送 `Vary: Accept-Encoding`。
- `packages/web-shell/vite.config.ts` 在 `packages/web-shell/dist/` 下仅输出未压缩的 `.js`、`.css`、`.html`、`.svg`、`.json`、`.webmanifest` 与 `.wasm` 原始文件。
- `packages/web-shell/client/index.html` 中的内联 ES5 watchdog 在 `GRACE_MS = 15000` 到达时直接渲染 `[data-boot-fallback]` 并立即卸载，且挂载判据仅为 `r.firstElementChild && !r.firstElementChild.hasAttribute('data-boot-fallback')`。

## 目标与非目标

### 目标

- 通过构建期 Brotli（`.br`）与 Gzip（`.gz`）预压缩将首屏静态资源线上传输体积降低约 70–76%，且不为 `qwen serve` 增加运行时压缩 CPU 开销。
- 在 `mountWebShellAssets` 与 `mountWebShellSpaFallback` 中实现严格遵循 RFC 9110 §12.5.3 的 `Accept-Encoding` 内容协商、按编码区分的弱 `ETag`、完整保留原始 `Content-Type` / `Vary` / `Cache-Control` 与安全头、完整支持 `304` 与 `HEAD`、`Range` 请求透传 identity，以及路径穿越与符号链接防护。
- 在 `managedApp` 模式下继续保留 `<meta name="qwen-managed-app" content="true">` 动态注入语义，同时提供内存缓存的 Brotli/Gzip 压缩响应。
- 在无错误的纯慢网/离线场景下，将 15 秒时的终端性「加载失败」替换为温和的非终端慢加载或离线提示，保持 watchdog 持续生效直至 React 真实挂载或 60 秒硬超时升级。

### 非目标

- 运行期 SSE/WebSocket 断线重连、心跳 watchdog 或连接横幅改造（由独立切片 S2 在 `packages/sdk-typescript/**` 与 `packages/web-shell/client/daemon/**` 内实现）。
- 对未压缩主 JS/CSS bundle 本身做代码拆包或瘦身。

## 方案设计

### 1. 构建期静态资产预压缩

- 新增 `packages/web-shell/static-compression-build.ts`，导出 `staticCompression()`、`compressStaticAssets()`、`isCompressibleAssetPath()`、`COMPRESSIBLE_EXTENSIONS`、`COMPANION_SUFFIXES`（`{ br: '.br', gzip: '.gz' }`）、`MIN_COMPRESS_BYTES = 1024` 与 `DEFAULT_BROTLI_QUALITY = 6`。
- 仅在 `packages/web-shell/vite.config.ts` 的 `command === 'build'` 分支接入 `staticCompression()`（且插件同时声明 `apply: 'build'` 并校验 `config.build.write !== false`），对 Vite dev server、preview 及 `vite.lib.config.ts` 库构建零影响。
- 在 `closeBundle()` 中使用 `readdir(..., { withFileTypes: true })` 递归遍历 `dist/`（跳过符号链接与非普通文件），使用 Node 内置 `node:zlib` 压缩满足白名单后缀（`.js`、`.mjs`、`.css`、`.html`、`.svg`、`.json`、`.webmanifest`、`.wasm`）且 `>= 1024` 字节的产物：
  - Brotli：`BROTLI_PARAM_QUALITY = 6`、`BROTLI_PARAM_SIZE_HINT = raw.byteLength`，文本后缀使用 `BROTLI_MODE_TEXT`，`.wasm` 使用 `BROTLI_MODE_GENERIC`。
  - Gzip：`Z_BEST_COMPRESSION`（level 9）。
  - 使用有界并发 worker 池（`min(8, max(2, availableParallelism()))`）控制内存与 libuv 线程池压力。
  - 仅在压缩结果字节数严格小于原始文件时才写出 `.br` / `.gz` 伴随文件，杜绝负压缩。
- 更新 `scripts/copy_bundle_assets.js`：将 Web Shell 根资产（`index.html`、`manifest.webmanifest`、`sw.js`）复制到 `dist/web-shell/` 时，若同目录存在 `.br`/`.gz` 伴随文件则一并复制，与递归复制的 `dist/web-shell/assets/` 保持一致（原文件缺失时跳过孤立伴随文件）。

### 2. 服务端静态资产预压缩内容协商

- 在 `packages/serve/src/web-shell-static.ts` 中新增并集成：
  - `negotiateStaticEncoding(headerValue)` / `preferredStaticEncodings(headerValue)`：严格按 RFC 9110 §12.5.3 解析 `Accept-Encoding`，支持大小写不敏感、合法 quality 值（`0`–`1`，含 §12.4.2 尾点写法如 `q=0.` 与 `q=1.`）、显式拒绝（`q=0`、`q=0.0`、`q=0.`、`q="0"`）、同一 token 重复 `q` 参数拒收、`*` 通配符不覆盖显式 `q=0` 拒绝、显式 `identity` 权重与 `identityAllowed` 追踪，以及同权重下 `br` > `gzip` 排序。`preferredStaticEncodings(headerValue)` 仅为返回 `.encodings` 的便捷包装，供调用方和测试使用；实际服务路径直接调用 `negotiateStaticEncoding`。
  - 安全路径与伴随文件解析（`resolveAssetRelativePath` + `isPathInside` + `lstat`/`realpath`）：
    - 保留 `express.static` 对裸 `/assets` 的 `301` → `/assets/` 重定向，同时 `/assets/` 仍回落至 `404`。
    - 直接请求 `.br` 或 `.gz`（不区分大小写）、dotfile 路径段、空字节、反斜杠、`..` 穿越与非法 percent-encoding 一律返回 `404`。
    - 仅在通过路径校验且**原始静态文件确实存在于 `realpath(rootDir)` 内**时才探测伴随文件，孤立的 `.br`/`.gz` 文件绝不会暴露。
    - 通过 `lstat` 拒绝符号链接伴随文件，并用 `realpath` 复核原文件与伴随文件均严格位于 `realpath(rootDir)` 内部。
  - 覆盖 `/assets/*`、`/sw.js`、`/manifest.webmanifest`、`/`、`/index.html`、`WEB_SHELL_PAGE_PATHS`、`/session/:id` 与 SPA fallback 的响应语义：
    - 对所有支持协商的资源一律设置 `Vary: Accept-Encoding`（无论本次返回 `br`、`gzip`、`identity` 还是 `406`）。
    - 当 `identity` 被显式拒绝（`identity;q=0` 或 `*;q=0`）且无可用压缩表示时返回 `406 Not Acceptable`（携带 `Vary: Accept-Encoding`）。
    - 压缩响应保留原始资源的 `Content-Type`（通过 `res.type(path.extname(filePath))` 或路由声明的 PWA MIME）、`Cache-Control` 与全部安全头。
    - 为不同编码表示生成独立弱 ETag（`W/"<size-hex>-<mtime-hex>-br"`、`W/"<size-hex>-<mtime-hex>-gzip"`，identity 无后缀），避免 identity validator 误命中 `br`/`gzip` 的 `If-None-Match`。
    - 通过 `res.sendFile(...)` 统一流式发送并原生支持 `304` 与 `HEAD`；仅在存在 `req.headers.range` **且无** `req.headers['if-range']` 时跳过预压缩、以 identity 保持普通 `206 Partial Content` 字节偏移；任何存在的 `If-Range`（匹配或不匹配、弱或强、HTTP-date、空串或畸形）均与托管 HTML 一致 fail-closed（`acceptRanges: false`），返回完整协商表示（可接受时 `200` 带 `Content-Encoding`）。
    - 若伴随文件发送出错且响应头尚未发送，先清除 `Content-Encoding`、`ETag` 与 `Cache-Control`，并在 `ENOENT` 竞态下自动回退发送原始文件（若客户端拒绝 `identity` 则返回 `406`）。
  - `managedApp === true` 动态 HTML 分支：按源 `index.html` 全文内容作为缓存键，在内存中缓存注入 `<meta name="qwen-managed-app" content="true">` 后的原始 Buffer 及其 Brotli/Gzip Buffer，配独立编码弱 ETag（`W/"<sha256-16>-br|gzip"`）、`Vary: Accept-Encoding`、`304`、`HEAD`、无可用表示且拒绝 `identity` 时的 `406`，以及 `Range` 跳过压缩（先判 `req.fresh` → `304`，因仅提供弱 ETag 按 RFC 9110 §13.1.5 遇 `If-Range` 忽略 Range 返回 `200` 全文，有效单段 Range 返回 `206`，越界 Range 返回 `416`——静态 `index.html` 则沿用 `sendFile` 基线错误回调映射为 `500`），绝不误发静态 `index.html.br`。

### 3. 慢网友好 Boot Watchdog

- 保持 `packages/web-shell/client/index.html` 内联脚本为纯 ES5、零依赖，`#root` 在下发 HTML 中严格为空，并复用现有主题 CSS 变量（`--web-shell-canvas`、`--web-shell-boot-text`、`--web-shell-text`、`--web-shell-boot-border`、`--web-shell-boot-button`）。
- 真实资源加载失败（`<script src>` 或非 favicon 的 `<link href>` 触发 error）、不支持的浏览器以及 15 秒前已捕获运行时异常或 `unhandledrejection`（`errors.length > 0`）仍维持既有终端失败面板（`[data-boot-fallback]`）行为。
- 当 `GRACE_MS = 15000` 到达且 `errors.length === 0` 时：
  - 置位 `graceElapsed = true`。此后若在尚未挂载期间收到运行时异常或 `unhandledrejection`，立即切换为 `[data-boot-fallback]` 展示已捕获错误，不再遮挡至 60 秒硬超时（同时保留前 15 秒的错误收集行为）。
  - 若 `navigator.onLine === false`，渲染非终端双语离线提示（`[data-boot-slow="offline"]`）及重新加载按钮。
  - 否则渲染非终端双语慢加载提示（`[data-boot-slow="slow"]`）及重新加载按钮。
  - 注册 `window` 的 `online`/`offline` 监听器：仅当当前处于 `offline` 提示态时，网络恢复触发 `online` 后切换为 `[data-boot-slow="online-recovered"]`；若再次断网则切回 `offline`。
  - 保持 watchdog 不卸载，继续安排 `HARD_TIMEOUT_MS = 60000` 硬超时（剩余 `45000 ms`）。
- 更新 `appMounted()` 遍历 `#root` 全部子元素，仅当存在既非 `[data-boot-fallback]` 也非 `[data-boot-slow]` 的子节点时才视为已挂载。React 挂载后立即调用 `removeSlowNotice()` 清除慢加载提示并 `uninstall()` 清理全部定时器、`MutationObserver`、错误监听及 `online`/`offline` 监听；若 60 秒仍未挂载，则升级为终端 `[data-boot-fallback]` 面板（离线时展示离线专属指引）。

## 设计决策与理由

1. **为何构建期预压缩而非运行时压缩**：`packages/web-shell/dist/` 属于不可变构建产物。若在请求期实时对 `8.26 MiB` JS 做 Brotli 压缩，每次请求都会消耗数十至数百毫秒事件循环/线程池 CPU，并增加流式传输与 ETag 维护复杂度。在 `vite build` 阶段以 quality 6 一次性预压缩，运行期零压缩 CPU、具备精确 `Content-Length` 且可直接走 `sendFile` 零拷贝流式发送。
2. **为何按编码区分弱 `ETag`（`-br` / `-gzip` 后缀）**：RFC 9110 §8.8.3.3 要求同一资源的不同表示拥有不同的 entity-tag。在伴随文件的 `W/"<size>-<mtime>"` 上附加 `-br` / `-gzip` 后缀，可保证客户端持 identity ETag 切换到 `Accept-Encoding: br`（或在 `br`/`gzip` 间切换）时不会误命中 `304`。
3. **为何采用 15 秒软提示 / 60 秒硬超时**：完全取消超时会在代理假死时退回永久白屏，而直接把硬超时拉长到 60 秒又会让用户面对一分钟无反馈黑屏。15 秒给出非终端双语进度提示既能消除焦躁与破坏性“刷新死循环”，又在 60 秒保留兜底诊断面板。
4. **为何 `appMounted()` 必须排除 `[data-boot-slow]`**：往 `#root` 插入 `[data-boot-slow]` 会触发 watchdog 自身的 `MutationObserver`。如果 `appMounted()` 只排除了 `[data-boot-fallback]`，渲染慢加载提示本身就会被误判为“应用已挂载”，导致 watchdog 提前卸载并丢失 60 秒硬超时及后续资源报错监控。同时遍历全部子节点也保证了即使挂载方以 `appendChild` 而非清空 `#root` 方式挂载，也能第一时间识别并清掉慢加载节点。

## 约束与风险

- **构建耗时**：对 `packages/web-shell/dist/` 下 399 个符合条件的产物并发执行 Brotli q6 + Gzip level 9（最多 8 并发 worker）仅在约 2.7 分钟的 `web-shell` 生产构建中增加数秒；dev server 启动零影响（仅 `command === 'build'` 挂载）。
- **磁盘与发布包体占用**：`packages/web-shell/dist/assets/` 下新增 `.br`（`7.38 MiB`）+ `.gz`（`8.34 MiB`）伴随文件合计约 `15.7 MiB`，会随 `dist/web-shell/` 进入 npm CLI 分发包（原生工具已拆入可选平台包）。对于桌面端 `--host-runtime` 打包（`scripts/prepare-package.js` 中 `npmDistribution: false`，需在 `dist/vendor` 保留跨平台原生二进制），`prepare-package.js` 会裁剪 `dist/web-shell/**/*.br`、保留 `.gz` 与原文件，在 180 MiB host-runtime 解包上限下释放约 `7.4 MiB` 余量，同时保证本机 localhost 与局域网纯 HTTP 客户端均可命中预压缩。`@qwen-code/web-shell` 独立 npm 库包的 `package.json` `files` 仅含 `NOTICES.txt`、`dist/*.js` 和 `dist/types`，且 `vite.lib.config.ts` 不加载 `staticCompression()`，发布面零污染。
- **`Vary`、缓存与 `Range`**：所有支持协商的资源一律返回 `Vary: Accept-Encoding`（含 `identity`），防止共享缓存跨编码串用；不带 `If-Range` 的普通 `Range` 请求绕过预压缩以保证 `206 Partial Content` 字节区间与原始文件一致；任何存在的 `If-Range`（匹配或不匹配、弱或强、HTTP-date、空串或畸形）均与托管 HTML 一致 fail-closed（`acceptRanges: false`），返回完整协商表示，而非切片或在拒绝 identity 时误返 `406`。
- **路径与符号链接安全**：直访 `.br`/`.gz`、dotfile、`..`、空字节与反斜杠一律返回 `404`；通过 `lstat` 拒绝伴随文件符号链接，并通过 `realpath` 校验原文件与伴随文件均不逃逸 `rootDir`。发送伴随文件失败时在写错误响应前清除 `Content-Encoding`、`ETag` 与 `Cache-Control`，避免 `500` 纯文本响应被误标为 `br` 或被缓存为 `immutable`。
- **`managedApp` 动态 HTML**：`managedApp` 依赖动态注入 `<meta name="qwen-managed-app" content="true">`，直接发送静态 `index.html.br` 会丢失该标记；按源 HTML 内容精确缓存压缩后 Buffer 既保证语义完整又支持文件热更新自动失效。

## 验证计划与验收标准

### 验收标准

1. `npm run build --workspace=@qwen-code/web-shell` 为所有 `>= 1024 B` 且压缩后严格更小的白名单文件生成 `.br` 与 `.gz` 伴随文件，跳过 `< 1024 B`、图片/字体、符号链接及库构建产物，并通过 `node packages/web-shell/scripts/verify-publish-artifacts.mjs`。
2. `mountWebShellAssets` 严格按 RFC 9110 协商 `br` > `gzip` > `identity`，保留原始 `Content-Type` / `Cache-Control` / 安全头，发送 `Vary: Accept-Encoding`，在 `200`/`304`/`HEAD` 下区分不同编码 `ETag`，仅在无 `If-Range` 的普通 `Range` 下透传 identity（任何存在的 `If-Range` 与托管 HTML 一致 fail-closed 返回完整协商表示），直访 `.br`/`.gz` 与路径/符号链接逃逸返回 `404`，`managedApp` 动态注入在压缩下完好保留。
3. 在真实弱网下，before 基线在第 15 秒触发终端 `[data-boot-fallback]` 失败面板；after 在同等带宽下于 15 秒内完成挂载，或在更慢弱网下于 15 秒仅展示 `[data-boot-slow="slow"]` 并在主 bundle 下载完成后自动挂载清除提示；离线场景于 15 秒展示 `[data-boot-slow="offline"]`，恢复在线后切至 `online-recovered` 并最终顺利挂载。

### 已验证结果（真实打包 daemon 与 Chromium A/B 实测）

**1. 真实 daemon `curl` 线上传输字节对比（before `a4cd82606bdb` vs after `add82a16955c`）**

| 路由                         |          Before (`AE: br`) | After (`AE: identity`) |           After (`AE: gzip`) |             After (`AE: br`) |       节省幅度（`br` 相对原文） |
| ---------------------------- | -------------------------: | ---------------------: | ---------------------------: | ---------------------------: | ------------------------------: |
| `/` (`index.html`)           |    `23,424 B` (`identity`) |             `28,988 B` |                    `9,655 B` |                    `9,054 B` |  `-68.8%`（较 before `-61.3%`） |
| `/assets/index-B0lMfNIt.js`  | `8,662,144 B` (`identity`) |          `8,662,144 B` |                `2,517,575 B` |                `2,197,792 B` |                        `-74.6%` |
| `/assets/index-BAs2JHhF.css` | `1,071,762 B` (`identity`) |          `1,071,762 B` |                  `168,862 B` |                  `147,963 B` |                        `-86.2%` |
| **首屏 JS + CSS 合计**       |          **`9,733,906 B`** |      **`9,733,906 B`** | **`2,686,437 B` (`-72.4%`)** | **`2,345,755 B` (`-75.9%`)** | **`-75.9%`（减少 `7.05 MiB`）** |
| `/sw.js`                     |     `2,261 B` (`identity`) |              `2,261 B` |                    `1,314 B` |                    `1,136 B` |                        `-49.8%` |

- 所有 `br` 与 `gzip` 线上传输体解压后的 SHA-256 均与对应 `identity` 逐字节一致。
- after 臂对 `/assets/index-B0lMfNIt.js` 的条件请求与安全校验：持 identity ETag 请求 `Accept-Encoding: br` 返回 `200`；持 `br` ETag 请求 `Accept-Encoding: br` 返回 `304`（`0 B` 响应体）；直访 `/assets/index-B0lMfNIt.js.br` 返回 `404`。

**2. 真实 Chromium CDP 弱网 A/B 验证（隔离真实 daemon）**

- **Before 臂（`a4cd82606bdb`，`200 KiB/s`，`350 ms` RTT）**：未压缩 `1.02 MiB` CSS 阻塞 HTML 解析至 `11,256 ms`；15 秒 watchdog 在 `26,305 ms` 触发终端 `[data-boot-fallback]`（「Web Shell 加载失败 / failed to load」），此时 `8.26 MiB` JS 仍在下载中（完整下载耗时约 48.5 秒）。
- **After 臂（`add82a16955c`，同等 `200 KiB/s`，`350 ms` RTT）**：协商下发 Brotli JS（`2,197,792 B`）与 CSS（`147,963 B`），在 **`13,261 ms`** 即完整挂载出 React Web Shell，全程未触发 watchdog。
- **After 臂（更慢 `110 KiB/s`，`350 ms` RTT）**：`18,763 ms` 展示温和提示 `[data-boot-slow="slow"]`（`[data-boot-fallback]` 计数为 `0`）；保持不刷新继续等待，`22,599 ms` React 真实挂载成功并自动移除 `[data-boot-slow]`。
- **After 臂（离线 → 恢复在线）**：主 JS 挂起期间施加 CDP `offline: true`，`15,429 ms` 展示双语离线提示 `[data-boot-slow="offline"]`；切回 `offline: false` 后立即切换为 `[data-boot-slow="online-recovered"]`；放行主 JS 后于 `16,853 ms` 顺利挂载出 Web Shell 且 `[data-boot-slow]` 彻底清除。

## 遗留问题与后续工作

- **运行期长连接弱网韧性（切片 S2）**：挂载后的 SSE/WebSocket 断线重连与状态呈现由独立切片 S2 负责。
