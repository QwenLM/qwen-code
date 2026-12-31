# Web Shell E2E Smoke 加速方案（`vite preview` + `@smoke` 分层裁剪）

[English](2026-12-25-webshell-e2e-speedup.md) | [简体中文](2026-12-25-webshell-e2e-speedup.zh-CN.md)

状态：已在 `perf/webshell-e2e-speedup` 分支本地实现（`.github/workflows/ci.yml` 开关接入待 PR #22402 合并后在后续变更中开启，避免工作流合并冲突）。

## 问题陈述

当前 CI 中的 `web-shell E2E Smoke` 车道以 4 个分片运行 `npm run test:e2e:smoke --workspace=packages/web-shell`，单分片耗时 30–55 分钟（每个 PR 约 160 runner-min）。主要瓶颈来自两方面叠加：

1. **开发服务器未打包开销（`vite dev`）**：尽管 `test_build` 已经产出了 `packages/web-shell/dist/`，但 `packages/web-shell/playwright.config.ts` 在每个分片上仍启动 `npm run dev`。每次页面导航都要加载数百个未打包 ESM 模块并触发按需 TypeScript/CSS 转译，同时 `global-setup.ts` 还要消耗最多 45 秒预热静态模块图。
2. **`@smoke` 标签膨胀**：267 个非视觉 Playwright spec 文件中有 209 个携带 `@smoke`（855 个语法级 `@smoke` `test()` 调用；按 `chromium`、`webkit`、`mobile-chromium`、`mobile-webkit` 四个项目加权合计 1,054 次执行）。大量包含 10–42 个细节边界用例的套件以及双引擎运行的移动端套件（同时在 `mobile-chromium` 与 `mobile-webkit` 上执行）阻塞了每个 PR，而未下沉到夜间全量回归车道（`npm run test:e2e`）。

## 目标与范围边界

### 目标

- 在 `packages/web-shell` 中提供可选的 `WEB_SHELL_E2E_USE_PREVIEW=1` 预览模式，使用 `vite preview` 直接复用预构建的 `dist/`，保持全部守护进程 / Managed Agent / WebSocket 代理路由等价，并对 `/e2e/*` HTML 测试夹具提供无感回退。
- 使 `bootRetryScenarios.ts` 与动态分块路由拦截同时兼容 `vite dev`（`/main.tsx`、`*.tsx`）与 `vite preview`（`/assets/index-*.js`、`*-<hash>.js`）。
- 将 `@smoke` 裁剪为清晰的 P0 门禁层级（缩减约 75% 执行量），确保每个主要用户交互面至少保留 1–2 个 P0 冒烟用例，完整保留 `web-shell.smoke.spec.ts` 与 `managed-tool-content.shadow.spec.ts`（`webkit` 项目必需），且不删除全量 E2E 中的任何测试用例。

### 非目标与范围边界

- 不修改 `.github/workflows/ci.yml`、`packages/web-shell/scripts/build-steps.mjs` 或 Vitest 单元测试（`packages/web-shell/client/**/*.test.{ts,tsx}`），这些文件归属其他并行轨道。
- 不将 `client/e2e/**/*.html` 测试夹具打入生产 `dist/` 产物或 npm 发布包。
- 不删除或禁用全量 `npm run test:e2e` 套件（`e2e.yml` 夜间 `web-shell-browser-regression`）中的任何用例。

## 方案设计

### 1. 预览模式契约（`WEB_SHELL_E2E_USE_PREVIEW=1`）

#### `packages/web-shell/vite.config.ts`

- 将 `server.proxy` 提取为 `sharedProxy`，并复用至 `preview` 配置：
  ```ts
  preview: {
    cors: false,
    headers: {
      'Referrer-Policy': 'no-referrer',
    },
    proxy: sharedProxy,
  }
  ```
  所有守护进程路由（`/health`、`/session`、`/events`、`/workspace`、`/daemon/status`、`/daemon/inbox`、`/brand`、`/file`、`/goals`、`/autofix-pr`、`/usage`、`/standalone`、`/live`、`/scheduled-tasks` 等）、Managed Agent Java 路由（`/api/agent/web-shell/v1`、`/v1/agents`）以及 WebSocket 升级路由（`/voice/stream`、`/terminal`、`^/acp/?$` 与带工作区前缀的 voice/ACP WS 路由）在 `vite preview` 下与 `vite dev` 完全一致。
- 在 `configurePreviewServer` 中保留现有的 `configureDevelopmentMiddleware`（CSP 响应头、`/settings` SPA 重写及单次 `probeDaemonTarget()`）。
- 仅在 `process.env['WEB_SHELL_E2E_USE_PREVIEW'] === '1'` 时，于 `configurePreviewServer` 中注册按需惰性 `/e2e/*` 夹具回退中间件（`createE2eHarnessPreviewMiddleware`）：
  - 生产 `dist/` 仅打包 `client/index.html` 与 `client/sw.js`，有意排除 29 个 `client/e2e/**/*.html` 测试夹具（供 `managed-tool-content.shadow.spec.ts`、`web-shell.smoke.spec.ts` 中的两条用例及若干组件夹具 spec 使用）。
  - 主应用导航（`/`、`/session/:id`、`/settings`）与构建产物（`/assets/*`、`/sw.js`、`/manifest.webmanifest`）始终由 `vite preview` 的静态 `dist/` 服务（`sirv`）直接响应，不触发任何开发态模块编译。
  - 仅当请求命中 `/e2e/*` 时，中间件才惰性创建并复用单个进程内 Vite 中间件模式开发服务器（`middlewareMode: true`、`hmr: { server: previewServer.httpServer }`、`watch: null`、`appType: 'mpa'`），按需转译 `/e2e/*`、Vite 虚拟/依赖路径（`/@vite/*`、`/@react-refresh`、`/@fs/*`、`/@id/*`、`/node_modules/*`）以及 `client/` 下的真实源文件（通过路径穿越校验和 `statSync(...).isFile()` 守卫，确保 `client/live/` 等目录不会遮蔽守护进程代理路由）。
  - 惰性开发服务器挂载于 `previewServer.httpServer.once('close', ...)` 以便预览服务关闭时自动释放。
  - 未设置 `WEB_SHELL_E2E_USE_PREVIEW` 时完全不注册该中间件，保持常规 `vite preview` 与 `vite-config.test.ts` 行为不变。

#### `packages/web-shell/playwright.config.ts` 与 `packages/web-shell/package.json`

- 在 `packages/web-shell/package.json` 中新增 `"preview": "vite preview"` 与 `"test:e2e:smoke:p0": "cross-env WEB_SHELL_E2E_USE_PREVIEW=1 playwright test --config playwright.config.ts --grep @smoke"`。
- 在 `playwright.config.ts` 中使用 `fileURLToPath(new URL('./dist/index.html', import.meta.url))` 解析 `dist/index.html`（不依赖 `process.cwd()`，确保 `scripts/tests/qwen-triage-workflow.test.js` 从仓库根目录导入配置时行为一致）。
- 当 `process.env['WEB_SHELL_E2E_USE_PREVIEW'] === '1'` 且 `dist/index.html` 存在时：
  - 将 `webServer.command` 设为 `npm run preview -- --host 127.0.0.1 --port ${port} --strictPort`（保证执行 `packages/web-shell` 本地锁定的 Vite 5，避免命中根目录提升的 Vite 7 或触发 `npx` 联网解析）。
  - 设置 `use.serviceWorkers: 'block'`：生产构建（`import.meta.env.PROD === true`）会注册 `client/sw.js`，其 `/assets/*-<hash>.*` 缓存优先策略在跨导航重载时可能绕过 Playwright `page.route` 拦截。
  - `client/e2e/utils/global-setup.ts` 面向 `vite preview` 时由于 `/main.tsx` 和 `/App.tsx` 返回 `text/html` 而非 `javascript`，会自动立即退出。
- 当未设置 `WEB_SHELL_E2E_USE_PREVIEW=1` 或 `dist/index.html` 不存在时，自动回退至 `npm run dev -- --host 127.0.0.1 --port ${port}`。
- 四个 Playwright 项目（`chromium`、`webkit`、`mobile-webkit`、`mobile-chromium`）及其 `testMatch`/`grep`/`devices` 契约全部保持不变。

#### 预览模式兼容的 E2E 路由拦截

- `packages/web-shell/client/e2e/utils/bootRetryScenarios.ts`：
  - 将写死的 `**/main.tsx` 与 `pathname === '/main.tsx'` 替换为 `resolveEntryModulePath(baseURL)`：每个 origin 仅通过回环 `node:http`/`node:https` 请求一次 `/`，从 HTML 中提取非 `/@*` 的 `<script type="module" src="...">` 路径（dev 下为 `/main.tsx`，preview 下为 `/assets/index-<hash>.js`）。
  - 在第 4 个场景（`a completed boot keeps the reload budget for later navigations`）中，为成功放行的入口模块响应补充 `cache-control: no-store`，避免预览模式下连续导航命中浏览器 HTTP 缓存而绕过路由计数。
- `packages/web-shell/client/e2e/web-shell.files.spec.ts`：
  - 将动态分块拦截器（`WorkspaceFileBrowser`、`PierreFilePreview`）更新为同时匹配 `*.tsx`（dev）与 `*-<hash>.js`（preview）。
- `packages/web-shell/client/e2e/generated-ui.retention.spec.ts`：
  - 将依赖源码文本替换 `**/main.tsx` 的 `shadowPortals` 用例移出 `@smoke`，并添加 `test.skip(process.env['WEB_SHELL_E2E_USE_PREVIEW'] === '1', ...)` 守卫，保证预览模式下的全量 E2E 也可通过。

### 2. `@smoke` 分层裁剪

我们将 PR 阻塞门禁（`@smoke`）与全量回归（`npm run test:e2e`）划分为三层：

1. **Tier 0（完全保留）**：
   - `web-shell.smoke.spec.ts`：36 条核心冒烟用例全部原样保留。
   - `managed-tool-content.shadow.spec.ts`：全部 2 处 `test()` 调用（含 `expanded` 循环共 3 条运行时用例）原样保留，保障 `webkit` 项目（`grep: /@smoke/`）非空且行为不变。
2. **Tier 1（核心用户面 P0 —— 每个交互面保留 1–3 条核心主路径/关键回归用例）**：
   - 将体量最大的桌面 spec 裁剪为 1–2 条无循环主路径 P0 用例（如 `web-shell.trajectory.spec.ts` 42→2、`web-shell.files.spec.ts` 40→2、`web-shell.message-deletion.spec.ts` 23→2、`web-shell.session-overview.spec.ts` 16→2、`web-shell.dictation-collapsed-review.spec.ts` 14→1、`web-shell.goals-multi-workspace.spec.ts` 13→2、`generated-ui.retention.spec.ts` 12→2、`web-shell.approval-mode-allowlist.spec.ts` 12→2、`web-shell.composer-task-chips.spec.ts` 12→2、`web-shell.managed-progress.spec.ts` 10→2、`web-shell.scheduled-task-delivery.spec.ts` 10→1、`web-shell.standalone.spec.ts` 10→2、`web-shell.table-fullscreen.spec.ts` 10→2）。
   - 将体量最大的移动端 spec（每条都在 `mobile-chromium` 与 `mobile-webkit` 上双倍执行）裁剪为 1–3 条核心触控/布局 P0 用例（如 `web-shell.composer.mobile.spec.ts` 39→3、`web-shell.followup.mobile.spec.ts` 29→2、`web-shell.touch-caret-issue-17918.mobile.spec.ts` 13→1、`web-shell.composer-host.mobile.spec.ts` 9→1、`web-shell.session-overview.mobile.spec.ts` 9→1、`web-shell.composer-default-collapsed.mobile.spec.ts` 7→1、`web-shell.table-landscape.mobile.spec.ts` 7→1）。
   - `bootRetryScenarios.ts` 从 9 条精简为 3 条核心 P0 契约场景（单次中止重载、中止风暴退避阶梯、重载预算上限），桌面 `web-shell.boot-retry.spec.ts` 保留 4 条（3 共享 + standalone），移动端 `web-shell.boot-retry.mobile.spec.ts` 保留 3 条。
3. **Tier 2（仅全量 E2E —— 局部细节回归、重复子 spec、移动端真守护进程启动与多维循环矩阵）**：
   - 在父级交互面已有 Tier 0/1 `@smoke` 覆盖的前提下，移出 `@smoke`（如 `web-shell.parent-message-marker.spec.ts`、`web-shell.dictation-collapsed-boundary.spec.ts`、`web-shell.dictation-draft-boundary.spec.ts`、`web-shell.token-usage.spec.ts`、`web-shell.touch-input-font.mobile.spec.ts`、`hooks-management.real-daemon.mobile.spec.ts`、`web-shell.sidebar-goal-markers.spec.ts`、`web-shell.plan-chip.spec.ts`、`web-shell.event-inbox-{batch,pr,recovery,s5}.spec.ts`、`web-shell.session-supervisor.{model,presentation}.spec.ts`）。
   - 所有移出 `@smoke` 的用例均完整保留在全量 `npm run test:e2e`（`e2e.yml` 夜间 `web-shell-browser-regression`）中。

## 裁剪前后 `@smoke` 精确统计

以下统计基于全部 267 个非视觉 `packages/web-shell/client/e2e/**/*.spec.ts` 静态扫描（含每个引入 spec 展开的 `bootRetryScenarios` 9→3 条场景，以及 `web-shell.dictation-draft-boundary.spec.ts` 中的 2 个三元标题分支）：

| 指标                                                   |  裁剪前（`origin/main`） | 裁剪后（`perf/webshell-e2e-speedup`） |                变化 |
| ------------------------------------------------------ | -----------------------: | ------------------------------------: | ------------------: |
| 非视觉 E2E spec 文件总数                               |                      267 |                                   267 | 0（未删除任何文件） |
| E2E `test()` 调用总数                                  |                    1,290 |                                 1,290 | 0（未删除任何用例） |
| 含 `@smoke` 的 spec 文件数                             | 209（桌面 162，移动 47） |              148（桌面 116，移动 32） |              -29.2% |
| 语法级 `@smoke` `test()` 调用数（未加权）              |                      855 |                                   204 |              -76.1% |
| `chromium` 项目 `@smoke` 调用数                        |                      658 |                                   167 |              -74.6% |
| `webkit` 项目（`managed-tool-content.shadow.spec.ts`） |        2（3 运行时用例） |                     2（3 运行时用例） |      原样保留（0%） |
| `mobile-chromium` 项目 `@smoke` 调用数                 |                      197 |                                    37 |              -81.2% |
| `mobile-webkit` 项目 `@smoke` 调用数                   |                      197 |                                    37 |              -81.2% |
| 项目加权 `@smoke` 执行总数（`chr + wk + mchr + mwk`）  |                    1,054 |                                   243 |              -76.9% |
| 核心 `web-shell.smoke.spec.ts` `@smoke` 调用数         |                       36 |                                    36 |      原样保留（0%） |
| `bootRetryScenarios.ts` `@smoke` 场景数                |                        9 |                                     3 |              -66.7% |

## 设计决策与依据

- **在预览模式下按需惰性挂载 `/e2e/*` 进程内开发中间件，而非将夹具打入 `dist/`**：避免测试夹具污染生产构建与 npm 发布包，免去 `test_build` 的二次 Rollup 构建成本，且只访问主应用的分片或用例零开发态开销。
- **使用 `npm run preview` 而非 `npx vite preview`**：`packages/web-shell` 锁定 Vite 5，而工作区根目录提升的是 Vite 7。通过包内 script 调用可确保始终解析本地 Vite 5，且在 CI 隔离 `netns` 中不会触发 `npx` 网络请求。
- **预览模式下设置 `serviceWorkers: 'block'`**：生产构建中 `client/pwa-registration.ts` 会注册 `sw.js`，屏蔽 Service Worker 可避免 `/assets/index-*.js` 缓存命中掩盖断网重载测试（`bootRetryScenarios.ts`）或绕过 `page.route`。
- **按交互面裁剪标签而非删除测试**：所有移出 `@smoke` 的用例继续由 `npm run test:e2e`（`e2e.yml`）守护，且每个主要桌面与移动端交互面在 PR 门禁上均至少保有 1–2 个 P0 冒烟验证。

## 约束、风险与缓解措施

- **风险**：后续新增 `@smoke` 用例可能直接拦截未打包的 `*.tsx` 路径（如 `**/main.tsx`），导致在 `WEB_SHELL_E2E_USE_PREVIEW=1` 下失败。
  - **缓解**：已审计全部现有 `.route()` 拦截点；`bootRetryScenarios.ts` 从 `index.html` 动态解析入口脚本，`web-shell.files.spec.ts` 同时兼容 `.tsx` 与 `-<hash>.js`，`generated-ui.retention.spec.ts` 的 `main.tsx` 源码补丁用例已移出 `@smoke` 并在预览模式下显式 `test.skip`。
- **风险**：`scripts/tests/qwen-triage-workflow.test.js` 会从仓库根目录直接导入 `packages/web-shell/playwright.config.ts` 并断言 `mobile-webkit` 保持 `testMatch: '**/*.mobile.spec.ts'` 与 `grep: /@smoke/`。
  - **缓解**：`previewDistEntry` 基于 `import.meta.url` 解析（不依赖 `process.cwd()`），且 4 个项目定义全部保持不变。
- **风险**：惰性夹具中间件可能将 `client/live/` 或 `client/extensions/` 等目录误判为源文件，从而遮蔽守护进程代理。
  - **缓解**：`isExistingClientSourceFile` 使用 `statSync(candidate).isFile()` 叠加路径穿越校验与静态排除集合（`/`、`/index.html`、`/sw.js`、`/main.tsx`、`/manifest.webmanifest`、`/api/*`、`/v1/agents*`）。带哈希的生产构建产物（`dist/assets/index-<hash>.js`）与 `client/public/assets/*` 在 `client/assets/` 下并不存在，因此仍由 `sirv(dist/)` 直接响应；而在 `harnessActive` 为真后，`/e2e/*` 夹具按模块导入的源码资源（如 `client/assets/icons/*.svg`、`client/assets/artifacts/*.svg`）可由 `devServer.middlewares` 正常转译并返回。

## 验证计划与验收标准

- 对所有修改的 `.ts` 文件（`vite.config.ts`、`playwright.config.ts`、`bootRetryScenarios.ts`、`web-shell.files.spec.ts`、`generated-ui.retention.spec.ts` 及全部裁剪后的 spec）执行静态语法与 TypeScript 解析检查。
- 对全部改动文件运行 Prettier 格式校验（`prettier --check`）。
- 通过纯 Node 检查验证 `parseEntryModulePath`（含 `/@vite/client` 的 dev HTML 与 `/assets/index-<hash>.js` 的 preview HTML）、`playwright.config.ts` 预览模式开关逻辑、`vite.config.ts` 的 `preview.proxy === server.proxy`，以及全部 4 个 Playwright 项目（`chromium`、`webkit`、`mobile-chromium`、`mobile-webkit`）的 `@smoke` 非空覆盖。
- 后续 CI 验证（待 PR #22402 合并并接入 `.github/workflows/ci.yml` 后）：分片执行 `WEB_SHELL_E2E_USE_PREVIEW=1 npm run test:e2e:smoke --workspace=packages/web-shell`，确认全部 4 个项目通过并达成预期耗时下降。
