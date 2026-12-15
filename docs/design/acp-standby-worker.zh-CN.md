# 预热无 Workspace 绑定的 ACP Standby Worker

[English](acp-standby-worker.md) | [简体中文](acp-standby-worker.zh-CN.md)

## 问题与目标

在 `qwen serve` 中，任何冷 workspace 创建首个会话（`POST /session` 或 `POST /session/:id/load`），或者其 ACP channel 意外退出/空闲回收后重建时，都必须同步 spawn 一个新的 `qwen --acp` 子进程，并完整支付 Node 启动、ESM/bundle 加载、CLI bootstrap 及 ACP `initialize` 握手耗时，之后才能执行 `session/new` 或 `session/load`。Issue `#19444` 在 Linux 宿主机实测冷启动耗时约 1.1–1.4 秒；本机 Apple Silicon 上通过 `qwen.daemon.channelStartupProfile` 实测 `packages/cli/dist/index.js --acp` 总计约 620 ms，其中 **84% 以上（约 506 ms）** 消耗在与 workspace 无关的进程启动与重型模块导入（`processToProfilerReadyMs` + `geminiImportMs` + `acpImportMs`），而与 workspace 相关的配置加载与初始化仅占约 82 ms。

Issue `#19459` 已落地 `#19444` 的 Direction 1（消除 worktree 双次初始化）。本设计落地 Direction 2：在 `qwen serve` 中维护最多 1 个与 workspace 解绑、已完成重型模块加载的 ACP standby 子进程，使任意兼容的冷 workspace 在亚毫秒级认领后直接跳过 Node 启动与模块加载税，同时严格守住多 workspace 隔离边界，并兼顾 `#19448` 的空闲常驻内存回收目标。

## 架构方案：Pre-Bind 模块预热型 Standby

### 为何选择 Pre-Bind 而非 Post-Initialize Rebind

若让 standby 子进程预先跑完 `loadSettings()`、`loadCliConfig()`、`initializeApp()`、`runAcpAgent()` 和 `initialize`，则该进程已经把 `this.config.getTargetDir()`、`this.settings`、`SettingsWatcher`、bootstrap MCP/extensions/hooks/skills/memory 发现、folder trust 以及 `initialize` 阶段的能力协商（`privateParentCapability`、`sameHostStaging`、`delegateReadTextFileToClient`）全部锚定到启动目录。在 `initialize` 之后重新绑定这些状态不仅需要修改 `acpAgent.ts` 中数十处目标目录读取点、极易引发跨 workspace 污染，而且待机期间的 RSS 占用也明显更高。

因此本方案选择将 standby 子进程停驻在 **重型模块预导入完成之后、任何 workspace 相关 bootstrap 之前**：

1. `cli.ts` 加载 `llm.js`（消化 `geminiImportMs`）。
2. 在 `llm.tsx:main()` 入口处——早于 `preResolveHomeEnvOverrides()`、`parseArguments()`、`loadSettings()`、`loadCliConfig()`、`initializeApp()` 与 `runAcpAgent()`——当检测到 `QWEN_CODE_PRIVATE_ACP_STANDBY_TOKEN` 并立即从 `process.env` 中清除后，子进程预导入 `./core/initializer.js` 与 `./acp-integration/acpAgent.js`。
3. 子进程向 `stdout` 写入一行就绪帧（`{"qwenAcpStandbyReady":1,"pid":<pid>}\n`），并在 `stdin` 上等待单行受鉴权的 bind 帧。
4. 待机期间不读取任何 workspace 的 `.qwen/settings.json`、`.env`、hooks、skills、MCP 服务器、git 元数据、folder trust、`$/auth` 凭证，也不启动任何文件 watcher。
5. 认领时，daemon 发送单行 bind 帧，携带目标 `cwd` 与本次 channel 专属的新鲜私有能力。子进程使用恒定时间比较校验 standby token，调用 `process.chdir(cwd)`，重置 ACP 启动性能打点锚点（避免把待机时长计入启动耗时），输出 `{"qwenAcpStandbyBound":1}\n`，无损交回 `stdin`/`stdout`，随后执行完全未改动的原生 `preResolveHomeEnvOverrides() -> parseArguments() -> loadSettings() -> loadCliConfig() -> initializeApp() -> runAcpAgent()` 流程。

经源码核查，`cli.ts` 以及 `packages/cli/src`、`packages/core/src` 生产代码中没有任何模块顶层固化 `process.cwd()` 的常量，因此 bind 之后的执行状态与直接在目标 workspace 冷启动完全一致。

## 协议与握手细节

协议常量统一定义在 `packages/acp-bridge/src/standby-channel-pool.ts`（导出为 `@qwen-code/acp-bridge/standbyChannelPool`）：

- 环境变量触发器（daemon 私有，读取后立即从 `process.env` 删除）：`QWEN_CODE_PRIVATE_ACP_STANDBY_TOKEN`（32 字节随机十六进制）。
- Child -> Parent 就绪帧：`{"qwenAcpStandbyReady":1,"pid":<number>}\n`
- Parent -> Child 绑定帧：
  ```json
  {
    "qwenAcpStandbyBind": 1,
    "token": "<32-byte-hex>",
    "cwd": "<canonical-workspace-cwd>",
    "privateParentCapability": "<fresh-32-byte-base64url>",
    "conversationsRuntime": false,
    "externalToolGuard": "required-v1",
    "externalToolGuardProvider": "attached-v1"
  }
  ```
- Child -> Parent 确认帧：`{"qwenAcpStandbyBound":1}\n`（若失败则输出 `{"qwenAcpStandbyBound":0,"error":"<reason>"}\n` 后非零退出）。

### Fail-Closed 与流交接不变量

- Token 校验使用等长 UTF-8 缓冲区的 `crypto.timingSafeEqual`。任何缺失、超长（> 16 KiB）、非法 JSON 或未授权的 bind 帧均立刻以退出码 `1` 终止子进程。
- 待机期间子进程安装临时 `SIGTERM`/`SIGINT` 处理器调用 `process.exit(0)`（收到 `stdin` EOF 同样退出 `0`），确保 `ProcessRegistry.shutdown()` 回收未认领的 standby 时干净退出，不会触发 `ProcessExitError`；认领成功后立即卸载该临时处理器，交由正常 ACP 生命周期接管。
- 子进程在 `process.stdin` 上通过 `readable`/`read()` 精确读取至首个 `\n`，把可能粘包的多余字节通过 `unshift()` 放回 `process.stdin`，卸载监听器并 `pause()` 后才写出 `qwenAcpStandbyBound`。父进程在收到 `qwenAcpStandbyBound` 之前不会把 `child.stdin`/`child.stdout` 包装进 `ndJsonStream`，也不会发送 ACP `initialize`，彻底避免丢帧与流状态错乱。
- 任何认领异常（超时、提前退出、`chdir` 失败）均会销毁该 standby 子进程，并透明降级为标准按需冷启动。调用方 `signal` 中止则**抛出**，被取消的 spawn 直接 reject，不会再尝试冷启动。

## 隔离边界与兼容性矩阵

`computeStandbyFingerprint()` 对以下完整输入计算确定性 SHA-256 摘要：

- `execPath`（`process.execPath`）
- `cliEntry`（解析后的 CLI 入口脚本）
- `nodeArgs`（过滤后的 `process.execArgv` 及由 `childHeapPolicy` 或 `getAcpMemoryArgs()` 推导的堆与 GC 参数）
- `cliArgs`（`['--acp', ...extraArgs]`）
- `pipeLimits`（`NdJsonStreamLimits` 全部数值上限字段）
- `scrubbedEnv`（经 `scrubChildEnv()` 清洗后的完整排序键值对，仅排除 5 个每-channel 临时私有 key：`PRIVATE_ACP_CAPABILITY_ENV`、`PRIVATE_CONVERSATIONS_RUNTIME_ENV`、`PRIVATE_EXTERNAL_TOOL_GUARD_ENV`、`PRIVATE_EXTERNAL_TOOL_GUARD_PROVIDER_ENV` 与 `PRIVATE_ACP_STANDBY_TOKEN_ENV`）

**仅当 `standby.fingerprint === targetFingerprint` 时才允许认领**。

预热时会通过冷启动同一个 `prepareAcpChildLaunch()` 辅助函数套用 daemon 的**共享** `childEnvOverrides`（MCP 客户端预算、MCP 预算模式、CDP 隧道开关、外部工具守卫标记）。否则，被共享 overrides 删除的键（例如环境里自带的 `QWEN_SERVE_MCP_BUDGET_MODE`）会留在 standby env 中、却不在认领 env 中，两侧指纹永远不可能相等 —— standby 就成了死开关。每-channel 私有键仍排除在摘要之外，改由 bind 帧投递。

### 与既有 bridge preheat 的分工

`qwen serve` 本就会为其**绑定** workspace 预热一条 channel（`startBridgePreheat`），因此该 workspace 的首个会话无论是否开启 standby 都不付冷启动成本。standby 覆盖的是 preheat 覆盖不到的场景：第二个或动态注册的 workspace，以及 channel 已退出/被回收的 workspace。因此在单 workspace 的 daemon 上，standby 会多出一个空闲子进程；下面的空闲 TTL 与容量让位规则限定了这份成本。

| 维度                                                                                                                 | 不匹配 / 变化时的行为                                                                                                                            |
| -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Workspace `.env` 覆盖（代理、API Key、`QWEN_HOME`、`QWEN_RUNTIME_DIR`、`QWEN_CODE_MEMORY_BASE_DIR`、任意自定义变量） | 清洗后完整 env 的 SHA-256 不同 -> 自动降级为按需冷启动                                                                                           |
| 用户/系统级 `advanced.runtimeOutputDir` 配成**相对路径**                                                             | 预热侧以中性目录为锚、认领侧以各 workspace 为锚，`QWEN_RUNTIME_DIR` 永不可能相等：构造池时直接跳过预热并打 `info` 诊断，不再停驻无法认领的子进程 |
| `extraArgs` / 执行引擎（如 `--acp-execution-engine managed`）                                                        | `cliArgs` 不同 -> 自动降级为按需冷启动                                                                                                           |
| `childHeapPolicy` 堆上限 / `NODE_OPTIONS` / `execArgv`                                                               | `nodeArgs` 或 env 不同 -> 自动降级为按需冷启动                                                                                                   |
| `pipeLimits`                                                                                                         | 指纹不同 -> 自动降级为按需冷启动                                                                                                                 |
| `privateParentCapability`、`conversationsRuntime`、`externalToolGuard`、`externalToolGuardProvider`                  | 通过受鉴权 bind 帧逐次注入为局部变量，绝不写回 `process.env`                                                                                     |
| `delegateReadTextFileToClient`、`sameHostStaging`                                                                    | 认领后在标准 ACP `initialize` RPC 中按各 workspace bridge 独立协商                                                                               |
| `cwd` / workspace trust / `.qwen/settings.json` / skills / MCP / hooks / git                                         | 全部在 `process.chdir(targetCwd)` 之后的正常 bootstrap 中加载                                                                                    |
| 子进程 `stderr` 诊断前缀 `[serve pid=... cwd=...]`                                                                   | 认领瞬间原子切换为 `[serve pid=... cwd=<targetCwd>]` 并接入调用方的 `onDiagnosticLine`                                                           |
| 多个冷启动并发竞争同一 standby                                                                                       | 同步状态跃迁 `ready -> claiming`；仅首个调用方认领成功，其余并发调用方立即降级冷启动                                                             |

## 生命周期、容量让位、回收与容错

- **单槽上限**：池内最多持有 **1** 个 standby 进程（`maxStandby = 1`）。
- **中性待机目录**：在 `os.tmpdir()` 下创建 daemon 私有空目录（权限 `0700`）作为 standby 启动 `cwd`，池销毁时删除；绝不触碰任何用户 workspace 目录。
- **`ProcessRegistry` 统一托管**：standby 子进程通过 daemon 共享的 `ProcessRegistry` 预留并托管（`ownsProcessTree: true`），确保 daemon `shutdown()` 与二次信号 `killAllSync()` 下零孤儿/僵尸进程。认领时直接转移既有 `TrackedChildProcess` 所有权给返回的 `AcpChannel`，不额外增加 `committedProcessCount`。
- **内存与容量优先让位（呼应 `#19448`）**：
  - 当 `childHeapPolicy` 建模的 `maxConcurrentChildren <= 1` 或 `committedProcessCount + 1 > maxConcurrentChildren` 时，跳过预热。
  - 当按需冷启动（例如不兼容 workspace 或 standby 仍在预热中）触发 `childHeapPolicy` 拒绝时，`createSpawnChannelFactory` 优先驱逐 standby 子进程并等待其 `registryReleased`，之后才对活跃 workspace 执行 `reclaimIdleChild` 或返回 `AcpChildCapacityExceededError`。
  - 该驱逐发生在 `createSpawnChannelFactory` 内部、调用 `reclaimIdleChild` **之前**；`idle-acp-reclamation.ts` 本身零改动，其唯一调用方就是这个 `reclaimIdleChild` 钩子。
  - 空闲的 ready standby 超过 `idleTtlMs`（默认 5 分钟）后自动退出回收，避免长期空闲的 daemon 持续占用 standby 内存。
- **延迟预热与异步补热**：
  - 首次预热在 serve runtime 就绪后延迟 `initialWarmupDelayMs`（默认 1,500 ms）执行，不阻塞 daemon `/health` 就绪、不与启动期抢占 CPU。
  - 认领成功后，延迟 `replenishDelayMs`（默认 500 ms）异步补热下一个 standby。
- **失败退避与熔断**：
  - 连续预热失败（spawn 异常、ready 超时、异常提前退出、launch spec 或 stderr sink 抛错）采用指数退避（`2 s -> 4 s -> 8 s -> 16 s`），第 5 次连续失败即熔断；只有调高 `maxConsecutiveFailures` 才可能排到 `32 s`/`60 s`。
  - standby 真正 ready 或被成功认领时解除熔断；按需冷启动成功只允许一次**限频**的恢复探测（`recoveryProbeCooldownMs`，默认 60 s）——冷启动成功只证明 CLI 能启动，不证明该 standby 能就绪，因此无法认领的 spec 不会随每个会话无限重试。预热失败绝不影响主会话创建路径与 daemon 健康状态。

## 运行时与测试隔离开关

- `createSpawnChannelFactory()` 默认**不创建** standby 池，仅在显式传入 `standbyPool` 时启用，因此所有既有单元测试及单子进程调用方（CLI、IDE、channels）完全不受影响。
- 在 `runQwenServe` 中：
  - 仅在 `!deps.bridge`、`opts.profile !== 'hosted-harness'`、`shouldPreheat` 为 true（在 `VITEST_WORKER_ID` 存在或 `deps.preheatBridge === false` 时默认为 `false`），且环境变量 `QWEN_SERVE_ACP_STANDBY` 未设为 `'0'`/`'false'`/`'off'`/`'no'` 时启用。
  - 可通过 `QWEN_SERVE_ACP_STANDBY=0` 随时关闭（也用于 A/B 基线对照实测）。

## 改动范围与消费者

- `packages/acp-bridge/src/standby-channel-pool.ts`（新增，导出为 `@qwen-code/acp-bridge/standbyChannelPool`）
- `packages/acp-bridge/src/spawnChannel.ts`（接入可选 `standbyPool` 及共享 channel 构造辅助函数）
- `packages/cli/src/acp-integration/acp-standby-handoff.ts`（新增，子进程侧模块预导入与 bind 握手；因 `utils/` 禁止向上导入，故置于 ACP 领域目录）
- `packages/cli/src/utils/acp-startup-profiler.ts`（认领后重置启动耗时打点锚点）
- `packages/cli/src/llm.tsx`（在 `preResolveHomeEnvOverrides` 之前接入 standby 停驻与绑定）
- `packages/cli/src/serve/acp-standby-controller.ts`（新增，serve 侧池装配、中性临时目录、生命周期与 shutdown/killAllSync 接入）
- `packages/cli/src/serve/run-qwen-serve.ts`（极简接入三处 `createSpawnChannelFactory`、`reclaimIdleChild`、runtime 就绪与 shutdown/killAllSync）
- `packages/acp-bridge/src/session-control-plane.ts`：**零改动**（新增 0 行）。

## 验证与验收标准

1. 单元测试（`standby-channel-pool.test.ts`、`acp-standby-handoff.test.ts`、`acp-standby-controller.test.ts`）：
   - 预热就绪、认领、`cwd` 切换、单次能力投递及异步补热完整链路。
   - 指纹不匹配自动降级（env 覆盖、`extraArgs`、`pipeLimits`、`executionEngine`）。
   - 并发冷启动竞争单个 standby 槽（仅首个胜出，其余立即降级冷启动）。
   - Fail-closed token 拒绝、超长/畸形 bind 帧、`chdir` 失败降级、认领超时降级。
   - 容量让位：`childHeapPolicy` 满额时优先驱逐 standby，再触发活跃 workspace 回收。
   - 连续崩溃指数退避与熔断；空闲 TTL 自动回收；`warming`/`ready`/`claiming` 状态下 `shutdown()` 与 `killAllSync()` 干净回收。
2. 真实进程无 mock A/B 验证（运行 `node packages/cli/dist/index.js serve`）：
   - 对比 `QWEN_SERVE_ACP_STANDBY=0`（基线）与开启 standby 预热时，冷 workspace 首次 `POST /session` 的真实端到端耗时（ms）。
   - 验证连续建会话、不兼容 `.env` workspace 安全降级，以及 `SIGTERM` 关闭 daemon 后零残留子进程。
