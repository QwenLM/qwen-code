# 本地 Managed Agent 统一进程发现、受认证运维诊断与重启/租约接管可见性

[English](2026-12-15-managed-local-discovery-ops.md)

- **状态：** Active
- **日期：** 2026-12-15
- **范围：** 本地 `qwen serve --managed` Dogfooding（切片 P3-1：统一发现记录元数据、受认证本地运维诊断端点、WebShell 本地运维诊断视图）

## 1. 背景与问题

`qwen serve --managed` 在同一个受认证的本机回环前门之后编排三个协同进程：

1. **融合 Daemon / WebShell 前门**（带 `managedLocalWeb` 的 `runQwenServe`），监听 `127.0.0.1:<port>`；
2. **Java Managed Agent Server**（`application-managed-local.yml`、嵌入式 H2 数据库、持久化 local-process runtime broker、Actuator readiness），监听私有回环端口；
3. **Hosted Harness**（`qwen serve --profile hosted-harness`），在 `<dataDir>/harness/` 下持续写入 `hosted-harness-health.json`。

此前，长期常驻运行 `qwen serve --managed` 时仍缺少与普通本机 Daemon 对等的可发现性与运维可观测能力：

- **发现记录缺失模式元数据：** `$QWEN_RUNTIME_DIR/daemon/daemon-<port>.json` 未标明该进程是本地 Managed 融合前门及其数据目录，导致 `qwen daemon restart` 可能误以普通非 `--managed` 模式尝试重启。
- **运行态与存储黑盒：** 缺少受认证的 HTTP 端点和 WebShell 运维视图来聚合观察 Java 控制面 readiness、Hosted Harness 轮询/排空状态、`<dataDir>` 磁盘与 H2 数据库体积以及持久化 runtime worker 存活摘要。
- **重启与租约接管窗口不可见：** 重启 `qwen serve --managed` 后，持久化 local-process worker 跨重启存活，而在途会话的 SQL writer 租约（`qwen.managed-agent.session-store.writer-lease-duration`，默认 `60s`）需要等待租约期满才能完成接管。运维人员缺少直观的剩余接管倒计时与可接管 worker 数量提示。
- **日志排障不便且缺乏集中脱敏：** 查看 `<dataDir>/logs/{server,harness}.log` 只能手工进终端翻文件，缺少有界尾部读取与统一的敏感凭据脱敏保护。

## 2. 目标与非目标

### 目标

1. **统一进程发现记录（`daemon-discovery.ts`）：** 在 `DaemonDiscoveryRecord` 上以向后兼容的可选字段扩展严格校验的 `managedLocal` 元数据（`{ enabled: true, dataDirectory? }`），确保既有 `qwen daemon` 消费方无缝兼容，并在进程退出时照常清理发现文件。
2. **受认证的本地运维诊断端点（`managed-local-diagnostics.ts`）：** 在融合前门挂载两个严格 `process-global` 作用域、受 bearer 认证与主监听门禁保护的只读端点：
   - `GET /managed/local/ops/status`
   - `GET /managed/local/ops/logs?source=server|harness&tailLines=200`
3. **纵深脱敏与文件系统安全边界：** 保证发现文件、状态响应与尾部日志绝不泄露任何敏感凭据，并在磁盘读取中严格阻断软链接跟随、FIFO 阻塞与路径穿越。
4. **WebShell 内置本地运维视图（`ManagedLocalOpsCard.tsx`）：** 在融合 WebShell 现有的 Daemon 状态弹窗中以最小接线呈现 Java/Harness 健康态、存储体积、worker 存活与 SQL 租约接管倒计时以及按需脱敏日志拉取，并同步补齐全部 5 套语言目录（`en`、`zh-CN`、`zh-TW`、`ru`、`ar`）。

### 非目标（切片边界）

- 不修改 `managed-local-serve.ts` 的 `tenantId`（归切片 P1-1）、`serve.ts` 的 `--managed` 命令行参数（归切片 P1-2）、`managed-local-runtime.ts`（归切片 P1-3）、`ManagedSessionsPage.tsx`（归切片 P1-4）、`V1__managed_schema.sql`（归切片 P2-2）以及 V1–V4 侧栏/右栏/轨迹/终端（归切片 P2-3）。
- 不向独立网关 `qwen managed-web`（`managedOnly: true`）暴露本地运维端点。
- 本切片仅提供只读诊断，不新增通过 HTTP 触发重启或杀进程的变更类接口。

## 3. 路由所有权与访问控制

新增 HTTP 路由一律归类为 **`process-global`**：

| 路由                            | 作用域 / 所有权                                              | 鉴权与监听门禁                                                                                                        | 启用条件                                                                                                                             | 下游消费方                                        |
| ------------------------------- | ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------- |
| `GET /managed/local/ops/status` | `process-global`（单一本地融合 `qwen serve --managed` 宿主） | 前门 `bearerAuth` + `listenerIdentityOf(req).kind === 'primary'`（次级/远程监听返回 `403 primary_listener_required`） | **仅**在融合前门配置了 `deps.managedLocalWeb`（且非 `managedOnly`）时挂载；普通 `qwen serve` 与独立 `managed-web-serve` 均返回 `404` | WebShell `ManagedLocalOpsCard`、本机运维 CLI/脚本 |
| `GET /managed/local/ops/logs`   | `process-global`（单一本地融合 `qwen serve --managed` 宿主） | 前门 `bearerAuth` + `listenerIdentityOf(req).kind === 'primary'`（次级/远程监听返回 `403 primary_listener_required`） | 同上                                                                                                                                 | WebShell `ManagedLocalOpsCard`、本机运维 CLI/脚本 |

两条路由均强制返回 `Cache-Control: no-store`。它们均不接收工作区参数、不解析也不切换工作区 runtime，从结构上杜绝回落至 primary workspace runtime 的风险。

## 4. 敏感凭据脱敏边界

### 覆盖的敏感凭据

以下进程级本地 Managed 凭据**绝不允许**出现在 `daemon-<port>.json`、`/managed/boot`、`GET /managed/local/ops/status` 或 `GET /managed/local/ops/logs` 中：

- `signingKey`（`QWEN_MANAGED_AGENT_AUTH_SIGNING_KEY`、HMAC-SHA256 `X-Qwen-Signature`）
- `harnessToken`（`QWEN_MANAGED_AGENT_HARNESS_TOKEN`）
- `brokerToken`（`QWEN_MANAGED_AGENT_RUNTIME_BROKER_TOKEN`）
- `publicToken`（前门 `Authorization: Bearer` 令牌）
- `runtimeCredentialKey`（`QWEN_MANAGED_AGENT_RUNTIME_CREDENTIAL_KEY`）
- `writerBindingKey`（`QWEN_MANAGED_AGENT_SESSION_STORE_BINDING_KEY`）

### 多层防线

1. **发现记录字段白名单：** `DaemonDiscoveryRecord.managedLocal` 仅允许 `enabled: true` 与可选的 `dataDirectory`；`isValidRecord()` 拒绝任何额外字段及非法/相对/含 NUL 字节的路径。
2. **状态响应最小投影：**
   - Actuator 健康探测仅提取顶层 `status` 与各组件的 `status` 字符串（丢弃任意 `details` 扩展映射）。
   - `<dataDir>/runtime/*.json` 的持久化 worker 记录（Java `LocalRuntimeStore` 本身不写入 worker 凭据）仅投影 12 位 `resourceId` 前缀、`state`、`pid`、存活布尔值、`sameBoot` 与记录 `version`，不回传 `endpoint`、`identityDigest`、`hostId` 或 rootfs 路径配方。
   - 错误摘要经过长度截断与凭据脱敏过滤器处理。
3. **尾部日志脱敏器（`redactManagedLocalLogLine`）：**
   - **精确字面量擦除：** 将进程内存中的已知秘钥（`signingKey`、`publicToken`、`harnessToken`、`brokerToken`、`writerBindingKey`、`runtimeCredentialKey` 及其 URL 编码形态）无条件替换为 `<redacted>`，不依赖键名前缀。
   - **模式规则擦除：** 复用 `@qwen-code/acp-bridge` 的 `redactLogCredentials`，并叠加 Managed 专属模式，覆盖 `X-Qwen-Signature`、`v1=<hex>`、`qwen-bearer.<ticket>`、键值对（`signingKey`、`harnessToken`、`brokerToken`、`publicToken`、`runtimeCredentialKey`、`writerBindingKey`、`credential-key`、`binding-key`）以及 JSON 化的 Spring 配置项（`qwen.managed-agent.*key|token|secret|password`）。
   - **控制字符清理：** 剥离除 `\t` 外的 C0/ESC 控制字符，防止日志夹带终端转义序列。

## 5. 模块设计

### 5.1 统一进程发现（`daemon-discovery.ts`、`run-qwen-serve.ts`、`commands/daemon.ts`）

- 在 `DaemonDiscoveryRecord`（`v: 1`）上新增可选属性 `managedLocal?: { enabled: true; dataDirectory?: string }`。
- `run-qwen-serve.ts` 在 `deps.managedLocalWeb` 存在时将 `managedLocal` 写入 `writeDaemonDiscovery(...)`。
- 既有的退出清理链路（`handle.close()` 与 `process.once('exit', removeDiscoveryRecord)`）在停止时正常删除 `daemon-<port>.json`。
- 既有 `qwen daemon` 消费方保持向后兼容。
- `commands/daemon.ts` 的 `buildDaemonRestartPlan()` 识别 `record.managedLocal?.enabled`，拒绝将其按普通 daemon 重启，并输出明确引导（先 `qwen daemon stop --port <port>`，再以 `qwen serve --managed --port <port> [--managed-data-dir <dir>]` 启动）。

### 5.2 本地运维诊断模块（`packages/cli/src/serve/managed-local-diagnostics.ts`）

#### `GET /managed/local/ops/status`

并发汇总以下六个只读诊断切片，各切片独立容错降级（单个探针异常不拖垮整体状态响应）：

1. **Java 控制面（`java` 与 `controlPlane`）：**
   - 以 2 秒超时、`redirect: 'manual'` 探测 `${javaUrl}/actuator/health/readiness`，并用流式读取限制响应体最多 `64 KiB`（达到上限即取消 reader，而非无界 `response.text()` 全量缓冲）。`application-managed-local.yml` 在仅本机回环监听的本地 profile 下开启 `management.endpoint.health.group.readiness.show-details: always`，使 `readinessState`、`db`、`harnessContract` 组件状态与脱敏故障详情在真实本地运行中可见，并在已知 `javaPid` 时核查进程存活。
   - 当配置了 `localOps.harnessToken` 时，并发探测 `GET ${javaUrl}/internal/managed-ops/v1/status`（严格归属 internal listener，采用常量时间 `Authorization: Bearer <harnessToken>` 鉴权，失败返回 `403 managed_ops_refused`，成功带 `Cache-Control: no-store`）。只读聚合活跃/已挂 Harness 会话、活跃/挂起/恢复阻塞轮次、待处理审批动作、恢复阻塞会话头、Harness 认领积压（`count`、`oldestAgeMs`）、JVM 堆/非堆/线程/GC 与 Druid 连接池压力（`active`、`idle`、`maxActive`、`waitThreads`、`connectErrors`）。SQL 负载查询失败时标记 `workloadUnavailable: true` 但仍保留 JVM 与连接池指标；对旧版打包 `server.jar` 返回 404 时优雅降级为 `controlPlane: undefined`。恢复阻塞、认领积压（`>= 15s`）、连接池压力或负载查询失败会降级 `overallStatus` 并抬升对应 `managed_local_*` 问题项。
2. **Hosted Harness（`harness`）：** 以 `O_NOFOLLOW` + 常规文件校验 + 64 KiB 上限读取 `<dataDir>/harness/hosted-harness-health.json`，返回 `state`（生产端状态 `ACCEPTING | QUIESCING | DRAINED`）、`pollStatus`、`pid`、`pidAlive`、`instanceId`、带范围校验的时间戳字段（越界数值归一为 `null` 而不抛异常）以及陈旧判定（距 `updatedAt` 超 `60s` 或进程已退出）。`QUIESCING`/`DRAINED` 映射为 `status: 'draining'`；`DRAINED` 或进程退出使 `overallStatus` 升为 `'error'`。
3. **存储与磁盘（`storage`）：** 独立统计 `<dataDir>/database` 与 `<dataDir>/logs`，再与其余 `<dataDir>` 条目的有界 `lstat` 遍历（绝不跟随软链、跳过已统计的顶层目录、限制深度 4 与 2000 条目）相加；当有界遍历被截断时置 `dataDirectoryBytesTruncated: true`，保证总计绝不小于已测量子项。通过 `fs.promises.statfs(dataDirectory)` 计算磁盘可用/总容量与已用百分比。
4. **持久化 Runtime Worker（`workers`）：** 扫描 Java `LocalRuntimeStore` 写入的 `<dataDir>/runtime/*.json`（拒绝软链、单文件上限 64 KiB、最多读取 256 个文件）。当记录文件超过 256 个时按 `lstat` mtime 降序挑选最新记录，并通过 `truncated` / `itemsTruncated` 披露 256 文件与 50 条摘要上限。Linux 下对 `ticks:<n>` 核对 `/proc/<pid>/stat` 启动 ticks 并排除僵尸/退出态（避免 PID 复用误判），非 Linux 回退至 `isProcessAlive(pid)`。启动前的 `INTENT` / `LAUNCHING` 记录（`pid: 0`）不计为陈旧。汇总 `total`、`alive`、`ready`、`retiring`、`retired`、`stale` 及至多 50 条 worker 摘要。
5. **优雅重启与 SQL Writer 租约接管（`takeover`）：** 基于 `startedAt`（在启动 Java 控制面进程前捕获）与默认 SQL writer 租约周期 `DEFAULT_SQL_WRITER_LEASE_DURATION_MS`（`60_000ms`，与 `application.yml` 中 `qwen.managed-agent.session-store.writer-lease-duration: 60s` 对齐）计算：
   - `uptimeMs`、`writerLeaseDurationMs`、`leaseTakeoverRemainingMs`、`leaseTakeoverActive`
   - `phase: 'settling' | 'steady'`
   - `adoptableWorkers`：可被新 Broker 接管的存活 `READY` 持久化 worker 数量（`workers.ready`）。
   - 接管窗口仅在 `adoptableWorkers > 0` 时启用；无存活可接管 worker 的冷启动返回 `leaseTakeoverRemainingMs: 0`、`leaseTakeoverActive: false`、`phase: 'steady'`。
6. **日志可用性（`logs.sources`）：** 通过安全 `lstat` 返回 `server` 与 `harness` 日志的 `available`、`sizeBytes` 与 `updatedAt`。

#### `GET /managed/local/ops/logs?source=server|harness&tailLines=200`

- **来源白名单：** 仅允许 `'server'`（`logs/server.log`）与 `'harness'`（`logs/harness.log`），其余一律返回 `400 { error: 'invalid_log_source' }`。
- **行数约束：** 默认 `200`，范围 `[1, 1000]`；非正整数返回 `400 { error: 'invalid_tail_lines' }`。
- **文件系统加固：**
  - 通过 `lstat` 确认 `<dataDir>` 与 `<dataDir>/logs` 均为非软链目录：软链 -> `403 log_symlink_refused`、不存在 -> `404 log_not_found`、非常规目录 -> `403 log_not_regular_file`、其余 I/O 错误 -> `500 log_read_failed`（不再误报为篡改拒绝）。
  - 以 `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` 打开日志文件（不支持 `O_NOFOLLOW` 的平台辅以 `lstat` 与 `(dev, ino)` 校验）。
  - 校验 `fh.stat().isFile()`，拒绝软链（`403 log_symlink_refused`）及 FIFO/目录/套接字等非常规文件（`403 log_not_regular_file`），且不会因无写者 FIFO 阻塞。
  - 在 `finally` 中通过 best-effort `fh.close().catch(() => {})` 释放文件描述符。
- **有界读取：** 最多从文件末尾读取 `256 KiB`；若从文件中段起读则丢弃首条残行，若窗口内完全没有换行则保留该残行最新的一段截断尾部而非最旧字节。单行超过 4 KiB 在脱敏后再截断；剥离 ANSI/CSI/OSC 转义、C0/C1/DEL 控制字符、格式字符（`\p{Cf}`，含双向覆盖与零宽字符）、行/段分隔符 `U+2028`/`U+2029` 与变体选择符，并对每行执行 `redactManagedLocalLogLine`（精确字面量 + 模式 + URL 编码形态）。

### 5.3 WebShell 运维视图（`ManagedLocalOpsCard.tsx`）

- 新建独立组件 `packages/web-shell/client/components/managed/ManagedLocalOpsCard.tsx`、配套样式模块 `ManagedLocalOpsCard.module.css` 及支持 transcript stub 剥离的多语言目录 `managed-local-ops-messages.ts` / `.transcript-stub.ts`（完整覆盖 `en`、`zh-CN`、`zh-TW`、`ru`、`ar` 5 种语言），注册进 `vite.lib.config.ts` 并接入各语言 catalog。`/managed/local/ops` 的 DTO 统一定义在 `@qwen-code/sdk/daemon` 并由 CLI 生产端与 WebShell 消费端共同导入。卡片表面色使用 `--secondary`（在明暗主题均不同于 `--card`），等宽日志 `<pre>` 同时设置 `dir="ltr"` 与 `direction: ltr; unicode-bidi: isolate`，保证 RTL 语言下日志仍可正常阅读。
- 在 `DaemonStatusDialog.tsx` 的总览标签页以最小接线挂载（仅当 `managedLocalOpsEnabled` 为真时渲染，默认读取 `hasManagedAppMarker()`，并由 `App.tsx` 在 `managedAgentProvider` 激活时传入），对普通非 Managed Daemon 零额外请求。
- 功能包含：
  - 整体健康状态徽标、Managed 栈总内存（RSS）标签与手动刷新按钮；
  - Java 控制面 readiness、组件状态、脱敏后的非 UP 组件详情与 Java RSS；
  - Hosted Harness `state`/`pollStatus`/`pid`/RSS、`bootId` 与已落盘的 `suspension` 挂起/冷启动计数（非零异常计数高亮提示）；
  - 存储分项（`database`、`logs`、`workspaces`、`backups`、`runtime`、部分统计披露、磁盘余量）及 `storage-meta.json` 中的 H2 备份摘要（备份份数、最近备份时间/原因、上次成功 CLI 版本）；
  - 持久化 runtime worker 存活摘要（含存活 Worker 总 RSS、单 Worker RSS 与启动时间悬浮提示、截断披露）与门控后的 SQL writer 租约接管倒计时提示；
  - 紧凑的运行配置与资源子卡（Managed 总 RSS、审批模式、模型目录数与默认模型、Java 版本与来源、Server JAR 指纹与 CLI 版本、本地 MCP/Hook manifest 桥接状态）；
  - 按需拉取 `server.log` / `harness.log` 尾部日志（含来源 `aria-pressed` 状态、刷新、复制与截断/脱敏提示）。
- **Daemon Status 主干深度联动（`managed-local-ops-diagnostics.ts`、`DaemonStatusDialog.tsx`、`daemon-status-export.ts`、`useAppDaemonHealth.ts`）：**
  - 将 Managed 本地栈状态与推导出的 `managed_local_*` 问题项合并至 `DaemonStatusDialog` 顶部 `effectiveStatus` 总状态徽标与 Issues 卡片（支持一键跳转到 `data-daemon-section="managed-local"`），避免 Java/Harness 异常时顶部仍显示绿色 `OK`。
  - 使 `/managed/local/ops/status` 静默轮询与弹窗 5 秒自动刷新同步（在途请求去重、遵守暂停与标签页可见性、404 自动停止）。
  - 在「复制诊断（Copy diagnostics）」剪贴板导出中追加脱敏后的 `Local Managed runtime:` 完整分段。
  - 在本地融合 Managed 应用（存在 `meta[name="qwen-managed-app"]` 标记）下，即便处于 `managedMode` 也保持侧边栏健康指示灯与「设置 -> Daemon 状态」跳转可用，同时不影响无该标记的远程/通用 `managedAgentProvider` 隔离语义。

## 6. 验收标准

1. `qwen serve --managed` 在 `daemon-<port>.json` 中准确写入 `managedLocal: { enabled: true, dataDirectory }`，不含任何凭据，且关闭退出后自动清理发现文件。
2. `qwen daemon restart` 拒绝把 `managedLocal` 记录按普通 daemon 重启，并输出正确的 `qwen serve --managed` 重启指引。
3. `GET /managed/local/ops/status` 与 `GET /managed/local/ops/logs` 对未认证请求返回 `401`、对次级监听返回 `403`；未启用 `managedLocalWeb` 时返回 `404`。
4. `GET /managed/local/ops/logs` 拒绝非法 `source`（`400`）、非法 `tailLines`（`400`）、软链日志目标（`403`）、软链 `logs` 目录（`403`）及 FIFO 等非常规文件（`403`），并彻底脱敏 `signingKey`、`harnessToken`、`brokerToken`、`publicToken`、`runtimeCredentialKey`、`writerBindingKey`、`Bearer` 与 `X-Qwen-Signature`。
5. `ManagedLocalOpsCard` 在全部 5 种语言下通过目录完整性与 transcript stub 门禁，并在真实受认证 HTTP 服务 + Playwright Chromium 中完成状态、租约倒计时与脱敏日志的端到端验证。
6. 仓库构建、类型检查、CLI 与 Node 22 WebShell 单测、`ts-file-size-ratchet`、`check-test-file-size` 及 `check:serve-fast-path-bundle` 全部通过。
