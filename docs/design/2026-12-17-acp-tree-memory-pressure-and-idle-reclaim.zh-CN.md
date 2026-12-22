# ACP 进程树内存压力与空闲 ACP 通道主动回收

[English](2026-12-17-acp-tree-memory-pressure-and-idle-reclaim.md) | [简体中文](2026-12-17-acp-tree-memory-pressure-and-idle-reclaim.zh-CN.md)

状态：已在 PR #21008 实现（分支 `perf/issue-8051-acp-tree-pressure-idle-reclaim`）。设计基线：`a74776e471e944fd448f194f02a8f933cd35b725`。

## 1. 问题背景

Issue [#8051](https://github.com/QwenLM/qwen-code/issues/8051) 跟踪多 workspace daemon 的有界资源使用，Issue [#17888](https://github.com/QwenLM/qwen-code/issues/17888) 报告长期运行的 `qwen serve` daemon 可能成为主机 OOM killer 的首选目标，同时缺少可用的内存信号。

当前基线仍有两个高确定性缺口：

1. `packages/cli/src/serve/daemon-memory-pressure.ts` 只评估 daemon 根进程。`runtime.memory.children.rssBytes` 已聚合采样的 ACP 子进程，但 `runtime.memory.pressure` 和周期性 detached 会话回收触发条件都忽略它们。在受限 cgroup 下，根进程报告 `normal` 时多个 ACP 子进程可能已占用数 GB。
2. 零会话 ACP 子进程在两种已记录情形下会比“排空即回收”的预期滞留更久：完成的 preheat 或 workspace `ensure()` 会让 primary 通道按 `ENSURE_KEEP_ALIVE_MS`（10 分钟）保活；显式设置正的 `--channel-idle-timeout-ms` 会按配置保活任意通道。PR2 容量回收只在准入打满时运行（`admit`/`enforce` 且 committed 数量达到上限），缺少稳态下的主动巡检。

### 现场观测（2026-12-17，本机 4170 daemon，`v0.30.3`）

- 25 个注册 workspace，3 个 workspace 上共 44 个活跃会话（`qwen-code` 24 会话 / 4 个子进程，`qwen-code-x1` 19 会话 / 3 个子进程，primary 工作 workspace 1 会话 / 1 个子进程）。
- 该快照有 8 个存活 ACP 子进程（不是 7 个），多次读取合计约 5.6–6.1 GiB RSS（单个约 400–933 MiB），累计 3,822 次 major GC、停顿 101.7 秒。daemon 根进程约 1.3 GiB RSS；`runtime.memory.pressure` 报告 `normal`、`source: "heap"`、`ratio ≈ 0.16–0.17`、`mode: "observe"`。
- 观测到的每个 ACP 子进程都托管活跃会话，当时没有零会话子进程。分片来自 `--max-sessions-per-child` 默认值 8：一个 workspace `ceil(24 / 8) = 4` 个子进程，另一个 `ceil(19 / 8) = 3` 个，而不是空转空闲通道。
- 零会话通道只会通过上述机制滞留（primary 的 10 分钟软保活，或显式正 `channelIdleTimeoutMs`）；在默认 `channelIdleTimeoutMs = 0` 下，通道工作排空后空闲定时器会立即回收空通道。非零会话子进程因活跃会话或保留中的后台任务会话而受保护。
- 单个子进程 348–933 MiB RSS 来自每子进程最多复用 8 个会话、较大的会话历史/转录以及宽松的子进程 heap 上限；heap 高水位显示部分子进程已提交旧生代接近 920 MiB。

## 2. 目标与非目标

目标：

- 增加进程树内存压力读数，将根 RSS 与已采样的 ACP 子进程 RSS 相加，保持既有仅根进程 `DaemonMemoryPressure` 契约，并区分 cgroup `constrained` 与裸金属 `host` 分母。
- 在内存压力回收中使用进程树读数，使根压力仍为 `normal` 时 hard/critical 的进程树压力也能释放 detached 会话。
- 增加安全的零会话 ACP 通道周期巡检，支持可配置最小空闲时间、显式禁用开关，并复用既有 bridge 候选守卫和 daemon 活动门禁；在 hard/critical 进程树压力下巡检阈值降为 0。
- 沿用 daemon 既有优雅关闭路径：巡检运行在既有 5 秒 metrics sampler 定时器上（`unref()` 并在 dispose 时清除），bridge 关闭中时候选查询会拒绝回收。

非目标：

- 不改变仅根进程的 `runtime.memory.pressure` 对象形状及其 issue 语义。
- 不关闭有会话、被订阅、恢复中或忙碌的会话；不改变会话 reaper 默认值；不关闭仍有待办工作的通道。
- 不增加新持久化、路由或第二个定时器循环；不释放 workspace 注册表/服务。
- 不宣称聚合子进程 RSS 是精确值：它仍对各子进程的 MCP 后代是下限、对共享页是重复计数。

## 3. 设计

### 3.1 进程树压力信号（`daemon-memory-pressure.ts`、`daemon-status.ts`）

新增导出类型 `DaemonTreeMemoryPressure` 与函数 `computeDaemonTreeMemoryPressure(input)`：

- 输入：`rootRssBytes`、`childrenRssBytes`、`childrenSampled`、`activeAcpChildren`、`heapUsedBytes`、`availableBytes`、`availableMemorySource`（`'constrained' | 'host'`）、可选 `heapLimitBytes`。
- 输出：`level`、`ratio`、`source`、`treeRssBytes`、`rootRssBytes`、`childrenRssBytes`、`treeRssRatio`、`availableBytes`、`availableMemorySource`、`childrenSampled`、`activeAcpChildren`、`coverageComplete`。
- `level` 按与根压力相同的阈值对 `max(treeRssRatio, rootHeapRatio)` 分级。`coverageComplete` 为 `childrenSampled >= activeAcpChildren`；为 false 时子进程之和只是下限。
- `availableMemorySource` 原样携带：`constrained` 下分母是 OOM killer 执行的 cgroup 上限；`host` 下该比例只是整机压力的下限。
- 子进程 RSS 非法时只淘汰 RSS 侧（source 变为 `heap` 或 `unknown`），与既有不可用分子规则一致。

`runtime.memory.treePressure` 是增量字段，仅在 `children.sampled > 0` 时出现。没有任何子进程贡献读数时省略该字段，`runtime.memory.pressure` 保持根进程读数；既有精确形状状态测试与 `Object.keys(pressure)` 锁定保持不变。

`summarizeManagedChildMemory(runtimes)` 将去重的活跃 bridge 聚合为 `{ rssBytes, sampled, activeAcpChildren }`，供 metrics sampler 使用，同时不改变 `aggregateManagedChildResources` 的既有返回契约。

### 3.2 压力回收（`daemon-memory-pressure.ts`、`run-qwen-serve.ts`）

`reclaimDetachedSessionsUnderMemoryPressure` 新增可选 `children` 与 `availableMemorySource`。提供时按进程树压力分级；省略时行为与既有契约逐字节一致。sampler 每个 5 秒 tick 计算子进程摘要并连同已解析的预算口径传入。hard/critical 进程树压力现在即使根进程单独报告 `normal` 也能释放 detached 保留会话。

### 3.3 空闲 ACP 通道主动巡检（`idle-acp-reclamation.ts`、`server.ts`、`run-qwen-serve.ts`）

`createIdleAcpReclamation(options)` 返回 `{ reclaim, sweep }`；`createIdleAcpReclaimer(options)` 保留为兼容包装导出。

巡检安全不变量与 PR2 的 idle 通道一致：

- Runtime 归属门禁：已注册且 active 的 entry、当前 runtime、未关闭、受信任、provenance 为 existing/未设置、bridge 归属本 daemon、且 bridge 支持 `reclaimIdleChannel`。
- 必须能观测到 workspace 活动且全为 0（`sessions`、`activePrompts`、`pendingSessionStarts`、`acpConnections`、`memoryTasks`、`channelWorkers`、`voiceSessions`、`workspaceRuntime`）；缺少观测不等于 0。
- bridge 的 `getIdleChannelCandidate()` 是零会话/无待办/无恢复/无预留的权威检查；回收前立即重新获取候选项并按 channel ID、runtime epoch、`lastUsedAt` 比对。
- `lastUsedAt` 超过 `minIdleMs`（`now - lastUsedAt >= minIdleMs`）；负数或非有限阈值与已中止信号不回收；重叠的巡检调用合并到在飞 Promise；每次巡检每个合格 runtime 最多回收一个候选项。

配置：`--idle-acp-reclaim-after-ms` / `idleAcpReclaimAfterMs`。

- 默认 `300000`（5 分钟）。`0` 完全禁用巡检。显式正的 `channelIdleTimeoutMs` 会把有效阈值抬到至少该值（`resolveIdleAcpReclaimAfterMs`），因此巡检不会缩短运维配置的保活时间。
- 校验为非负整数；由完整 CLI、fast path 和 managed-local 前门参数透传。
- 接入既有 5 秒 metrics sampler，带 30 秒节流；hard/critical 进程树压力绕过节流并传入 `minIdleMs: 0`。
- 优雅关闭：没有新增定时器；sampler 自身 `unref()` 且 dispose 时清除，bridge 关闭中时候选查询会拒绝回收。

## 4. 约束与风险

- 文件行数棘轮：超限大文件（`run-qwen-serve.ts`、`server.ts`）仅做小幅净增；逻辑放在较小的 `daemon-memory-pressure.ts` / `idle-acp-reclamation.ts` 模块。既有超大测试文件不改动；新测试放在同目录新文件。
- 采样覆盖：只有 watcher 或分片选择预热了子进程 RSS 读数时才报告进程树压力；缺少 `treePressure` 表示“未采样”，不是“正常”。
- 重复/漏计口径仍在：逐进程 RSS 相加会重复计算共享页，并遗漏各子进程的 MCP 后代。
- `channelIdleTimeoutMs` 语义不变。巡检只处理 bridge 确认为空闲且空闲时间超过阈值的通道，永不关闭会话。
- 旧 daemon 消费方会忽略增量 `treePressure` 字段；本切片不修改 SDK 公共类型文件。

## 5. 验证计划与验收标准

- `daemon-memory-pressure.test.ts`：进程树 RSS 求和分级、heap 与 rss 来源选择、`availableMemorySource` 透传、不完整覆盖、非法子进程 RSS 淘汰，以及 `summarizeManagedChildMemory` 去重/存活门禁/上限。
- `daemon-memory-pressure-reclamation.test.ts`：子进程 RSS 在根进程正常时触发 hard 压力回收；省略子进程数据保持仅根进程行为。
- `daemon-status.tree-pressure.test.ts`：无子进程采样时省略；报告根+子进程算术与 `constrained`；部分采样的 `host` 来源与不完整覆盖；既有状态精确形状测试保持绿。
- `idle-acp-reclamation.test.ts`：空闲年龄过滤与最旧优先排序、零阈值、重叠合并、忙碌/缺少观测/无归属/排空跳过、非法/中止输入、候选复核，以及巡检独立于 child-heap policy 模式。
- `serve-option-validation.idle-acp.test.ts`、`fast-path.test.ts`、`managed-local-frontdoor-options.test.ts`：新选项校验、解析与前门透传。
- 构建受影响包，运行定向 vitest 套件、typecheck、eslint 与 prettier 检查。
