# Daemon 性能热点治理（v0.30.3 后续）

[English](2026-12-16-daemon-hotspot-performance.md) | [简体中文](2026-12-16-daemon-hotspot-performance.zh-CN.md)

**状态：** 已在 PR #20937（`perf/daemon-hotspots-integrated`，2026-12-16）完成实现与集成。全部四个平台（`x64-linux`、`riscv64-linux`、`arm64-linux`、`arm64-darwin`）的 `qwen-session-scan` 二进制均已同步并通过嵌入源码摘要校验（`14/14`）。

## 问题陈述

在一台托管 24 个工作区、39 个活会话、31 路并发活跃 prompt 的主机上，对 `qwen serve` `v0.30.3` 连续 10.5 小时真实运行观测，暴露出此前 v0.30.3 优化未覆盖的多处稳定热点。仅主工作区的 `chats/` 目录就有 11,673 个文件、15.7 GB（4,403 个 `.jsonl` 会话文件；单个最大会话文件 906.9 MB）。

实测基线（`runId=3213747588012c3ba502c760e011d432`）：

- **会话列表与目录查询主导 HTTP 耗时。** `GET /workspaces/:ws/sessions` 累计 1,166.0s（占全部明文 HTTP 耗时 34.1%）；仅主工作区 2,542 次请求就耗时 1,006.5s，P50 357ms、P95 867ms、最大 3,995ms。`POST /sessions/catalog` 累计 802.5s（23.5%），6,712 次全部为 `200`，零 `304`。`If-None-Match` 条件请求在 `&view=organized&size=100` 下命中 `304` 仍需 126ms。
- **会话加载与转录读取开销大。** `POST /session/:id/load` 累计 262.0s（P95 2,619ms），`GET /session/:id/turn-index` 累计 255.7s（P95 864ms；1,481 次、零 `304`），`GET /session/:id/transcript` 累计 221.7s（1,872 次、零 `304`）。日志中存在同毫秒并发重复请求。
- **结构化 ACP 工具结果绕过字节预算。** ACP 入站共 1,848,193 帧 / 1.11 GB；全部 28 条超大帧（350KB–1.16MB）均来自 `tool=agent` 的 `tool_call_update` 且 `rawOutput` 为对象型。6 个 ACP worker 总 RSS 达 4.48–4.72GB，累计 2,305 次 Major GC（62.1s STW）及 21 次超过 1s 的 event-loop 冻结（最坏 53.99s）；daemon 主进程 heapUsed 峰值 1.10GB、event-loop 最大延迟 1,294ms。
- **`ui_telemetry` 撑大会话与索引。** 当前 `v0.30.3` 新会话中，`system:ui_telemetry` 占 70–79% 行数与 30–46% 字节（如 24.0MB 会话中 15,690 行有 12,046 行为 telemetry）。每条 telemetry 都带 UUID 进入主链，把 `.prompt-time.json` 的 prefix UUID bloom 撑到 171–209KB，把 `.v4.json` 索引撑到 3.36MB。
- **Worker 与状态接口内存压力。** 常驻 Rust `qwen-session-scan worker` 占 ~354MB RSS（351MB `RssAnon`）、24 个 OS 线程。`GET /daemon/status` 单次返回 123,918 字节（其中 108.8KB、88% 为 180 点 `runtime.metrics.series`），每 5s 被轮询一次（共 5,417 次），且 `detail=summary` 与完整版返回完全一致。
- **Worktree 会话创建慢。** 18/18 次 `POST /session` 均创建 worktree，耗时 4.2–11.0s（P50 4,598ms）。其中 `Loaded always-on context` → `session spawned` 仅 113–351ms，95%+ 时间耗在 worktree 创建与启动前置链路。
- **Live discovery 永久校验错误死循环。** HTTPS 监听导致每 ~23s 报一次 `Live discovery URL must be a loopback HTTP URL`（共 1,611 条 WARN），重试队列未丢弃永久校验失败项。

## 目标与非目标

### 目标

- 消除会话列表/目录查询中可避免的重复计算与 worktree stat 风暴，同时保留 ETag、分页、organized 视图、archived/alphabetical 排序与恢复预览契约。
- 用确定性的 JSON 字节预算约束全部结构化 ACP `rawOutput` 载荷，且不破坏 shell、`mcp_app` 或 A2UI 契约。
- 为 transcript 与 turn-index 读取提供条件 `304` 快路径、有界响应缓存、请求级 single-flight 与 flush 合并，且不削弱鉴权/runtime 归属校验。
- 把高频 `ui_telemetry` 从主对话链迁入带围栏的独立 sidecar，同时保持新旧读取端、usage 汇总、rewind/delete/archive/fork 及原生/JS 语义一致。
- 在不改变 `--threads` 与 one-shot parity 契约的前提下降低扫描 worker 内存与默认线程数。
- 保持 `/daemon/status` 摘要紧凑，同时允许图表显式请求完整历史（`metricsSince`）。
- 让永久性 live-discovery 校验失败不再反复重试与刷日志。
- 减少 worktree 创建链路中冗余的串行 git 探针，并让 linked worktree 共享仓库级 memory-bootstrap 缓存。

### 非目标

- 尽量控制公共 HTTP wire 契约影响：新增路由行为为追加（`ETag`/`304`），仅保留一项明确的版本偏斜权衡——默认 `GET /daemon/status`（未带 `metricsSince` 的 `detail=summary`）现仅返回最新指标桶，而 `detail=full` 与显式 `metricsSince=0` 仍保留完整历史出口。升级前未刷新的旧版 Web Shell 标签页在连接新版 daemon 时只会收到最新桶，刷新加载携带 `metricsSince=0` 的新版前端后即恢复完整历史曲线。
- 不修改 managed-runtime journal 格式。
- 本批不接入客户端对 transcript 的 `If-None-Match`（现有 `DaemonClient`/Web Shell 请求仍无条件发送；服务端响应缓存与 single-flight 依然生效）。
- 暂不实现 standby worktree 预热池；清理/所有权/崩溃恢复契约需要单独设计。
- 本批不提供历史转录重写/compact 工具。

## 架构与切片设计

### S1 — 会话列表与目录快路径

- 收窄 `POST /sessions/live-state` 标脏范围：仅协调签名确实发生变化的会话才标脏；未变化 revision 不再把全部活会话标脏，也不再强制 active 与 archived 缓存进入 `pendingDirReconcile`。
- 健康 watcher 下，先服务缓存版本并在后台软刷新（延长 TTL），不再让调用方每 30s 阻塞于整目录 `chats/` 重扫。
- 安全缓存 worktree 校验 stat 结果（对照目录替换/删除与恢复预览校验），并避免每次 cache miss 拷贝并全量排序全部 persisted 摘要（4,403 条）——缓存已解析 activity key 并按页做有界 Top-K，同时保留全部排序模式与 cursor。
- 对 `POST /sessions/catalog` 的同参 in-flight 批次按工作区注册表状态、成员选择与解析参数合并；等待者共享同一个批次 AbortController，单请求 abort 与无关请求体隔离，跨请求不缓存已完成响应。

### S2 — 结构化 ACP rawOutput 字节预算

- `projectAcpToolResultUpdate` 现对对象型 `rawOutput` 与字符串一样应用既有 65,536 字节 JSON 预算。
- `task_execution`（`toolName: 'agent'`）使用专门投影：保留顶层进度元数据（`type`、`status`、`subagentName`、`executionMode`、`tokenCount`、`executionSummary` 等），截断超长文本字段，移除 `responseParts`/`boundaryArtifact`，限制每项 args 与展示字符串，保留最近若干 `toolCalls` 并附带省略计数。该省略计数以 `toolCallsOmittedCount` 下发给外部 ACP 客户端；仓内暂无消费方读取它（Web Shell 子代理视图只渲染保留的 `toolCalls`）。
- 其他超大对象走确定性通用预算裁剪。`shell_result`、`mcp_app` 与 A2UI 显式豁免以保留回放/降级契约；小对象原样返回。

### S3 — Transcript 与 turn-index 条件读取

- 新增 `transcript-response-cache.ts`：弱 ETag（`W/"tr-…"`）由路由种类、daemon nonce、runtime 身份、session id、规范化查询参数、transcript 文件 stat stamp 与活会话状态共同派生。弱 ETag 可穿过 gzip 响应中间件（该中间件按 RFC 9110 §8.8.3 在压缩表示上移除强 ETag），且 `If-None-Match` 按弱比较匹配。
- 有界 LRU 响应缓存（64 条 / 总计 32MB / 单条最大 8MB），请求级 single-flight 复用带 waiter 引用计数的共享可取消任务，单调用方 abort 不取消其他等待者。
- 保留 `Cache-Control: no-store`；`ETag` 与 `If-None-Match → 304` 快路径在命中时跳过 `readPage`/`readTurnIndexPage` 及序列化。内容敏感 cursor 仍要求先有已物化响应，避免合成 `304` 掩盖校验错误。
- 活跃会话读取前仍会 flush，但并发 flush 合并；空闲会话在 summary 状态未变的 250ms 内可复用上次成功 flush，失败绝不被当作已 flush。

### S4 — Telemetry sidecar

- 新增 `session-telemetry-sidecar.ts`，把 `system:ui_telemetry` 记录存入 `<chats>/<sid>.telemetry.json`（后缀为 `.json` 的 append-only JSONL，避免被按 `.jsonl` 枚举的会话扫描/列表器误认为独立转录）。
- `ChatRecordingService.recordUiTelemetryEvent` 将 legacy/daemon 写入路由到 sidecar，沿用 attribution sidecar 风格的 writer lease/generation 围栏，且不推进主链 `lastRecordUuid` 或 `activeBranchRecords`。`managedSink` 保持托管 journal 格式不变。
- sidecar 记录保留写入时的 anchor `parentUuid`；读取端将 sidecar telemetry 合并进恢复投影、转录回放（含分页转录页与原生 select 路径）、turn hook 分页、usage 汇总及 fork/delete/archive/rename 生命周期，并复用既有 tombstone/anchor 规则过滤已删除/已 rewind 的 telemetry。仍把 telemetry 内联在主转录中的旧会话继续可读。转录压缩移除主链记录（重复的 `custom_title`/`session_source` 重锚点或被迁移的内联 `attribution_snapshot`）时，会在替换主转录前用同一 removed 映射把 sidecar 的 `parentUuid` 锚点折叠到保留祖先上，避免 sidecar 遥测被活跃 UUID 过滤丢弃。

### S5 — 扫描 worker 内存、daemon 状态与 live discovery

- TypeScript worker 子进程 spawn 默认只向子进程环境注入 `MALLOC_ARENA_MAX=2`。
- Rust glibc 构建在 worker pending task 计数归零时调用 `malloc_trim(0)`；默认常驻 worker `total_budget` 改为等于 `pool_threads`（默认 OS 线程上限从 24 降为 16）；显式 `--threads N` 与 one-shot 默认值不变。全部四个已提交的平台二进制（`x64-linux`、`riscv64-linux`、`arm64-linux`、`arm64-darwin`）均已嵌入新源码摘要并通过 `scripts/tests/session-scan-build.test.js`（`14/14`）。
- `detail=summary`（以及裸 `GET /daemon/status`）在未提供 `metricsSince` 时只保留最新 metrics bucket；`detail=full` 与显式 `metricsSince` 保持既有完整/增量序列语义（`metrics=0` 仍省略 metrics）。Web Shell 图表首次 seed 与 runId 重同步显式传 `metricsSince: 0`，确保图表仍拿到完整历史；未传 `metricsSince` 的版本偏斜旧客户端在刷新前仅收到最新桶。
- `LiveDiscoveryPermanentError` 区分校验/URL 永久失败与瞬时 state/owner 冲突。永久错误按 baseDir 只告警一次并移出重试队列；瞬时冲突仍按原逻辑重试与恢复。

### S6 — Worktree 创建与 memory-bootstrap 复用

- `GitWorktreeService` 用一次组合 `git rev-parse`（`--absolute-git-dir`、`--git-common-dir`、`--git-path info/exclude`、`--git-path index`）解析仓库布局并按 service 实例缓存；组合结果不可用时退回并行单值探针；缓存 `getRepoTopLevel`；`POST /session` 创建 worktree 时并行执行 `getCurrentBranch` 与 `getHeadCommit`。
- `memory-bootstrap-cache` 作用域键改为全局桶 + 由 `.git`/`gitdir`/`commondir` 派生的仓库 identity + 相对工作目录。跨 worktree 命中时校验内容 hash、缺失文件、rules 目录签名与 trust；将 payload 路径与 conditional rule 文件路径重映射到当前 checkout；配置 `includeDirectories` 时保留绝对 cwd 作用域。
- Standby worktree 预热有意延期：现有 stale-sweep/cleanup/orphan/retention 与所有权 sidecar 会把无标记 standby worktree 当作孤儿，认领/移动/reset 池条目还需跨进程锁与崩溃恢复测试，超出本批边界。

## 验证与校验

本地集成分支（`perf/daemon-hotspots-integrated`，相对 `027e75719901` 共 19 个切片/测试提交外加双语设计文档）：

- 最终集成 head 上运行 `npm run build && NODE_OPTIONS=--max-old-space-size=8192 npm run typecheck`：exit 0（全仓 workspace 构建与 typecheck，含 integration tests）。
- core S4 sidecar/transcript/service/usage 套件（9 文件）：**1,076/1,076 通过**。
- core worker/memory/worktree/git-index-lock 套件（9 文件）：**163/163 通过**。
- CLI session-list/catalog/ETag/worktree-stat/persisted-cache 套件（28 文件，含有界 Top-K 与 catalog 合并测试）：**414/414 通过**。
- CLI ACP 投影/emitter/history replay、transcript 缓存/路由、daemon status、live discovery、route-table 与 worktree 路由套件（13 文件）：**372/372 通过**。
- Web Shell `useDaemonStatusReport.test.tsx`：**3/3 通过**。
- `packages/core/vendor/session-scan` 的 Rust `cargo test`：**158/158 通过**。
- `scripts/tests/session-scan-build.test.js`：13/14 通过；唯一失败为预期的 `arm64-linux`（及 `arm64-darwin`）摘要过期检查，待 CI artifacts 同步。
- 全部改动文件的定向 oxlint（`--deny-warnings`）、eslint（`--max-warnings 0`）与 Prettier 检查：干净。

## 已知限制与后续项

1. 推送分支后从 `Verify Session Scan helper` workflow run 同步 `qwen-session-scan-arm64-linux` 与 `qwen-session-scan-arm64-darwin`，再复跑 `scripts/tests/session-scan-build.test.js`。
2. 在 `DaemonClient`/Web Shell 的 transcript 与 turn-index 请求中接入 `If-None-Match`，以产生真实客户端 `304` 流量。
3. 扩展 Rust `session-scan` 的 usage/prune/export/catalog/turn-projection 路径读取 `.telemetry.json`，让 usage 扫描恢复原生快路径而非 JS 回退。
4. 为几十 MB 级 telemetry sidecar 考虑 offset 索引或按 prompt 分段缓存；如旧分页回放需要生命周期 timing 帧，可按 anchor 合并 sidecar telemetry。
5. 为仍内联 `attribution_snapshot`/`ui_telemetry` 的历史转录提供 archive 锁下离线 compact 工具。
6. 重测 S2 收益后再评估 worker 池、event-ring 与分片调度护栏；在明确清理/所有权/崩溃恢复设计后评估 standby worktree 预热池。
7. 延期的可选后续项：`POST /autofix-pr/watches` 后台 SWR 刷新、`git/check-ignore` 缓存，以及尚未接入路由的 standby worktree 池原语。
8. 与本改动无关的既有基线失败：Node 26 + jsdom `localStorage` 的 Web Shell 弹窗测试；全局 pre-push hook 拒绝 `/tmp` 远程；Node 26 `stripVTControlCharacters` 期望。

## 验收标准

- [x] 本地全仓 build、全仓 typecheck、core/CLI/Web Shell 定向测试与 Rust 单测通过（除已记录的环境基线与 arm64 artifact 项）。
- [x] 会话列表 ETag/304 快路径、精确失效、worktree 恢复/stat 缓存、有界 Top-K 分页与 catalog in-flight 合并测试通过。
- [x] 所有结构化 ACP `rawOutput` 帧约束在 `<= 65,536` JSON 字节内（除已记录的 `mcp_app`/shell/A2UI 豁免），并有测试证明 agent 进度帧远小于 256KiB。
- [x] Transcript/turn-index 条件请求与并发 single-flight 测试通过，且不绕过鉴权/runtime 归属校验。
- [x] 新 telemetry 写入不触碰主转录链，且经 restore/replay/usage/delete/fork 路径可读；旧内联 telemetry 继续可读。
- [x] Worker 子进程使用有界 glibc arena、静默后归还空闲堆，默认 16 线程；`--threads` 与 one-shot parity 测试通过。
- [x] 摘要 status 载荷默认省略历史 series；Web Shell 首次 seed/重同步仍请求完整历史。
- [x] 永久 live discovery 错误告警一次后停止重试；瞬时错误继续重试。
- [x] 推送后：已同步 arm64 helper artifacts，并确认全部四个目标通过 `scripts/tests/session-scan-build.test.js`（`14/14`）及 helper workflow。
