# Daemon（`qwen serve`）启动快速路径与预监听性能优化（切片 1A）

[English](2026-12-10-daemon-startup-fastpath-prelisten.md) | [简体中文](2026-12-10-daemon-startup-fastpath-prelisten.zh-CN.md)

**状态：** 已实现并在本地完成验证（2026-12-10）

## 问题背景与动机

`qwen serve` 设计了快速路径（`packages/cli/src/serve/fast-path.ts`）与延迟运行时启动模式（`deferRuntimeUntilFirstHealth: true`），目标是在加载完整运行时模块图之前快速完成端口监听并响应 `/health`。但在当前实现中存在五处预监听回归与缺口，严重削弱了这一设计收益：

1. **监听前无条件拉起 channel 运行时与 `@qwen-code/qwen-code-core` 根 barrel：**
   - 在调用 `server.listen()` 之前，`packages/cli/src/serve/run-qwen-serve.ts` 只要启用了 `deferRuntimeUntilFirstHealth`，就会无条件执行 `await loadChannelWebhookConfigRuntime()`（即便零 channel 配置也触发）。该动态导入会加载 `packages/cli/src/commands/channel/runtime.ts`，而后者顶层静态导入了 `@qwen-code/qwen-code-core` 根 barrel、`config/settings.ts` 与 `commands/extensions/utils.ts`。
   - 第二条预监听动态导入（`await import('./server/pr-watch-config.js')`）仅为了读取含 4 个枚举值的 `PR_TRANSITION_TYPES` 常量就静态拉进了 `packages/cli/src/serve/server/pr-watch-store.ts`，后者进一步静态导入 `packages/cli/src/commands/channel/pidfile.ts`，而 `pidfile.ts` 同样静态导入了 `@qwen-code/qwen-code-core` 根 barrel。
   - 由于两条边都经由动态 `import()` 触发，静态 fast-path bundle 闭包守卫未能拦截。在基线 `origin/main`（`0ab0c3743e0`）上，单工作区 `qwen serve` 在 `listen()` 之前就实际加载了 **314 个 chunk（13.95 MiB）**，其中包含 5.34 MiB 的 core 根 barrel chunk。
2. **多 `--workspace` 参数退回慢路径：**
   - 生产多工作区 Daemon 常传入多个 `--workspace`（例如 23 个工作区），而 `parseServeFastPathArgs()` 对重复出现的 `--workspace` 直接返回 `{ kind: 'fallback' }`，导致退回 yargs 慢路径、丢掉 `bootSettings` 与 `deferRuntimeUntilFirstHealth` 红利，在 `listen()` 前加载 **345 个 chunk（14.41 MiB）**。
3. **直接 `node dist/cli.js serve` 未启用 V8 compile cache：**
   - `packages/cli/src/cli.ts` 仅在进入 `./llm.js` 的慢路径前调用 `nodeModule.enableCompileCache?.()`，导致直接 `node dist/cli.js serve` 命中 fast-path 时全程未启用 Node 编译缓存。
4. **同步阻塞的 `git --version` 探测与重复的宿主能力探测：**
   - `packages/cli/src/serve/git-availability.ts` 通过同步阻塞的 `execFileSync('git', ['--version'])` 探测 `git`；同时 `run-qwen-serve.ts` 在 bootstrap 阶段探测了 `isNativeDirectoryPickerAvailable()`、`isLocalPathOpenAvailable()` 与 `isLocalTerminalAvailable()`，但未透传给 `createServeApp()`，导致 `server.ts` 构建运行时应用时重复扫描 `PATH` 与宿主状态。
5. **无 `/health` 探测时 `1,000 ms` 的保守干等：**
   - `FAST_PATH_RUNTIME_START_FALLBACK_MS` 在手动启动且无外部 `/health` 探活时，于 `listen()` 后干等整整 `1_000 ms` 才启动延迟运行时。

## 范围边界

### 范围内

- 确保启用 `deferRuntimeUntilFirstHealth` 到达 `listen()` 前不再加载 `@qwen-code/qwen-code-core` 根 barrel、`config/settings.ts`、`serve/server.ts` 与 `commands/channel/runtime.ts`，并补齐运行时回归守卫单测。
- 让 `fast-path` 支持多个 `--workspace` 参数，并保证与 `packages/cli/src/commands/serve.ts` 解析语义完全一致。
- 在 `packages/cli/src/cli.ts` 中将 V8 compile cache 提前到进入 `serve` 路由之前启用。
- 将 Daemon 生命周期内的 `git` 可用性探测改为非阻塞异步预热 + 进程内共享缓存，并将 bootstrap 阶段已探测的宿主能力透传复用到 `createServeApp()`。
- 将 `FAST_PATH_RUNTIME_START_FALLBACK_MS` 从 `1_000 ms` 收紧至 `500 ms`，同时保持 `FAST_PATH_RUNTIME_START_AFTER_HEALTH_MS`（`50 ms`）与所有既有延迟运行时测试契约不变。

### 范围外

- 监听之后的运行时初始化阶段（ACP bridge 启动、工作区恢复、会话扫描索引、MCP 池预热等）。
- 对剩余静态 `run-qwen-serve.ts` 预监听闭包（147 个 chunk / 4.29 MiB）做进一步拆分。
- 修改面向嵌入式调用方的公共 `ServeOptions['workspace']` 类型契约（仍保持 `string | undefined`）。

## 技术方案

### 1. 延迟加载 channel webhook 鉴权运行时并清除预监听 core 根 barrel 泄漏

- 将 `packages/cli/src/serve/deferred-channel-webhook-auth.ts` 中的 `createDeferredChannelWebhookAuth()` 改为接收 `loadRuntime: () => Promise<ChannelWebhookConfigRuntime>`，并返回异步鉴权函数 `(req, res) => Promise<boolean>`。
- 将 `loadChannelWebhookConfigRuntime()`（保留单飞 promise 缓存与失败自动清理）归位至 `deferred-channel-webhook-auth.ts`。
- 在 `createDelegatingServeApp()` 中，仅当延迟启动窗口内真正收到 `POST /channels/:channelName/webhooks/:source` 请求时才 `await` 该异步鉴权回调；非法 URL 路径段在调用 `loadRuntime()` 之前即直接返回 HTTP `401`。
- 将 `packages/cli/src/commands/channel/runtime.ts` 与 `packages/cli/src/commands/channel/pidfile.ts` 对 `@qwen-code/qwen-code-core` 根 barrel 的静态导入改为细粒度 subpath 导入（`@qwen-code/qwen-code-core/config/storage.js`、`@qwen-code/qwen-code-core/telemetry/daemon-tracing.js`、`@qwen-code/qwen-code-core/utils/process-liveness.js`），并从 `eslint.legacy-core-barrel-imports.mjs` 移除这两条 allowlist。
- 在 `commands/channel/runtime.ts` 中将 `../extensions/utils.js` 改为仅在 `loadChannelsFromExtensions()` 内按需动态 `import()`，避免 `loadChannelsConfig()` 拉起扩展管理器依赖树。
- 将 `PrTransitionType` 与 `PR_TRANSITION_TYPES` 直接定义在 `packages/cli/src/serve/server/pr-watch-config.ts` 并从 `packages/cli/src/serve/server/pr-watch-store.ts` 重导出，使预监听配置校验真正保持纯函数（零 I/O，不依赖 `pr-watch-store` 与 `pidfile`）。
- 在 `packages/cli/src/serve/fast-path.test.ts` 新增运行时回归守卫测试：通过 `vi.resetModules()` 与抛出异常的 `vi.doMock` 陷阱拦截 `@qwen-code/qwen-code-core`、`../config/settings.js`、`./server.js`、`../commands/channel/runtime.js`，验证 `runQwenServe()` 在 `deferRuntimeUntilFirstHealth: true` 下到达 `listen()` 并响应 `GET /health` 期间零违规导入。

### 2. `fast-path` 支持多 `--workspace` 参数

- 保持公共类型 `ServeOptions['workspace']` 不变，在 `packages/cli/src/serve/fast-path.ts` 内定义内部类型 `ServeFastPathOptions = Omit<ServeOptions, 'workspace'> & { workspace?: string | string[] }`。
- 在 `parseServeFastPathArgs()` 中按声明顺序累积 `--workspace`：单次出现保存为 `string`（兼容既有调用方与测试），出现两次及以上保存为 `string[]`（与 yargs 的 `array: true` 输出完全对齐）。
- 任意位置出现空串或纯空白值（`--workspace=`、`--workspace ''`、`--workspace '   '`）均返回 `{ kind: 'fallback' }`，保持与 yargs + `resolveWorkspaceInputs()` 一致的错误校验路径。
- 更新 `bootstrapServeFastPathEnvironment()`，使用 `primaryWorkspaceArg(workspace) ?? process.cwd()` 读取主工作区配置，与 `packages/cli/src/commands/serve.ts` 完全等价。

### 3. 提前启用 V8 compile cache、异步 `git` 探测、宿主探测复用与收紧 fallback 计时器

- **提前启用 compile cache（`packages/cli/src/cli.ts`）：** 在进入 `if (route === 'serve')` 之前，针对 `route === 'serve' || route === 'default'` 提前调用一次 `nodeModule.enableCompileCache?.()`，并移除 `import('./llm.js')` 前的重复调用。`version`、`help`、`mcp`、`memory`、`managed-runtime-worker`、`session-send-mcp` 不受本次改动影响（后续 Managed Runtime worker 瘦身会为 `managed-runtime-worker` 与 `managed-runtime-bootstrap-worker` 启用缓存，但不向工作区 Shell 发布）；完整保留 Node 原生 `NODE_DISABLE_COMPILE_CACHE` 与 `NODE_COMPILE_CACHE` 行为。
- **非阻塞 `git` 可用性探测（`packages/cli/src/serve/git-availability.ts`）：** 新增 `primeGitAvailability()` 与 `getGitAvailability()`，使用单飞异步 `execFile('git', ['--version'], { timeout: 3000, windowsHide: true })` 填充进程级共享缓存，供异步路径与同步兜底 `isGitAvailable()` 共用。在 `handleListening`（监听完成之后、对 T1 零阻塞）调用 `void primeGitAvailability()`；在异步的 bootstrap `/capabilities`、`/daemon/status` 以及 `buildRuntime()` 的 `Promise.all` 中 `await getGitAvailability()`，并通过 `ServeAppDeps.gitWorkspaceCloneAvailable` 透传给 `createServeApp()`。
- **宿主能力探测复用（`packages/cli/src/serve/run-qwen-serve.ts` 与 `server.ts`）：** 在 `runQwenServe()` 中将 `isNativeDirectoryPickerAvailable()`、`isLocalPathOpenAvailable()` 与 `isLocalTerminalAvailable()` 一次性探测并缓存为 `HostCapabilities` 对象，同时透传给 `createBootstrapServeApp()` 与 `createServeApp()`，避免重复扫描 `PATH`。
- **收紧 `FAST_PATH_RUNTIME_START_FALLBACK_MS`：** 由 `1_000 ms` 收紧为 `500 ms`，同时保持 `FAST_PATH_RUNTIME_START_AFTER_HEALTH_MS = 50 ms`。

## 设计决策与取舍

- **为何选择 `500 ms` 而非更短的 fallback 计时器：** 既有延迟运行时单测会在 `listen()` 后等待 `250 ms` 再断言 bootstrap `/capabilities` 未触发运行时，并要求随后 `/health` 命中 `50 ms` 的 health timer 而非 fallback timer。取 `500 ms` 既把无 `/health` 启动的干等时间减半（节省 500 ms），又在 250 ms 测试窗口之上保留 2x 裕量，避免 CI 高负载抖动引发 flake。
- **不在 `listen()` 时投机预取运行时 chunk：** 监听瞬间立即求值运行时模块图会与首次 `/health` 争抢主线程，破坏延迟启动隔离不变量。保留 `50 ms` 的 post-health 窗口可确保首次 `/health` 维持 25 ms 以内响应。
- **在异步路径 `await getGitAvailability()` 而非在未落定时暂返 `false`：** bootstrap 的 `/capabilities` 与 `/daemon/status` 原本就是异步路由，`await` 单飞中的异步探测既不阻塞事件循环与 `listen()`，又能彻底杜绝 `git_workspace_clone` 瞬时误报。
- **多工作区无 `/health` 场景下的 `listenToReadyMs` 权衡：** 修复前 23 工作区会退回 yargs 慢路径（`deferRuntimeUntilFirstHealth: false`），监听时立即构建运行时，代价是 `processToListenMs` 达 671–1,445 ms 且首次 `/health` 被阻塞至 260 ms；修复后 23 工作区命中 fast-path，`processToListenMs` 下降 47.5–62.0%，启动器探测 `/health` 场景下首次 `/health` 从 260.3 ms 降至 16.6 ms（且 `spawnToReadyMs` 也下降 15.1%）；仅在完全无 `/health` 探活的手动启动下会按设计等待 500 ms fallback 窗口。
- **满足 TS 文件行数棘轮：** 将三项宿主能力收敛为 `HostCapabilities` 对象并将 `loadChannelWebhookConfigRuntime()` 归位至 `deferred-channel-webhook-auth.ts` 后，`run-qwen-serve.ts` 为 12,343 行——恰好等于其 12,343 上限、零余量；`server.ts` 维持 4,992 行（低于上限 5,001）。棘轮判据是 `lines > ceiling`，因此再加一行即失败。下文第 2 轮改动重新腾出了余量。

## 约束与风险

- **TS 文件行数棘轮（`scripts/ts-file-size-ratchet.json`）：** `run-qwen-serve.ts`（上限 12,343）与 `server.ts`（上限 5,001）均受棘轮约束，且上限只降不升。首个受审 head 实测为 12,343（等于上限、零余量）与 4,992 行；第 2 轮改动并合入 `origin/main` 后为 12,321 与 4,988 行，全仓 0 违例。
- **快速路径 bundle 闭包守卫（`scripts/check-serve-fast-path-bundle.js`）：** `deferred-channel-webhook-auth.ts` 仅静态依赖轻量模块（`node:crypto`、`@qwen-code/channel-base`、`stdioHelpers.js`）并动态导入 `commands/channel/runtime.ts`，已在 `DEV=true npm run bundle` 下通过闭包检查。
- **Core subpath 迁移对单测 mock 的耦合：** 将 `channel/runtime.ts` 与 `channel/pidfile.ts` 迁出 core 根 barrel 后，同步更新了 `runtime.test.ts` 与 `pidfile.test.ts` 的 subpath mock；全部 37 个 channel 测试文件（803 条用例）均已运行通过。

## 验证计划与 A/B 实测结果

### 测量口径

- **对照臂：** 在独立临时 detached worktree 从同一 merge-base `origin/main`（`0ab0c3743e0`）完整编译打包产出 Base 臂，对比本分支编译打包产出的 New 臂；运行环境为 Node `v26.12.1`（`linux-x64`，32 vCPU）。
- **环境隔离：** 每次启动均执行 `node <arm>/dist/cli.js serve --port 0 --hostname 127.0.0.1 --no-web`，剥离所有 `QWEN_*` / `NODE_*` 环境变量，使用全新临时 `HOME`、`QWEN_HOME`、`TMPDIR` 与临时工作区目录，不干扰本机既有 daemon。
- **交错顺序：** 每个计时场景执行 **7 轮**，严格交替先后顺序（偶数轮 Base → New，奇数轮 New → Base）以消除操作系统页缓存预热偏差；通过轮询 `GET /daemon/status`（bootstrap 路由，不触发延迟启动）直至 `runtime.loading !== true` 记录就绪时刻。
- **监听前 chunk 统计：** 在独立轮次（不混入计时轮）通过 Node `module.register` `load()` 钩子记录，并在 stdout 输出 `qwen serve listening on ` 的精确瞬间截断统计。

### 监听前实际加载的 chunk 文件数与字节数（确定性指标）

| 场景             | Base（`0ab0c3743e0`）                | New（本分支）                      | 变化                                          |
| ---------------- | ------------------------------------ | ---------------------------------- | --------------------------------------------- |
| 1 `--workspace`  | 314 文件 / 14,631,235 B（13.95 MiB） | 147 文件 / 4,495,908 B（4.29 MiB） | **-167 文件（-53.2%）/ -9.67 MiB（-69.3%）**  |
| 23 `--workspace` | 345 文件 / 15,112,731 B（14.41 MiB） | 147 文件 / 4,495,908 B（4.29 MiB） | **-198 文件（-57.4%）/ -10.12 MiB（-70.3%）** |

### 启动耗时 A/B 对照（7 轮交错中位数）

| 场景                                  | 指标                              | Base（ms） | New（ms） |                                变化 |
| ------------------------------------- | --------------------------------- | ---------: | --------: | ----------------------------------: |
| `1-ws / cold-cache`                   | `processToListenMs`               |    1,019.0 |     520.0 |                          **-49.0%** |
| `1-ws / cold-cache`                   | `runQwenServeToListenMs`          |      644.0 |      90.0 |                          **-86.0%** |
| `1-ws / cold-cache`                   | `listenToReadyMs`（无 `/health`） |    1,646.8 |   1,505.3 |                           **-8.6%** |
| `1-ws / cold-cache`                   | `spawnToReadyMs`                  |    2,716.5 |   2,074.8 |                          **-23.6%** |
| `1-ws / warm-direct`                  | `processToListenMs`               |    1,068.0 |     354.0 |                          **-66.9%** |
| `1-ws / warm-direct`                  | `runQwenServeToListenMs`          |      679.0 |      70.0 |                          **-89.7%** |
| `1-ws / warm-direct`                  | `listenToReadyMs`（无 `/health`） |    1,727.9 |     960.7 |                          **-44.4%** |
| `1-ws / warm-direct`                  | `spawnToReadyMs`                  |    2,884.0 |   1,328.8 |                          **-53.9%** |
| `1-ws / warm-explicit-cache`          | `processToListenMs`               |      647.0 |     375.0 |                          **-42.0%** |
| `1-ws / warm-explicit-cache`          | `runQwenServeToListenMs`          |      399.0 |      75.0 |                          **-81.2%** |
| `1-ws / warm-explicit-cache`          | `listenToReadyMs`（无 `/health`） |    1,525.9 |   1,039.1 |                          **-31.9%** |
| `1-ws / warm-explicit-cache`          | `spawnToReadyMs`                  |    2,265.4 |   1,426.1 |                          **-37.0%** |
| `1-ws / warm-direct + /health`        | `processToListenMs`               |    1,138.0 |     395.0 |                          **-65.3%** |
| `1-ws / warm-direct + /health`        | `firstHealthMs`                   |       11.1 |      20.6 |                             +9.5 ms |
| `1-ws / warm-direct + /health`        | `spawnToReadyMs`                  |    1,894.8 |   1,396.4 |                          **-26.3%** |
| `23-ws / cold-cache`                  | `processToListenMs`               |    1,445.0 |     549.0 |                          **-62.0%** |
| `23-ws / cold-cache`                  | `spawnToReadyMs`（无 `/health`）  |    2,289.7 |   2,163.1 |                           **-5.5%** |
| `23-ws / warm-direct + /health`       | `processToListenMs`               |      696.0 |     342.0 |                          **-50.9%** |
| `23-ws / warm-direct + /health`       | `firstHealthMs`                   |      260.3 |      16.6 |                          **-93.6%** |
| `23-ws / warm-direct + /health`       | `spawnToReadyMs`                  |    1,407.8 |   1,195.1 |                          **-15.1%** |
| `23-ws / warm-direct`（无 `/health`） | `processToListenMs`               |      671.0 |     352.0 |                          **-47.5%** |
| `23-ws / warm-direct`（无 `/health`） | `listenToReadyMs`                 |      521.9 |   1,021.4 | +499.5 ms（延迟启动 fallback 窗口） |

**口径限制：** 回环实测的绝对毫秒数受宿主机 CPU 与负载波动影响，不构成跨环境硬承诺；确定性收益包括监听前加载字节数减少 69.3–70.3%、监听前 chunk 数减少 167–198 个（彻底移除 5.34 MiB core 根 barrel）、直接 `node dist/cli.js serve` 首次启用默认 V8 compile cache（`baseCreatedDefaultCompileCache=false`，`newCreatedDefaultCompileCache=true`），以及消除重复宿主能力与同步 `git` 探测。

## 验收标准

- [x] `deferRuntimeUntilFirstHealth` 在 `listen()` 之前不再加载 `@qwen-code/qwen-code-core` 根 barrel、`config/settings.ts`、`serve/server.ts` 或 `commands/channel/runtime.ts`，由 `fast-path.test.ts` 中的运行时回归守卫强制锁定（并经变异测试验证可击杀回归）。
- [x] `parseServeFastPathArgs()` 与 `tryRunServeFastPath()` 支持多 `--workspace` 参数，与 yargs 解析等价，按主工作区加载设置，且在任意位置遇空串/纯空白时回退。
- [x] `cli.ts` 在进入 `route === 'serve'` 前启用一次 Node V8 compile cache，回退至慢路径不重复调用，不影响 `version` / `help`。
- [x] `git` 可用性探测在监听后非阻塞异步预热，异步 `/capabilities`、`/daemon/status` 与运行时共享结果，四项宿主能力探测全部透传复用至 `createServeApp()`。
- [x] `FAST_PATH_RUNTIME_START_FALLBACK_MS` 收紧至 `500 ms`，全部既有延迟运行时测试通过。
- [x] build、bundle、fast-path 闭包守卫、typecheck、lint、format、`ts-file-size-ratchet`、单测及双臂交错 A/B 基准全部通过。

## 第 2 轮 — 评审跟进

九条评审意见全部在本 PR 内落地：两条改变行为，一条修正本文档，六条补齐「回归能全绿通过」的覆盖缺口。

**行为改动**

- **编译缓存传递到子进程。** 第一轮丢弃了 `enableCompileCache()` 的返回值，因此直接 `node dist/cli.js serve` 只缓存了父进程，它派生的每个 ACP/工具子进程仍要重新编译整个模块图。`config/compile-cache.ts` 新增的 `publishEntryCompileCache()` 复刻 `scripts/cli-entry.js` 的启动器门控：仅当本次调用确实启用了缓存、返回了目录、且 `NODE_COMPILE_CACHE` 未设置时，才发布 `QWEN_CODE_PENDING_COMPILE_CACHE`；既有 `publishPendingCompileCache()` 消费方再把它转成子进程的 `NODE_COMPILE_CACHE`。该环境变量名现在只有一个归属方，不再出现第三处字面量副本。
- **已通过密钥鉴权的 webhook 看到启动失败而非 401。** 延迟运行时 reject 时，已通过密钥校验的 webhook POST 会落到 bootstrap 的 bearer 墙上拿到 `401`，等于告诉一个凭证正确的 provider「你的凭证错了」。委托应用现在记录 `webhookPassed`，并与相邻的 pre-auth 分支完全一致地返回 `503` 与 `RUNTIME_STARTUP_FAILED_ENVELOPE`。bearer 已鉴权的请求仍然落到 bootstrap 应用，以保留其 host/CORS 门控。

**棘轮余量**

`run-qwen-serve.ts` 恰好停在 12,343 上限，webhook 修复无处可加。三项宿主探测及其单次运行缓存已移入 `serve/host-capabilities.ts`（`createHostCapabilitiesProbe()`），静态闭包不变——两个探测模块本来就在闭包内。这一步腾出 8 行；合入 `origin/main` 后该文件实测 12,321 行（低于上限 22 行），`server.ts` 为 4,988 行。

**覆盖补齐**

- 预监听导入守卫同时跑单工作区与重复 `--workspace` 两臂，并新增第三例钉住只有重复 `--workspace` 才能到达的分支：注册数量守卫必须在 `listen()` 之前拒绝且不加载运行时模块图。该守卫刻意只发 `/health` 一个请求——响应 `/capabilities` 会启动 settings/core 的懒加载，其在飞的 promise 会落到**下一条**用例的 mock 注册表上并被误归因。
- 编译缓存用例覆盖 `default` 路由、显式 `NODE_COMPILE_CACHE`、以及非 `ENABLED` 状态；在尚无 `module.enableCompileCache` 的 Node 22.0.x 上显式跳过而非静默全绿。
- webhook 鉴权补齐「响应已提交」（`headersSent`、`writableEnded`）两臂，以及 loader 失败清理后重试与单飞共享。
- `loadChannelsFromExtensions()` 用真实的扩展声明插件、不可解析入口、非激活/无 channel 扩展、以及扩展管理器失败四种情形驱动。模块加载本身已移到上报用的 `try` **之外**：损坏构建现在向上传播、让启动响亮失败，而不是报告「启动成功且零扩展 channel」。三处调用点都是无保护 `await`，因此该 rejection 会表现为启动错误；逐条目的 `try` 仍把单个坏扩展与其它扩展隔离开。
- 编译缓存发布门控按子句各有直接单测：显式缓存优先、被拒绝的状态、未知的 enabled 哨兵、缺目录、缺探测结果、哨兵为 0、以及向子进程交接（含禁用开关）。
- 新增无 git 宿主臂，断言两个 bootstrap 信封都不广告 `git_workspace_clone`。
- 探针复用用例让 `git` 探测在 `listen()` 返回后才落定，因此把预热改成 await 或移到 `listen()` 之前会挂住启动而不是全绿。

**第 2 轮重测。** 上文表格是第 1 轮在其自身基线（`0ab0c3743e0`）上的测量，作为该轮记录保留。第 2 轮按当前 merge-base `635a76be0bb` 重测，同工具链、同 7 轮交错，基线臂已核实不含本改动：

| 场景      | 监听前 Base             | 监听前 New             | 变化                             |
| --------- | ----------------------- | ---------------------- | -------------------------------- |
| 1 工作区  | 314 文件 / 14,637,450 B | 149 文件 / 4,500,132 B | -165 文件 / -9.67 MiB（-69.3%）  |
| 23 工作区 | 345 文件 / 15,118,946 B | 149 文件 / 4,500,132 B | -196 文件 / -10.13 MiB（-70.2%） |

`process → listen` 中位数：1 工作区冷缓存 887→438 ms（-50.6%）、1 工作区暖直接启动 1,297→432 ms（-66.7%）、1 工作区显式暖缓存 769→453 ms（-41.1%）、1 工作区暖带探活 1,204→413 ms（-65.7%）、23 工作区冷缓存 1,436→578 ms（-59.7%）、23 工作区暖带探活 853→433 ms（-49.2%）。23 工作区首次 `/health`：308.7→23.1 ms（-92.5%）。**所有场景的总就绪耗时均改善。**

三处回归如实披露而非抹平：23 工作区基线未走延迟启动、在监听瞬间即开工，故其「监听→就绪」更短（冷 1,027→1,738.6 ms、暖带探活 655.4→984.8 ms），而「进程→监听」慢 2–3 倍；23 工作区「serve 入口→监听」上升，因为基线该数字不含它在测量开始前已付出的完整解析器开销；1 工作区带探活场景「监听→就绪」831.8→928 ms、首次 `/health` 11.5→20.9 ms。直接单工作区启动时基线不创建编译缓存、本改动创建；23 工作区两臂都创建，因为基线退回了会启用缓存的慢路径。

**文档更正：** 第一轮把 `run-qwen-serve.ts` 写成 12,340 行；该 head 的实测值是 12,343——等于上限而非低于上限。两个语言版本均已在上文更正。
