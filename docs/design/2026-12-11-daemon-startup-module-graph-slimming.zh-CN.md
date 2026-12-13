# Daemon 启动模块图瘦身（第二批-A）

[English](2026-12-11-daemon-startup-module-graph-slimming.md) | [简体中文](2026-12-11-daemon-startup-module-graph-slimming.zh-CN.md)

状态：已在本分支实现并完成实测。

## 问题

`qwen serve` 为一张启动路径根本用不到的模块图付了钱。在 `http-bridge` 模式下，推理与工具执行都发生在 `qwen --acp` 子进程里，Daemon 自身并不需要 LLM SDK、全量工具注册表、tree-sitter 或文件监视器。但它们都能从 Daemon 的静态导入图到达，于是在监听器能回答第一个请求之前，这些模块全部要被 resolve、read、wrap、link 一遍。

在 `origin/main`（`f6db90d2ba0`）上实测，三个懒加载入口 chunk 的静态闭包为：

| 入口 chunk       | 静态闭包    | chunk 文件数 |
| ---------------- | ----------- | ------------ |
| `run-qwen-serve` | 4,152.2 KB  | 130          |
| `core-runtime`   | 10,906.9 KB | 206          |
| `server`         | 21,526.9 KB | 421          |

开启 `NODE_COMPILE_CACHE` 并不能消除这项开销：逐模块的 `resolve`/`stat`/`read`/`ModuleWrap`/`link` 工作量仍随文件数增长。

## 现状

有六种彼此独立的机制把无关代码送进了这些闭包。

1. **根 barrel 值导入。** `packages/cli/src/serve/core-runtime.ts` 从 `@qwen-code/qwen-code-core` 重导出它的运行时接口，这会求值整个 core。在 `server` 闭包里另有 55 个模块同样如此。
2. **内联 type-only 导入被保留为副作用导入。** 在 `verbatimModuleSyntax` 下，`import { type X } from './m.js'` 会被产出为裸的 `import './m.js'`。其中两处是承重的：`run-qwen-serve.ts` 导入 `ChannelWorkerGroupSnapshot`，把 `channel-worker-group` → `@agentclientprotocol/sdk` → `zod`（614 KB）拖进了预监听路径，尽管该模块早已改为动态加载；`chatRecordingService.ts` 导入 `type Config`，把 `config.ts` 及其约 19 MB 源码闭包拖进了每一条触达 `SessionService` 的路由。
3. **常量与小型错误类寄居在重模块里。** `telemetry/config.ts` 从 `telemetry/index.ts` 导入 `TelemetryTarget`，形成一条闭包等于整个 telemetry barrel 的环。`TrustGateError`、`isValidAdvisorMaxUses`、三个 `DEFAULT_TOOL_OUTPUT_*` 上限与 `parseVisionModelSetting` 都住在 `config/config.ts`；`RUNTIME_MCP_IF_ABSENT_CONFIG_FLAG` 住在 `tools/mcp-client-manager.ts`；web-search 的各项上限住在 `tools/web-search.ts`；`isRecordableDerivedChild` 住在 `tools/record-artifact.ts`；`sanitizeMonitorLine` 住在 `tools/monitor.ts`。每一处导入都会把宿主模块的整张图一并带走。
4. **SDK 与 channel 的根 barrel。** `capabilities.ts` 从 `@qwen-code/sdk/daemon` 重导出，拖入 `DaemonClient` 与 UI normalizer（约 469 KB）。八个 serve 模块从 `@qwen-code/channel-base` 根 barrel 导入 `sanitizeLogText`，另有若干模块导入小型纯函数助手，拖入 `ChannelBase`（约 370 KB）。
5. **预监听阶段的及早导入。** `run-qwen-serve.ts` 静态导入了 worktree 恢复、更新重启器、原生扫描器健康探针、设备流注册表与语音协调器，而它们没有一个在 `listen()` 之前运行。`loadServeRuntimeModules()` 还会及早加载 `workspace-skills-status.ts`，后者可达 `ExtensionManager` 与 `chokidar`。
6. **低频路由被及早挂载。** `server.ts` 静态导入了 hosted-harness 子系统、A2A、语音、微信/订阅鉴权、记忆导入、工作区生成、远程访问、MCP app 沙箱、扩展与技能管理、用量统计、品牌、GitHub PR 助手，以及会话导出渲染器（后者可达 `katex` 与 `web-templates`）。

## 目标

- 消除 `core-runtime` 与 `server` 静态闭包可达范围内全部对 `@qwen-code/qwen-code-core` 根 barrel 的非 type-only 导入。
- 通过推迟「绑定并回答首个请求」所不需要的工作，压低 `run-qwen-serve` 的预监听闭包与 `server` 闭包。
- 保持行为完全一致：路由顺序、鉴权/CORS/限流中间件顺序、错误响应形状、能力广告，以及关闭/排空语义。

## 范围边界

- 不改动第一批-A（`deferredChannelWebhookAuth`、多 `--workspace` 快路径）与第一批-B（channel worker 与 `runtimeReady` 解耦）。
- 不改动推理与工具执行；它们仍留在 ACP 子进程。
- core 包的改动仅限于把既有声明搬进叶子模块，并从原位置原样重导出。零行为变更，不新增 core 公共接口。

## 方案

### 精确 subpath 导入

把 serve 闭包内的根 barrel 值导入改写到定义各符号的模块，符号归属由 TypeScript checker 解析，而不是靠名字匹配。barrel 的 type-only 导入仍按仓库规则豁免；该豁免并不等于它们会被擦除。打包时 `import { type X } from './m.js'` 可保留为副作用导入，所以下面两处承重导入改为顶层 `import type`。

按 `AGENTS.md` 的要求，每个文件脱离根 barrel 的同时，从 `eslint.legacy-core-barrel-imports.mjs` 删除对应条目。

### 共享常量的叶子模块

把「现状」第 3 条列出的声明抽到叶子模块，并从原宿主原样重导出，使所有既有消费方继续可用：

- `telemetry/constants.ts` 接收 `TelemetryTarget`、`DEFAULT_TELEMETRY_TARGET`、`DEFAULT_OTLP_ENDPOINT`。
- `config/subagent-limits.ts` 接收子代理嵌套上限助手，与既有的 `config/goal-limits.ts` 同构。
- `config/config-constants.ts` 接收工具输出上限、`isValidAdvisorMaxUses` 与 `parseVisionModelSetting`。
- `config/approval-mode.ts` 接收 `TrustGateError`。
- `config/mcp-server-config.ts` 接收 `RUNTIME_MCP_IF_ABSENT_CONFIG_FLAG`。
- `tools/web-search-constants.ts`、`tools/artifact/derived-child.ts` 与 `tools/monitor-sanitize.ts` 接收对应的纯函数助手。
- `serve/hosted-harness-contract.ts` 承载 `HOSTED_TURN_RECEIVED_HEADER`（由 `serve/hosted-turn-timing.ts` 原样重导出），避免 `hosted-harness-work-poll` 把 `managed-session-store-fetch` 与 `undici`（约 766 KB）拖进本地 `run-qwen-serve` 与 `server` 静态闭包。

把两处承重的内联 type 导入改为 `import type`。

### 极简 subpath 导出

按各包既有约定，补齐所需的最小导出条目：

- `@qwen-code/channel-base`：`./sanitize`、`./paths`、`./output-mode`、`./private-policy`、`./channel-agent-bridge`、`./bound-session-prompt`、`./types`。
- `@qwen-code/sdk`：`./daemon/capabilities` 与 `./daemon/pwa-assets`，由 SDK 构建脚本产出，并沿用其它 daemon subpath 相同的浏览器安全断言。

### 预监听推迟

在 `run-qwen-serve.ts` 中，把 worktree 恢复、更新重启器、原生扫描器探针与语音协调器移出预监听静态闭包，改到监听后的调用点 `import()`（注意 `server.js` 在监听后 `loadServeRuntimeModules()` 阶段仍会求值 worktree 恢复与语音协调器，因此这两处缩减的是预监听闭包而非监听后的 `server` 闭包）。`prRefreshBoot` 挪到 `createServeApp()` 初始化 `app` 之后再启动（`daemonMetricsSampler` 也经由 `createdAppRef.current` 读取 `app`），从结构上杜绝打包产物微任务提前落定或 `createServeApp()` 失败时命中 `app` 的 TDZ。设备流注册表的类型化读写器抽到零依赖叶子模块（`auth/device-flow-locals.ts`，由 `auth/device-flow.ts` 原样重导出），预监听关闭路径继续使用类型化的 `getDeviceFlowRegistry(app)` 而不拉入 `auth/device-flow.ts`。provider 安装移到 `core-runtime.ts` 的 `loadProviderInstallRuntime()` 之后，该函数同时构造 provider setup inputs，使请求整形助手离开预监听闭包。`loadServeRuntimeModules()` 改用懒加载的技能状态 provider（通过 `disposeLoadedOnce` 保证即使在加载中关闭或关闭后迟到调用也最多 dispose 一次），并且只在 `profile === 'hosted-harness'` 时加载 hosted-harness 挂载器。

### 路由级懒挂载

`server/lazy-route.ts` 提供 `mountLazyRoutes(app, { match, register })`。它在路由原本的位置安装一条同步中间件。路径不匹配的请求立即 `next()`，因此顺序与穿透行为不变。首个匹配的请求等待一个被缓存的模块 promise，把处理器注册到一个 `express.Router()` 上，再经它分发。该 router 把 `app.locals` 转发给父应用，使读写 locals 的注册器行为与之前一致。加载失败会清空缓存，让后续请求可以重试。

句柄暴露 `stop()` 与 `stopSync()`。`stop()` 会先等待进行中的加载再拆除，因此在关闭期间才完成加载的子系统不会泄漏定时器；`stopSync()` 服务于既有的同步 `app.locals.stop*` 钩子。模块从未加载时两者都是 no-op。`mountLazyRemoteAccessRoutes()` 以 fire-and-forget 方式调用 `RemoteAccessService.dispose()`，避免卡住的清理阻塞应用排空。`createLazyVoiceWsConnectionHandler()` 会缓冲在 `voice-ws.ts` 加载期间到达的 WebSocket 帧（跨多帧累计 1 MiB 上限），若 socket 在导入期间关闭则清空缓冲并跳过挂载（防止泄漏语音租约），且每个挂载点只记忆化一份处理器实例。

已应用于：hosted harness、A2A（大小写不敏感且容忍尾部斜杠）、A2UI action、工作区扩展、工作区技能、通道管理（含 `channel-qr-logins`）、daemon link、品牌、用量统计、微信鉴权、订阅鉴权、记忆导入、工作区生成、工作区 agents、远程访问、MCP app 沙箱、GitHub PR 与 git remote 助手、setup GitHub，以及语音（HTTP 路由与 WebSocket 连接处理器）。`acp-http/dispatch.ts` 中对 `setup-github`、`workspace-setup-github`、`workspace-voice` 与 `workspace-agents` 的引用也改为在各自 RPC 调用点动态导入，使 `server.ts` 的懒挂载真正推迟这些模块的求值。`session-export.ts` 按需加载导出渲染器。

有三处需要显式照顾：

- **扩展代际对账器。** 30 秒的外部代际轮询必须在没有任何 HTTP 流量时照常运行，且即使在 30 秒前已有 HTTP 请求提前加载了扩展路由，也仍需在 30 秒时刻执行首次对账。`server.ts` 保留一个轻量的 30 秒引导定时器：若尚未加载则以 `runInitialReconcile: true` 触发首次加载，若已加载则调用其 `reconcileNow()` 回调；若引导加载失败，会输出 stderr 诊断并以 30 秒退避重试，但最多尝试三次，不再对永久性模块故障无限监视。后续匹配的 HTTP 请求仍可重试加载并恢复对账器；`stop()` 会清除引导定时器并等待进行中的加载结束。`registerWorkspaceExtensionRoutes` 在已停止后抑制对账，且 `app.locals.stopExtensionGenerationReconciler` 同时清理引导定时器与已加载的轮询器。
- **记忆导入启动恢复。** `createServeApp()` 在启动时异步触发 `memoryImportHandle.ensureLoaded()`，使排队或运行中的记忆导入批次在 Daemon 重启后仍能恢复，同时保持 `memory-import.ts` 不进入 `server.ts` 的静态闭包。
- **能力广告。** `workspaceGenerationAvailable` 与 `workspaceGenerationOptionsAvailable` 直接读取活跃 runtime，而不再导入 `workspace-generation.ts`，使 `/capabilities` 在任何生成请求到达之前都保持同步且准确。

hosted-harness 挂载器位于 `hosted-harness-mount.ts`。`runQwenServe` 只在 hosted profile 下预加载并注入它；直接调用 `createServeApp({ profile: 'hosted-harness' })` 的一方会先通过 `resolveHostedHarnessWorkUrl` 同步校验 `configuredWorkUrl`，再以单份记忆化 promise 懒加载挂载器，在非 pull 模式懒排空时一并调用 `stopHostedMountHandbacks`（且 pull 模式不重复调用），且 pull 模式会及早启动，使工作轮询不必等待 HTTP 命中。

## 设计决策与理由

- **按请求路径匹配，而不是按路由模式匹配。** 同步谓词让不匹配的请求留在原本的同步路径上，这正是保住中间件顺序与 404 穿透的关键。
- **缓存模块 promise，而不是缓存 router。** 并发的首批请求共享同一次加载；加载失败不得永久毒化该路由。
- **抽取常量时保留重导出。** 只搬不重导出，对每一个既有消费方（包括本 diff 之外的消费方）都是破坏性变更。
- **合入上游时保持各批次行为一致。** 第一批-A 与第一批-B 的生命周期与准入行为均保持不变；只是在必要时把新合入文件的导入改为精确 subpath，使已声明的静态闭包持续成立。

## 约束

- 必须守住 `scripts/tests/ts-file-size-ratchet.test.js` 的上限。在原始测量基线（`f6db90d2ba0`）上，`run-qwen-serve.ts` 为 12,329 行（上限 12,343），`server.ts` 为 4,986 行（上限 5,001）。合并 `origin/main` 中的第一批-A 与第一批-B 及后续改动后，上限分别为 `run-qwen-serve.ts` 11,878、`server.ts` 4,962 与 `acp-http/dispatch.ts` 6,755；本分支将三者均保持在上限以内（`run-qwen-serve.ts` 11,754 行、`server.ts` 4,962 行、`acp-http/dispatch.ts` 6,753 行）。Voice HTTP 挂载与 Voice WebSocket 挂载共同收进 `server/lazy-route.ts`，原有路径谓词、依赖集合、注册顺序和 usage 回调均不变。
- `process-env-guard` 仍然通过：没有向受守卫模块新增直接的 `process.env` 读取。

## 风险

- 谓词漏掉某条路径的懒路由会静默 404。缓解办法是在 `lazy-route-wiring.test.ts` 中直接从每个懒挂载模块的 Express `router.stack` 提取全部已注册路由并通过 `createServeApp` 端到端覆盖全部 21 个懒挂载点（辅以 AST 路径审计与既有路由套件）。
- 在注册时启动定时器的子系统，若在关闭期间加载可能泄漏。由 `stop()` 等待进行中的加载，以及 `createLazyVoiceWsConnectionHandler()` 在导入期间 socket 关闭时跳过挂载来缓解。
- 推迟一个模块，会把它在 Vitest 中的首次转译从 collect 阶段挪进测试体，而测试体受 `testTimeout` 约束。hosted-harness 无监听器、Live 发现、load-admission 与 skill-snapshot 回归套件都在模块顶层预热它们驱动的模块，把该转译留在 collect 阶段。

## 验证计划

- `npm run build && npm run bundle && npm run typecheck`。
- 单测套件：`packages/cli` 的快路径、`server`、`run-qwen-serve` 及其兄弟套件、`lazy-route.test.ts` 与 `lazy-route-wiring.test.ts`、被懒挂载的路由套件、全部迁离根 barrel 的非 serve CLI 套件与 `process-env-guard`；`packages/core` 的 config、telemetry、agent transcript、chat recording、cron gate、monitor、record artifact、web search；`packages/acp-bridge` 与 `packages/channels/base` 全量套件；SDK daemon 公共接口套件。
- `node scripts/ts-file-size-ratchet.mjs` 与 `npm run test:scripts:unit -- scripts/tests/ts-file-size-ratchet.test.js`。
- `npm run lint` 与 `npx prettier --check <changed-files>`。
- 与 merge base 做 A/B，两臂都经 `npm run build && npm run bundle`：静态闭包字节数与 chunk 文件数取自 esbuild metafile；在独立进程中测冷/暖 `NODE_COMPILE_CACHE` 下的 `import()` 耗时；在临时 `HOME` 下跑真实 `dist/cli.js serve --port 0 --no-web`，其中 `processToListenMs` 与 `runQwenServeToListenMs` 取自 CLI 的 stderr 计时行，`listenToStatusAnswerMs` 由测试夹具按墙钟测量（从 stdout 出现 `listening on` 到顺序请求 `GET /health` 与 `GET /workspace/acp/status` 返回 HTTP 200），两臂交错取样并对多轮取中位数。它只衡量首次 HTTP 应答：该状态路由即使 `channelLive` 为 false 也返回 200；衡量真实 ACP ready 还必须确认载荷中 `channelLive: true`。

## 验收标准

- `core-runtime` 与 `server` 静态闭包内不再残留任何非 type-only 的 `@qwen-code/qwen-code-core` 根 barrel 导入。
- 两个闭包都不再包含 `openai`、`@google/genai`、`@modelcontextprotocol/client`、工具注册表、LSP、`chokidar`、`katex`、`ChannelBase` 或 `DaemonClient`。
- 三个闭包在字节数与文件数上都显著下降。
- 路由行为、中间件顺序、能力广告、PR 刷新启动与关闭语义保持不变，由单测套件与真实打包 `dist/cli.js serve` 验证提供证据。
- 所有受本改动影响的棘轮度量文件均保持在各自上限以内。

## 实测结果

下方 A/B 的两臂均在 merge base `f6db90d2ba0` 上经 `npm run build && npm run bundle` 构建。静态闭包取自各臂的 esbuild metafile。耗时为同一台机器上五轮交错取样的中位数，每次取样都在新进程中进行；端到端各行在临时 `HOME` 下运行真实打包 CLI。

该测量点的静态闭包：

| 入口 chunk       | 改动前                 | 改动后                 | 变化                   |
| ---------------- | ---------------------- | ---------------------- | ---------------------- |
| `run-qwen-serve` | 4,152.2 KB / 130 文件  | 1,918.4 KB / 110 文件  | 字节 −53.8%，−20 文件  |
| `core-runtime`   | 10,906.9 KB / 206 文件 | 353.9 KB / 28 文件     | 字节 −96.8%，−178 文件 |
| `server`         | 21,526.9 KB / 421 文件 | 10,977.0 KB / 380 文件 | 字节 −49.0%，−41 文件  |

合并更晚的上游改动（含第一批-A `#19893`、第一批-B `#19895` 与 `#19933`）后，**没有**重建基线臂，因此上面的百分比仍钉在 `f6db90d2ba0`，而不是按更新的 base 重述。在把 `HOSTED_TURN_RECEIVED_HEADER` 迁入 `hosted-harness-contract.ts`、把 `channel-startup.ts` 迁至 `@qwen-code/channel-base/sanitize` 并在 `acp-http/dispatch.ts` 中延迟导入 `setup-github` / `workspace-voice` 后，仅对当前 head 重测得到：`run-qwen-serve` 1,926.4 KB / 111 文件、`core-runtime` 356.6 KB / 28 文件、`server` 10,972.1 KB / 378 文件——保持同等瘦身形态且零违禁依赖（不含 `undici`、`ChannelBase`、`setup-github` 或 `workspace-voice`）。

worktree 恢复与语音协调器这两处预监听推迟，对本 PR 所测的闭包是有效的：两个模块都已从 `run-qwen-serve` 静态闭包中消失。它们仍存在于监听后的 `server` 闭包中，因此不会缩小后者。

各入口 chunk 的 `import()` 耗时（毫秒）。「暖」指 `NODE_COMPILE_CACHE` 已填充，「冷」指未启用。

| 入口 chunk       | 冷·改动前 | 冷·改动后 | 暖·改动前 | 暖·改动后 |
| ---------------- | --------- | --------- | --------- | --------- |
| `run-qwen-serve` | 495.3     | 215.6     | 356.2     | 194.2     |
| `core-runtime`   | 1,120.5   | 83.8      | 651.4     | 81.5      |
| `server`         | 1,798.4   | 955.4     | 981.2     | 629.7     |

端到端 `serve --port 0 --no-web`（毫秒）：

| 指标                               | 冷·改动前 | 冷·改动后 | 暖·改动前 | 暖·改动后 |
| ---------------------------------- | --------- | --------- | --------- | --------- |
| `processToListenMs`                | 1,154.0   | 402.0     | 782.0     | 382.0     |
| `runQwenServeToListenMs`           | 743.0     | 156.0     | 435.0     | 120.0     |
| `listenToStatusAnswerMs`           | 814.7     | 1,186.5   | 567.1     | 780.3     |
| 到首次 HTTP 应答的合计（历史口径） | 1,985.0   | 1,596.2   | 1,235.0   | 1,174.1   |

`listenToStatusAnswerMs` 冷态回退 45.6%、暖态回退 37.6%。监听器更早接受连接，`/health` 更早应答，而延后工作仍在开展。但是，`/workspace/acp/status` 在 `channelLive` 为 false 时同样返回 200。因此这些历史「首次 HTTP 应答」样本不能证明完整 ACP 就绪是否后移，也不能证明到完全就绪的总耗时改善；−19.6%/−4.9% 不再用作该结论的依据。它们也不得与后来采用 `channelLive: true` 载荷判据、另行测得的 ACP-ready 区间当作同一指标直接比较。

## 延后评审项跟进

在处理延后评审意见并合并至 `95cc58ece57` 后，对当前树重新扫描得到以下静态闭包数据。这些数据只描述当前树，不重建、也不替换上方 `f6db90d2ba0` 的历史 A/B。

| 闭包             |  生成字节数 | 跟随的 chunk 数 |
| ---------------- | ----------: | --------------: |
| pre-listen       |  1,938.3 KB |             107 |
| `run-qwen-serve` |  1,920.6 KB |             105 |
| `core-runtime`   |    365.2 KB |              28 |
| `server`         | 11,235.2 KB |             380 |

此处统计 `dist/esbuild.json` 沿静态 import 跟随的生成字节数与 chunk 数，不计动态 import 和 external import。该 `server` 闭包中的 `openai` 字符串命中仅来自 `packages/core/src/core/openaiContentGenerator/provider/openrouter.ts` 与 `packages/core/src/core/openaiContentGenerator/constants.ts`；其输入不含 `node_modules/openai`。将活动 runtime 选择器移入 `workspace-registry.ts` 没有为 `server` 新增运行时依赖边，因为 `server` 原本就以值导入该 registry。

两处 worktree 恢复的动态 import 仍位于各自 catch 范围内。告警保留最深层的 `Error.cause`，回归夹具覆盖初始启动与 primary runtime 动态重建。四个点变异——分别将两处 import 移出 catch，以及各自丢弃嵌套 cause——均被击杀；每轮结束后生产源码都逐字节恢复。SDK daemon barrel 守卫同时覆盖源码（`src/daemon/index.ts`）与构建产物（`dist/daemon/index.js`）两种输入形态，因为真实 bundle 可能出现其中任一种。该守卫与 TypeScript 类型 import 的 lint 豁免分属两件事。

本阶段的验证包括：全仓 typecheck、完整 lint、17 个受影响 CLI 套件共 3,079 个通过用例、单独运行的 3 个 process-environment 用例，以及 90 个脚本测试通过、1 个按平台跳过。真实打包环境的验证结果与边界（含 hosted profile 的覆盖范围）另行记录，不从上述门禁推导得出。

## 待决问题

- `server` 剩余闭包主要由会话转录读取、ACP 会话控制面与 `zod` 构成。它们能否在不改变会话语义的前提下继续推迟，留给后续切片。

## 当前 merge-base A/B 与加固（2026-12-12）

本节是新的测量点，不重新表述上方 `f6db90d2ba0` 或 `95cc58ece57` 的历史数据，也不改写它们。比较对象是 merge base `f197feea1c4` 与本 PR 合并树 `3637d53e4ef`。两臂均在 `node:22-bookworm` 的 Node 22.23.5 下执行 `DEV=true npm run bundle`。基线从该精确 Git 对象导出到本 worktree 的忽略临时目录；私有 detached HEAD 元数据已通过共享对象库验证。根目录与 32 个包级依赖目录均只读挂载，使工作区包链接解析到对应源码树，无需修改其他检出或安装不同依赖。

### 静态闭包比较

遍历生成 chunk 及其静态 import，排除动态 import 和 external import。表格各格为：生成字节数 / 跟随的 chunk 数 / 去重后的源输入数。这些数字衡量模块图与生成体积，不是 RSS。

| 闭包             |            `f197feea1c4` |            `3637d53e4ef` |            生成字节差 |
| ---------------- | -----------------------: | -----------------------: | --------------------: |
| pre-listen       |    4,225,467 / 130 / 639 |    1,941,204 / 107 / 354 |  −2,284,263（−54.1%） |
| `run-qwen-serve` |    4,207,687 / 128 / 637 |    1,923,424 / 105 / 352 |  −2,284,263（−54.3%） |
| `core-runtime`   | 11,203,682 / 209 / 1,577 |        370,763 / 28 / 99 | −10,832,919（−96.7%） |
| `server`         | 22,907,648 / 426 / 3,020 | 11,273,444 / 380 / 1,519 | −11,634,204（−50.8%） |
| ACP agent        | 14,815,311 / 337 / 2,134 | 14,832,685 / 418 / 2,138 |      +17,374（+0.1%） |

两臂都在构建时通过各自的 fast-path bundle 检查。当前树还通过 SDK daemon 根边界的两组测试，分别覆盖 `packages/sdk-typescript/src/daemon/index.ts` 与 `packages/sdk-typescript/dist/daemon/index.js`。公共 barrel 的 type-only 消费方不产生运行时依赖边。ACP agent 的轻微字节增加和额外 81 个跟随 chunk 也如实列出：这是保持按需行为带来的监听后拆分成本，不宣称所有生成闭包都变小。

### 启动比较

每臂运行六次，按 AB、BA……交替决定哪臂先启动；每次使用全新 daemon 容器、隔离的 `HOME`/`QWEN_HOME`/`QWEN_RUNTIME_DIR` 和新创建的 workspace。除这些显式夹具外移除继承的 `QWEN_*`，代理指向未使用的回环端口。进程必须实际监听并应答 `/health`，随后真实 `/workspace/acp/status` 必须报告 `channelLive: true`。全部 12 个 daemon 容器在优雅 `docker stop` 信号后以 code 0 退出。下表列出中位数与实测范围（括号内），单位毫秒。

| 指标                         |                 基线 |                   当前 |
| ---------------------------- | -------------------: | ---------------------: |
| CLI `processToListenMs`      |     519.5（480–609） |       388.5（359–500） |
| CLI `runQwenServeToListenMs` |       75.5（65–133） |        108.5（99–116） |
| 监听到真实 ACP 就绪          | 3,735（3,173–3,926） |   2,958（2,770–3,629） |
| 外部启动到真实 ACP 就绪      | 4,558（3,996–6,710） | 3,599.5（3,349–4,313） |

到监听的中位数下降 131 ms（25.2%），监听到 ACP 就绪下降 777 ms（20.8%），外部启动到 ACP 就绪下降 958.5 ms（21.0%）。内部「serve 入口到监听」反而增加 33 ms（43.7%），这一代价没有被选取更有利的外部计时边界掩盖。此基线上监听后到就绪与总就绪耗时均未回退，因此不能机械套用更早点那段“就绪后移”的历史测量。外部计时含容器启动成本，内部计时取真实 CLI 输出。交错顺序避免某一臂始终占据首次冷启动或后续的页缓存有利位置；但这只是本地六轮观测，不是跨平台基准，也不声称统计置信区间。

### 生命周期与验证跟进

扩展适配器公开的 `stop()` 现在先同步调用共享 reconciler 停止函数，再等待通用懒挂载排空，同时覆盖提前停止时的 bootstrap 定时器和加载期间迟到的 poller 注册。既有 app.locals 停止钩子及幂等性保持不变。真实生产注册探针在停止后创建的 poller 已从 1 个变为 0 个。超时与重试界保持不变：只有 bootstrap 退避在三次失败后停止，后续 HTTP 请求仍可重新加载并恢复。

Realtime 终帧处理现在先拒绝匿名的重复 completed，再删除后续响应的计时起点或消费其生命周期。完全匿名的 VAD `cancelled/turn_detected` 在采用活动响应 fallback 之前就被识别，因而其用量和取消通知保持独立，不能终止另一个活动响应，也不能占用它的计费槽。对于前一个响应已完成后的固有歧义场景，所选契约会优先把匿名 completed 判为 stale，直到新输入提交重置归属；首次完成之前及该重置之后，既有活动响应 fallback 仍然保留。旧重试不得提前完成后一响应或丢弃真实输出，后一响应保留自己的终帧、用量与持续时间。这是明确的歧义归属取舍，不声称能从每一条匿名 provider 载荷中完美推断归属。

Web Shell 的 generated-UI owner 改为比较 SDK 公共字段 `version`、`enabled`、`reason`，而不是对象身份，因此等价的重新构造状态不会误撤销所有权，而真实策略、会话或 epoch 变化仍会使其失效。选择驱动的 `scrollIntoView({block:'nearest'})` 不再清除锚点仍可见的详情；锚点滚出列表可视范围后则正常关闭。这些是聚焦行为修正，不改变界面视觉设计。

验证包括全仓 typecheck、完整 OXLint/ESLint、文件行数棘轮、61 项 Live/懒路由测试、7 项真实 hosted wiring 测试、58 项 bundle checker 测试、3 项 SDK 边界测试，以及三份 Web Shell 完整套件共 944 项（使用 Node 26 隔离 localStorage 与单 fork）。合并上游后的 core hook 增量另有 140 项通过，ACP bridge 增量有 1,174 项通过、1 项跳过。真实 bundle 验证另覆盖 5 次冷 daemon/ACP 启动、24 条低频路由、冷 Voice WebSocket 早期错误、Web Shell 与 sandbox CSP、hosted 缺 boot-ID 的 400 与有效 boot-ID 的 200，且这 8 个 daemon 都在 SIGTERM 后以 code 0 退出。浏览器技能详情 E2E 在原超时与无重试下 2/2 通过。最后一次生产修复之后，无方向审计与对抗审计均没有支持 findings，随后又通过了一轮独立无方向审计。

广范围 serve 扫描不冒充全绿：Node 26 默认并发下，第一次运行覆盖 580 个文件、22,785 条测试，其中 14 个文件的 33 条失败、22,685 条通过、67 条跳过。随后在 Node 22、最多 4 个 fork 下重跑这 14 个文件，得到 1,085 条通过、3 个文件中 7 条失败；这 3 个文件又在宿主机隔离环境中以原单测超时完整通过 122 项。所有失败原文均留档，未通过放宽超时或重试掩盖。容器入口实测 `pid=1, pgid=1`；其 Managed 进程组限制与宿主机通过的覆盖结果清晰区分。未验证真实远端模型、音频上游、hosted work-poll 或订阅控制面；macOS 与 Windows 仍未做本地验证。

## 后续 merge-base A/B 与最终加固（2026-12-12，`d5f4526e63c2`）

这是新的实测快照，不改写上文的历史结果。基线是合并提交 `8bb1ca0fa989` 中精确的 `origin/main` parent；被测代码提交为 `fa9a5130c014404c20a1ad880728fff480ddb5af`，包含随后说明的加固修复。两臂均用 Node `26.12.1` 和 `DEV=true npm run bundle` 构建，再在同一 `node:22-bookworm`（Node `22.23.5`）容器中运行计时。源码根和所有包级依赖目录均只读。base bundle 哈希为 `965c603725dc9e9d4ba1f782e281aac95ee1af05ec5740060f02655ac59aa2eb`；当前为 `0b16e1957d7e2377134e8f5b01d7f7381abb8ed2e9733d3de9db901e7864f00d`。

两臂在计时前都通过了启动闭包检查。类型检查只是独立的正确性门禁，不用来证明某个模块必定被懒执行，也不代替静态闭包测量。字节仍逐 chunk 取 `metafile.outputs[entry].bytes`，排除动态与外部 import；预监听闭包由 root、异步 `fast-path-core` 和同进程预监听 `forked-process` 三个独立解析的根组成，不能用嵌套子集合冒充完整闭包。

| 静态面           |                         Base `d5f...` |        代码 head `fa9a...` |                                            差值 |
| ---------------- | ------------------------------------: | -------------------------: | ----------------------------------------------: |
| 监听前           | 4,263,673 B / 130 chunks / 648 inputs |    1,957,198 B / 108 / 357 |                         −2,306,475 B（−54.10%） |
| `run-qwen-serve` |               4,245,844 B / 128 / 646 |    1,939,369 B / 106 / 355 |                         −2,306,475 B（−54.32%） |
| `core-runtime`   |            11,279,806 B / 209 / 1,584 |        374,771 B / 28 / 99 |                        −10,905,035 B（−96.68%） |
| `server`         |            23,151,865 B / 425 / 3,049 | 11,448,899 B / 381 / 1,538 |                        −11,702,966 B（−50.55%） |
| 批量 ACP agent   |            14,927,436 B / 337 / 2,150 | 14,945,972 B / 421 / 2,154 | **+18,536 B（+0.12%；+84 chunks、+4 sources）** |

启动计时执行 6 轮交错 AB/BA。每轮都有隔离 home/workspace，并运行 `serve --port 0`；只有实际状态响应出现 `channelLive: true` 才认定 ready。12 次 `SIGTERM` 退出码全部为 0。容器 namespace 和唯一临时目录防止把另一轮遗留的端口或进程当作本层就绪证据。

| 中位数                                    |                      Base |                  当前代码 |                     差值 |
| ----------------------------------------- | ------------------------: | ------------------------: | -----------------------: |
| `processToListenMs`                       |  725.5 ms（范围 701–884） |         578 ms（515–636） | **−147.5 ms（−20.33%）** |
| `runQwenServeToListenMs`（入口 → listen） |       141.5 ms（135–150） |       190.5 ms（166–251） |    **+49 ms（+34.63%）** |
| Docker spawn → listen                     | 1,160.5 ms（1,077–7,181） |   1,130.5 ms（962–1,343） |         −30 ms（−2.59%） |
| listen → 真实 ACP ready                   | 4,624.5 ms（4,427–4,696） | 4,207.5 ms（3,928–4,747） |    **−417 ms（−9.02%）** |
| Docker spawn → 真实 ACP ready             |  5,746 ms（5,566–11,877） | 5,323.5 ms（5,132–5,810） |  **−422.5 ms（−7.35%）** |

入口就绪回退仍然是显式限定的取舍，不能写成 uniform win：`runQwenServe` 的构造工作向后移动，ACP 底层 chunks 也更多。当前 base 已包含评审期间落入的兄弟改动，因此合并后全部增量不可简单归因于「只改 import」。首轮冷 base 的 spawn/ACP 尖峰样本原样保留，两臂范围同时披露，不删掉不利样本制造速度优势。

### 最终冲突收口与审计证据

合入 `d5f...` 在 ACP dispatch、standalone session 创建和 sub-session 创建上产生了真实的导入冲突。最终同时保留上游的异步 transcript-tail 预加载与本 PR 的规则：daemon 启动时的 core value import 必须来自定义它的叶子模块；纯类型 barrel import 仍只做编译期擦除处理。

两个新叶子只做保真抽取以满足已有棘轮。session displayName/控制字符校验沿用原来的常量、条件顺序和 `InvalidSessionMetadataError` 形态。Workspace agents 的 promise 仍**按 dispatcher 实例**隔离，保留同步 import/create 异常捕获、manager 复用及失败清空重试，核心实现移入 `workspace-agents-lazy.ts`。重型 agent 模块仅通过 `import('./workspace-agents.js')` 触达；`typeof import(...)` 只是编译期类型查询。提交前，agents 的失败重试套件抓到了抽取后相对路径错误，修正路径后该套件 5/5 通过，包括拒绝后的真实第二次加载尝试，没有弱化断言。

`session-control-plane.ts` 现为 **18,359/18,383**，`acp-http/dispatch.ts` 为 **6,741/6,755**；没有提高上限，也没有删除对抗用例。此前四个「变异存活」点现已落实永久见证：预加载 hosted 挂载时 `/not-registered` 仍返回 `404 / Not Found`；成功附着的 Voice handler 若没有自己的 error listener，wrapper 吸收器保留到 close；Memory Import 在 `stop()` 结束后返回 503；直接挂载时若 stop signal 已中止，不枚举 workspace runtime。四个精确变异均 `KILLED`，每次临时变异后用 SHA-256 验证生产源码已恢复。完整 build、全体 workspace/integration typecheck、启动闭包、serve 边界和两处生产棘轮均通过。官方 diff-scoped 测试体积 evaluator 经本地离线 merge-base oracle 求值为 **red 0 / yellow 0 / green 48**；这不是对远端 CI 分类结果的冒名声明。

关键行为复跑包括 Realtime/懒路由/Hosted/memory/session-refresh **313/313**、daemon 启动与 HTTP **2213/2213**、standalone/create-sub/transcript-tail/queued prompt **287/287**、metrics/agent/lazy/memory **81/81**、Memory Import 服务层 **54/54**、SDK daemon 覆盖面 **657/657**，最终 ACP bridge 全套件 **1167/1167**。Web Shell 首轮有一条 5 秒超时；随后原 `DaemonSessionProvider.test.tsx` 完整复跑 **566/566**，相同场景单独复跑也通过，未修改任何超时。

最终 harness 在 `env -i` 隔离环境中驱动真实 `fa9a...` bundle，结果为 `REAL_BUNDLE_VERIFICATION_OK`：5 次 daemon/ACP 冷启动；25 条低频处理器真实回答且没有 Express 默认 404；冷 Voice 业务错误加 1 MiB 1009 与畸形 RSV1 后健康端点仍为 200；Web Shell/sandbox CSP；Hosted 400 → 409 → 200 `ACCEPTING`；Realtime 用量 `[11,20,40]`、预期 ignore reason、零协议错误；**8/8** SIGTERM 均 code 0。直接执行真实产物的 `workspace-agents-lazy.js` 也返回真实 manager、投影函数和相同的复用 runtime。宿主 Node `26.12.1` 冷启动中位数为 649 ms/195 ms，与上述 Docker A/B 口径独立，不能互相替代。

本机额外整仓 scripts 扫描**并非全绿**：6,237 通过、13 个文件中 35 失败、22 跳过。明确原因包括宿主 Python 3.6 不支持 `subprocess(text=)` 和 VM 专用 workload；不能笼统称噪声。原始环境敏感的 release/build-cache/serve-ab 用例，已用只读源码、Node 22 和正确隔离的 Git 环境复跑，目标失败场景均通过，含 current/base 的 serve-ab 对照。该 runner 汇总为 **218/219**，剩一项因刻意未挂 `.git` 而缺少 `ls-tree` 的元数据前提；该项已在普通宿主运行中通过。上述环境检查均不覆盖外部模型服务、远端 Hosted 控制面，也不覆盖 Windows/macOS 原生运行。

### 评审跟进：commit 后的响应归属与就绪口径

新增协议时序用例完整覆盖：取消 A → 提交 B 的输入 → 创建 B → A 的匿名 `client_cancelled` 迟到 → B 输出与真实完成。修复前实测 usage 为 `[22]` 而不是 B 自己的 `[40]`，因为 A 迟到的 usage 抢占 B 的记账并终结 B，随后也丢失 B 的输出。修复后，匿名非 `completed` 终帧会在计费及清除 active response 之前判为 `stale_response`。匿名 VAD、无 owner 时的 `invalid_response`、commit 处承重的 ownership 重置，以及连续 direct 轮次的匿名 `completed` fallback，仍由完整 45 项套件覆盖。

真实本地 WebSocket 重放已改为实际客户端取消后新 commit，不再只是为已有 active 注入一个没有 reset 的旧事件。结果仅记 B 的 `40` usage，完成 ID 为 `[resp-cancel-a, resp-cancel-b]`，匿名迟到取消只有一条 `stale_response` 忽略记录，B 的输出仍交付，协议错误为空。既有 `[11,20,40]`、全部 daemon 路由与退出场景亦保持通过。这些是本地真实 socket 的业务断言，不冒称已连接远端 Realtime 服务。

双语历史段落中的 `listenToReadyMs` 与「到就绪总耗时」已分别改称 `listenToStatusAnswerMs` 与「到首次 HTTP 应答的合计（历史口径）」。现在明确界定裸 200：它可以在 `channelLive: false` 时返回，因此旧样本不再用来推导完整就绪后移或改善。没有把历史样本改写成 `channelLive: true` 的观测；新 base 的 ACP-ready 数据单独由真实 true 载荷产生，仍是当前就绪判断的权威依据。

### commit 后归属守卫的复测（`4aceb0d93294`）

加入最终生产守卫后，再对同一 `d5f...` 基线做了 6 轮 AB/BA，仍以 `channelLive: true` 为准，12 次退出均为 0。pre-listen 保持 1,957,198 B / 108 chunks / 357 inputs；server 为 11,449,019 B（较 `fa9a...` 增加 120 B，较不变的基线 −50.55%）。本条生产 bundle 的 SHA-256 为 `564b2b1098e1f011c760085b909c11d43b9ce7d164f00e6920584b124c6415ed`。旧表与旧哈希仍明确归属 `fa9a...`，不改写成当前代码数据。

| 中位数                        |                      Base |               `4ace...` |                     差值 |
| ----------------------------- | ------------------------: | ----------------------: | -----------------------: |
| `processToListenMs`           |       645.5 ms（502–858） |     435.5 ms（375–549） |   **−210 ms（−32.53%）** |
| `runQwenServeToListenMs`      |          113 ms（98–118） |     136.5 ms（101–177） |  **+23.5 ms（+20.80%）** |
| Docker spawn → listen         |       914 ms（682–2,658） |       686 ms（556–831） |       −228 ms（−24.95%） |
| listen → 真实 ACP ready       | 3,821.5 ms（3,219–4,537） | 3,860 ms（3,093–4,011） |   **+38.5 ms（+1.01%）** |
| Docker spawn → 真实 ACP ready | 5,118.5 ms（3,901–6,201） | 4,596 ms（3,649–4,708） | **−522.5 ms（−10.21%）** |

listen→ACP-ready 的区间重叠明显，因此保留实测 +1.01%，但不据此宣称该阶段普遍改善或普遍回退；它与上一轮高负载下的方向不同，不能抹掉这种差异。完整样本落在 `.qwen/tmp/pr19907/ab-d5f4526-4aceb0d-startup.json`，包括首个 base 冷启动的 spawn/ACP 尖峰。

### 合入最新 main 后（`0e0ee5f3e497`，基线 `da271a25091a`）

新的基线是实际 merge parent，包含 settings、CLI 与 test collection 的同期变化，不承接旧臂数字。最终 allowlist 冲突合并了双方迁移，未恢复冗余例外。合并后生产 head 通过整仓 build/typecheck；两臂 bundle 均通过启动闭包检查，当前 head 另经完整真实环境验证。两臂 bundle 哈希分别为 `cfaec212b089970e9bc714c519e60cd98e45941ec9ddf15bdd4729683b0f5bd1` 和 `0854d1f0787b00b9a76c4028be46cbd14e21048d4b9705008e016ca7fadec2c0`。本次基线及合并树的 WebShellSidebar 行数问题仍红，是 base 侧已有问题；其独立上游修复不冒称为已合入。

| 静态面           |                       Base `da271...` |            合并后 `0e0...` |                                            差值 |
| ---------------- | ------------------------------------: | -------------------------: | ----------------------------------------------: |
| 监听前           | 4,270,134 B / 130 chunks / 649 inputs |    1,961,568 B / 108 / 358 |                         −2,308,566 B（−54.06%） |
| `run-qwen-serve` |               4,252,305 B / 128 / 647 |    1,943,739 B / 106 / 356 |                         −2,308,566 B（−54.29%） |
| `core-runtime`   |            11,305,139 B / 210 / 1,586 |        382,768 B / 28 / 99 |                        −10,922,371 B（−96.61%） |
| `server`         |            23,178,714 B / 426 / 3,053 | 11,481,749 B / 381 / 1,544 |                        −11,696,965 B（−50.46%） |
| 批量 ACP agent   |            14,952,990 B / 338 / 2,154 | 14,971,741 B / 422 / 2,158 | **+18,751 B（+0.13%；+84 chunks、+4 sources）** |

计时口径不变：真实 production/base 构建产物，均用 Node `22.23.5` 执行 `serve --port 0`，AB/BA 交错，独立 home/workspace，仅在实际状态载荷含 `channelLive: true` 后判 ready。12 次 `SIGTERM` 退出码均为 0。原始完整样本在 `.qwen/tmp/pr19907/ab-da271-0e0ee5-startup.json`，其 `arms[].source` 与上述提交一一对应。

| 中位数                        |                       Base |                  `0e0...` |                     差值 |
| ----------------------------- | -------------------------: | ------------------------: | -----------------------: |
| `processToListenMs`           |      730.5 ms（469–1,267） |       481.5 ms（371–716） |   **−249 ms（−34.09%）** |
| `runQwenServeToListenMs`      |         107.5 ms（68–310） |         158 ms（109–182） |  **+50.5 ms（+46.98%）** |
| Docker spawn → listen         |    1,420 ms（1,178–5,713） |       883 ms（753–1,269） |       −537 ms（−37.82%） |
| listen → 真实 ACP ready       |    4,826 ms（3,660–5,271） |   3,586 ms（3,230–5,631） | **−1,240 ms（−25.69%）** |
| Docker spawn → 真实 ACP ready | 6,219.5 ms（5,120–10,984） | 4,461.5 ms（3,983–6,900） | **−1,758 ms（−28.27%）** |

两臂完整范围均保留，因为极端 spawn/readiness 唤醒点并不相等。内层 serve 入口仍单列成本，ACP 底层 chunks 也再次增加，不能宣称 uniform win。本轮真实 ACP-ready 区间在重叠范围下缩短，而上一轮小幅增加；两个方向都没有被改写。精确 head 的真实 harness 再次返回 `REAL_BUNDLE_VERIFICATION_OK`，包括 25 条低频路由、冷 Voice 1009+RSV1 后健康、Hosted 400→409→200、编译后的 agents loader、Realtime `[11,20,40]` 与新增取消后 `[40]`，以及 8/8 SIGTERM code 0。

### 最终合并树与兼容收口（`a951a7a12a7`，基线 `c1fe73cca83`）

上游已包含 Sidebar 修复（#20204）与 sub-session readiness 修复（#20225），因此不再将两项工作表述为未完成。此处 isolated-launch 的赋值与 #20225 一致：worktree 谓词赋给当前目标已声明的 readiness 名称，而不是未定义的旧别名。完整 210 个 create-sub-session 用例通过，包含真实临时 Git worktree 的创建、marker 校验、调度与 relocation 拒绝后的清理。这里只做最小赋值修正，不删除 guard，也不增设 no-op 旁路。

其余合并冲突按语义归属处理：sanitizer 来自实际的 path utility，配置错误与 IDE context 来自各自的定义模块，原子写 mock 保持隔离，默认 bridge 保留全部三个具名 import。最终 allowlist 含 **131 个唯一、有序的遗留例外**。与其相关的 mock/default-bridge 85 个用例，以及 review 路径 48 个用例也全部通过。

合并树通过全量 build、全 workspace/integration typecheck、启动闭包、58/58 serve 边界、全部生产棘轮（4,251 个文件）。新增 isolated-worktree 场景使用真实文件系统与子进程群，不把主 checkout 假装成隔离工作区。当前 bundle SHA-256 为 `43da30114dc595897c8a0ee6266a203cf793218dc40f3f11137667fb6b35ef45`；独立重建的 base 为 `773ac28f2e6fb6896a1b4a96dcff14f460af33ee9886721e7bb919ba0aa82e4f`。

| 静态面           |                        Base `c1fe...` |             当前 `a951...` |                                                差值 |
| ---------------- | ------------------------------------: | -------------------------: | --------------------------------------------------: |
| 监听前           | 4,270,844 B / 132 chunks / 649 inputs |    1,961,742 B / 108 / 358 |                             −2,309,102 B（−54.07%） |
| `run-qwen-serve` |               4,253,015 B / 130 / 647 |    1,943,913 B / 106 / 356 |                             −2,309,102 B（−54.29%） |
| `core-runtime`   |            11,305,116 B / 214 / 1,586 |        382,942 B / 28 / 99 |                            −10,922,174 B（−96.61%） |
| `server`         |            23,185,768 B / 431 / 3,053 | 11,482,882 B / 382 / 1,544 |                            −11,702,886 B（−50.47%） |
| 批量 ACP agent   |            14,953,846 B / 342 / 2,154 | 14,973,820 B / 422 / 2,158 | **+19,974 B（+0.13%；+80 chunks、+4 sources）\*\*** |

计时基线是本 head 的实际 merge parent `c1fe73cca83a96a9791fd9a72951c1d65ae44ead`，而非旧 snapshot。以 Node `22.23.5` 执行六轮 AB/BA 交错启动，`serve --port 0` 配独立 home/workspace，仅在实际返回 `channelLive: true` 时判 ready。12 次运行均正常退出，没使用强杀；完整数据在 `.qwen/tmp/pr19907/ab-c1fe73-a951a7-startup.json`，`arms[].source` 与上述提交完全对应。

| 中位数                        |                      Base |                      当前 |                    差值 |
| ----------------------------- | ------------------------: | ------------------------: | ----------------------: |
| `processToListenMs`           |       501.5 ms（455–624） |       415.5 ms（350–477） |   **−86 ms（−17.15%）** |
| `runQwenServeToListenMs`      |           83 ms（69–117） |         113 ms（101–148） |   **+30 ms（+36.14%）** |
| Docker spawn → listen         |       741 ms（667–5,786） |       659.5 ms（529–818） |     −81.5 ms（−11.00%） |
| listen → 真实 ACP ready       |   3,355 ms（3,134–3,898） | 3,387.5 ms（2,848–3,775） |  **+32.5 ms（+0.97%）** |
| Docker spawn → 真实 ACP ready | 4,245.5 ms（3,992–8,920） |   4,061 ms（3,500–4,472） | **−184.5 ms（−4.35%）** |

ACP-ready 区间存在重叠样本，所以保留实测的 +0.97%，不把它写成确定性的阶段回退。内层 serve 入口的 +30ms 和 +80 个 ACP chunks 仍是明确的代价；spawn→listen 与整体 spawn→ACP-ready 在本样本中有更明显收益。历史各轮本来就存在两个方向，均不抹成单一「全面加速」叙事。

精确 `a951...` bundle 的真实 harness 再次返回 `REAL_BUNDLE_VERIFICATION_OK`：5 次冷 daemon/ACP；25 个低频处理器均真实回答而无 Express 默认 404；冷 Voice 异常加 1009/RSV1 后 `/health` 为 200；Web Shell 与 sandbox CSP；Hosted 400→409→200 `ACCEPTING`；编译产物 lazy agents 返回真实 manager 与相同复用 runtime；Realtime usages `[11,20,40]`；commit 后旧取消终帧下 `[40]`、`[resp-cancel-a,resp-cancel-b]`、B 的输出及唯一预期 stale ignore 均保留；SIGTERM 8/8 为 0。前一份 sandbox run 在 head 前进后为 `cancelled`，不表示通过，当前 head 仍需新报告。以上本地 WS 是实际传输与业务实现，不声称已连接外部模型或远端 Hosted 控制面。
