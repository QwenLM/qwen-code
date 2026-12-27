# 避免通过 ACP stdio 管道内联传输超大（>256 KiB）负载

[English](daemon-oversized-acp-pipe-frames.md) | [简体中文](daemon-oversized-acp-pipe-frames.zh-CN.md)

- **Issue:** [#19599](https://github.com/QwenLM/qwen-code/issues/19599)
- **PR：** [#19622](https://github.com/QwenLM/qwen-code/pull/19622)（已合入）
- **状态：** 已实现
- **日期：** 2026-12-09

## 问题背景

本机 40 小时真实 `qwen serve` Daemon 日志记录了 2,440 次超过 256 KiB 的超大
ACP 管道帧跨越 Daemon 与子进程 `qwen --acp` 之间的单线程 stdio NDJSON 管道。
数百 KiB 至数 MiB 的负载以单行 JSON 内联传输会带来：

- 双端进程频繁出现 `Buffer` 分配、UTF-8 编解码及 `JSON.stringify`/`JSON.parse`
  CPU 尖峰；
- 阻塞复用到同一子进程通道上的其他会话（队头阻塞）；
- 当超大帧滞留在内存 `EventBus` 重放环时抬高老生代内存占用。

## 真实 Daemon 日志普查归因

对 40 小时 Daemon 日志中 `large-pipe-frame-observer` 记录的全部 2,440 条超
256 KiB 帧（含 PR #19454 合入后的最新 `daemon.log`）做逐条归因，100% 落在
以下五类来源：

| 帧来源                                                                           | 40h 次数 |       占比（#19454 后） | 中位 / 最大字节数   | 根因                                                                                                                                                                                    |
| -------------------------------------------------------------------------------- | -------: | ----------------------: | ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SERVE_STATUS_EXT_METHODS.sessionTasks`（`GET /session/:id/tasks`）              |     ~808 | 33.7%（最新日志占 90%） | 820 KiB / 909 KiB   | 每 4 秒轮询都会在子进程内调用 `session.refreshWorkflowHistory()`，读取最多 30 个落盘 `wf_*.json`，将约 813 KiB（`dispatches[].prompt` 537 KiB + `events[]` 131 KiB）内联经 stdio 发回。 |
| `SERVE_STATUS_EXT_METHODS.sessionTranscript`（热附着 `session load (attached)`） |     ~735 |                   30.7% | 459 KiB / 1.92 MiB  | `session-control-plane.ts` 中的 `refreshedReplayFieldsFor` 通过 ACP stdio 拉取 100 条记录的回放页，尽管同机 `qwen serve` 在 `GET /session/:id/transcript` 已实现本地直读磁盘。          |
| `fs/write_text_file`（`AcpFileSystemService.writeTextFile`）                     |      722 |                   30.1% | 485 KiB / 2.07 MiB  | 同机 `qwen serve` 刻意保留 `fs.writeTextFile: true` 以经由 `WorkspaceFileSystem` 执行信任门禁、符号链接校验、原子写、大小上限与审计，因此大文件写入全文经 JSON 转义后内联过 stdio。     |
| `load_session_bulk_replay_response`（冷加载 `session/load`）                     |      131 |                    5.5% | 415 KiB / 1.20 MiB  | 冷加载 `session/load` 将最多 100 条回放更新（含 `tool_call_update` 的 `content` + `rawOutput`）打包进单个内联 `LOAD_REPLAY` 响应帧。                                                    |
| `available_commands_update`                                                      |       44 |  0%（已由 #19454 修复） | 1.10 MiB / 1.10 MiB | PR #19454 移除技能正文后已归零（最新 `daemon.log` 为 0 次）。                                                                                                                           |

此外，`large-pipe-frame-observer` 将 `sessionTasks` 与 `sessionTranscript`
响应均归为不透明的 `sourceClass=jsonrpc_response`，掩盖了前两大真实热点。

## 目标

1. 在同机 `qwen serve` Daemon 场景下，消除上述全部四类活跃超大（>256 KiB）
   内联 ACP stdio 帧，同时不削弱任何安全、信任、审计或协议语义。
2. 保持远程/SSH 工作区与外部通用 ACP 客户端（IDE、Java SDK、Zed 等）100%
   兼容现有内联 ACP 线协议。
3. 限制超大（>256 KiB）帧在内存 `EventBus` 重放环中的留存时长与总字节预算，
   同时严格保持事件 ID 连续性与重连语义。
4. 完善 `large-pipe-frame-observer` 响应分类，明确识别 `session_tasks_response`
   与 `session_transcript_response`。

## 范围边界

- **范围内：** 同机 ACP bridge 对大 `fs/write_text_file` 与大 `LOAD_REPLAY`
  信封的私有 staging 传输；同机热附着本地直读 transcript 与零负载 `flushOnly`
  屏障；同机 `GET /session/:id/tasks` 本地合并落盘 workflow 历史；`EventBus`
  超大帧事件环留存上限与 TTL 淘汰；`large-pipe-frame-observer` 响应归因。
- **范围外：** 修改公共 ACP 协议 schema 或外部客户端线契约；裁掉 Web Shell /
  SDK 消费方依赖的 `rawOutput` 字段；改动 SSH 远程工作区执行语义。

## 方案设计

### 1. 大 `fs/write_text_file` 与大 `LOAD_REPLAY` 的同机私有 Staging

新增共享模块 `packages/acp-bridge/src/same-host-staging.ts`，仅通过
`AcpBridgeOptions.stageLargeSameHostWrites?: boolean` 显式开启（默认 `false`，
仅本地非 SSH `qwen serve` 运行时启用）：

- **握手能力：** 开启后，bridge 懒创建一个 `0o700` 私有目录
  （`fs.mkdtemp(path.join(os.tmpdir(), 'qwen-acp-stage-'))`、`chmod(0o700)`、
  `realpath`），在 `bridge.shutdown()` 时递归清理，并在 `initialize` 中通过
  `clientCapabilities._meta.qwenSameHostStaging = { v: 1, dir, thresholdBytes: 131072 }`
  向子进程通告。
- **子进程 `fs/write_text_file`（`AcpFileSystemService`）：** 仅当父进程为可信托管
  父进程（`isTrustedManagedParent()`）且通告了 `qwenSameHostStaging` 时，若
  `finalContent` 达到阈值（按 UTF-8 字节长度或通过 `jsonStringPayloadByteLength`
  计算 JSON 转义字节长度判断），子进程先用 `lstat` 确认 `stagingDir` 为同 UID
  的非符号链接目录，以独占方式（`O_CREAT | O_EXCL`、`0o600`）写入随机
  `/^[0-9a-f]{32}\.txt$/` 文件，发送 `content: ''` 且携带
  `_meta.qwenStagedWrite = { v: 1, fileName, byteLength }` 的 `fs/write_text_file`
  请求，并在 `finally` 中 `unlink`。若发送 RPC 前本地暂存失败，则回退为内联发送。
- **Daemon `BridgeClient.writeTextFile`：**
  - 若当前 bridge 未启用 staging 却收到 `_meta.qwenStagedWrite`，必须
    fail-closed 抛出 `RequestError.invalidParams`，绝不静默写入空串 `content: ''`
    截断目标文件。
  - 校验 `params.content === ''`、`v === 1`、平坦十六进制 `fileName` 以及
    `0 <= byteLength <= STAGED_WRITE_MAX_BYTES`（16 MiB，保留 WFS 自身 5 MiB
    `MAX_WRITE_BYTES` 策略与 `file_too_large` 审计事件）。
  - 通过 `openNoFollow(..., { nonBlocking: true })` 打开，校验 `isFile()`、
    POSIX `nlink === 1`、同 UID 及 `stat.size === byteLength`，读出字节并在
    `finally` 立即 `unlink`，剥离 `_meta.qwenStagedWrite` 后把还原的 `content`
    原样交回既有 `BridgeFileSystem` / `WorkspaceFileSystem` 管线。
- **冷加载 `session/load` 批量回放（`LOAD_REPLAY`）：** 复用同一 staging 目录与
  安全校验逻辑。当 `acpAgent.ts` 构造的 `BridgeLoadReplayEnvelope` 序列化字节数
  达到 `thresholdBytes`（且不超过 `DAEMON_ACP_NDJSON_LIMITS.maxFrameBytes`）时，
  写入 `<32-hex>.json` 并在 `LoadSessionResponse._meta` 中携带
  `qwenLoadReplayStaged = { v: 1, fileName, byteLength }`。
  `session-control-plane.ts` 读取校验并在 `finally` 中删除，随后对解析后的信封执行
  与内联路径完全一致的 `extractLoadReplayResponse` 校验。未开启 staging 时
  fail-closed，暂存失败回退内联。
- 暂存信封的清理覆盖 Daemon 能得知 `fileName` 的全部路径：正常解析、恢复被判为
  abandoned 之后迟到返回的成功回包，以及 `assertEngineReceipt` 抛错（后两者调用
  `discardStagedLoadReplayState`）。**已接受的残余：** 若子进程在
  `writeStagedPayload()` 之后被杀死且从未返回响应，Daemon 无从得知 `fileName`，
  该 `0600` 文件会留在 `0700` 暂存目录中，直到 `bridge.shutdown()` 删除整个目录。
  暴露面仅限同 UID，且以 Daemon 生命周期为上界；此处刻意不引入按龄清扫，因为
  超时分支没有可操作的 ref，而目录级清扫会与进行中的恢复竞争。收据不匹配分支
  的清理是 await 后才抛出错误，调用方看到拒绝时文件已删除。
- `SameHostStagingManager.cleanup()` 对尚未落定的创建选择放弃而非 await：
  `bridge.shutdown()` 在 `Promise.allSettled` 中等待 cleanup，卡死的 `TMPDIR`
  不能让 shutdown 永不返回并泄漏子进程。若创建最终完成，disposed 分支仍会
  删除该目录——cleanup 不再 await 之后，该分支是迟到完成时不泄漏 `0700`
  目录的唯一保护。落定状态按**每次创建**跟踪并在启动新创建时重置：先快速
  失败、后重试卡死的情形不能继承上一次的落定状态而再次挂住 shutdown。
- 创建本身受 `SAME_HOST_STAGING_CREATION_TIMEOUT_MS`（10 秒）约束。超时后该
  manager 在余下生命周期内放弃 staging，避免卡死的 `TMPDIR` 被 memoize 在
  `pending` 里、让之后每次 channel 启动都重新卡住；此后才出现的目录仍会删除。
  未达上限的瞬时失败仍允许重新尝试；过期定时器在 race 的两个分支都会清理。

### 2. 同机热附着本地直读 Transcript 与零负载 `flushOnly` 屏障

- 为 `SERVE_STATUS_EXT_METHODS.sessionTranscript` 新增可选参数
  `flushOnly?: boolean`。当 `flushOnly === true` 时，`acpAgent.ts` 刷新会话的
  `ChatRecordingService` 后直接返回 `{ v: 1, sessionId, events: [], hasMore: false }`
  （线载荷约 70 字节）。`flushSessionTranscript` 仍同时传递 `limit: 1` 与
  `direction: 'backward'`，确保兼容旧版本子进程。
- 为 `AcpBridgeOptions` 新增可选回调 `readLocalTranscriptPage`（仅本地非 SSH
  `qwen serve` 运行时通过 `same-host-bridge-options.ts` 注入，复用
  `GET /session/:id/transcript` 已使用的 `SessionTranscriptReader` +
  `replayTranscriptRecordPage` + `allowPersistedIndexCache: runtime.trusted` +
  `runWithWorkspaceRuntimeStorage`）。
- `session-control-plane.ts` 中 `refreshedReplayFieldsFor`（以及本地运行时的
  `resolveHistoryAnchorRecordId` / `getSessionTranscriptPage`）先以约 70 字节的
  `flushSessionTranscript` 刷新落盘，再在 Daemon 进程内直接读取分页。
- 本地直读与它所替代的通道路径使用同一超时预算
  `max(initTimeoutMs, SESSION_TRANSCRIPT_TIMEOUT_MS)`——该路径会初始化回放
  `Config` 并访问工作区文件系统；超时对外表现为
  `transcript_snapshot_unavailable`（`-32010`），让客户端重新锚定而不是误判会话不存在。
- `flushOnly` 屏障自身的超时同样映射为
  `transcript_snapshot_unavailable`（`-32010`），子进程卡死不会对外表现为
  不透明的 `-32603` 内部错误。
- 回放的工具元数据来自带缓存的轻量只读 `Config`
  （`acquireLightweightTranscriptReplayConfig`，lenient 标志与
  `QwenAgent.getTranscriptReplayConfig` 一致）。缓存按 LRU 最多保留 32 个
  `path.resolve(workspaceCwd)` + `runtimeBaseDir` 键，并以租约形式发放：被淘汰
  条目的工具注册表要等最后一个进行中的回放释放后才停止，避免缓存 churn 在分页
  中途停掉注册表。

### 3. 同机 `sessionTasks` 本地合并落盘 Workflow 历史

- 为 `SERVE_STATUS_EXT_METHODS.sessionTasks` 新增可选参数
  `includeWorkflowHistory?: boolean`（默认 `true`）。当 `includeWorkflows === true`
  且 `includeWorkflowHistory === false` 时，`acpAgent.ts` 仍执行
  `recoverInterruptedWorkflows(session)` 并返回全部活跃任务以及
  `session.getUnpersistedWorkflowHistory()`（尚未落盘的内存已完成 workflow），
  同时附带内部锚点字段 `workflowHistoryAnchor: 'workspace' | 'effective'`（在返回
  HTTP/SDK 调用方前剥离）。
- 为 `AcpBridgeOptions` 新增可选回调 `readLocalWorkflowHistory`（仅本地非 SSH
  `qwen serve` 运行时注入）。Daemon 通过共享的
  `listWorkflowSnapshotsInDirDetailed` 从 `Storage(anchorCwd, runtimeBaseDir)`
  直读落盘 `wf_*.json`（带基于目录条目 `(name, ino, mtimeNs, size)` 的轻量
  缓存，避免每 4 秒重复解析），使用位于
  `packages/acp-bridge/src/workflow-history.ts` 的 `serializeWorkflowSnapshot`
  序列化并过滤子进程上报的 `deletedWorkflowRunIds` 墓碑、与活跃/未落盘
  workflow 按 `id` 去重、截断 `MAX_RETAINED_SNAPSHOTS` 后按 `startTime` 排序，
  输出与 `buildSessionTasksStatus` 完全一致。`listWorkflowSnapshotsInDir`
  薄包装为其他调用方保留原有数组返回形状。
- 本地直读受 `LOCAL_WORKFLOW_HISTORY_TIMEOUT_MS`（60 秒）约束，与它所替代的
  通道 RPC 的预算一致；超时以 `workflow_history_timeout` 拒绝，而不是让约 4 秒
  一次的 tasks 轮询及其背后的 HTTP 请求在卡死挂载上无限挂起。
- 若某次列表读取对本来符合条件的普通文件发生了 stat/read 失败，该结果一律
  不写缓存：权限变化未必改动 `ino`/`mtimeNs`/`size`，缓存这份短列表会让该
  run 一直被隐藏直到文件被重写。永久跳过——非普通文件条目（包括符号链接或目录）、
  JSON 解析失败或 schema 不合法——单独计数（`listWorkflowSnapshotsInDirDetailed`
  返回 `readErrors` 与 `invalid`），**不**绕过缓存，避免长期存在的非法条目让
  每次轮询都重新解析整个目录。列表先以条目自身的 `lstat` 保留既有的非普通
  文件永久分类，再以 `openNoFollow(..., { nonBlocking: true })` 打开可能的
  常规文件，验证同一已打开句柄是常规文件并读取它。关闭是尽力而为，不能覆盖
  已经确定的读取结果。`ELOOP` 与 `EUNVERIFIABLE` 拒绝均永久跳过；普通文件
  在 open 之前被删除仍可重试。观察到父目录身份变化时同样以 `EAGAIN` 允许
  重试，而不是把条目永久判为 invalid；恢复原父目录及条目后，即使签名未变，
  也不会把这份短列表缓存成空历史。helper 必须补偿缺失的原生 `O_NOFOLLOW` 时，
  inode-0 文件系统拒绝信任无法验证的身份：历史宁可略过这些快照，也不保留
  无法安全归因的内容。解析结果的 `runId` 必须等于文件名去掉 `.json` 的部分：
  另一 run 的合法 JSON 不能混入该目录历史，也不能占用其保留预算。
  按单个 run ID 读取时也使用非阻塞 no-follow 打开并读取同一句柄，保留请求
  run ID 一致性检查及拒绝时返回 `undefined` 的行为。单文件读取器还在 open
  前后比较直接父目录的可验证身份，父目录被换成软链或其他目录时不能提供另一份
  可读文件。在 open 之前被换成外部软链的快照不能用于重启。
  目录签名同样对每个条目自身使用 `lstat`，因此改写已跳过软链的外部目标
  不会使缓存失效，而替换该目录项本身仍可通过其自身元数据被观察到。
  保留淘汰通过仓库已有的 `openNoFollow` 非阻塞 helper 打开候选，使用同一个
  已打开句柄验证常规文件、读取并校验 JSON schema 与文件名对应的 run ID，
  以及取得排序所需的 mtime；关闭失败不能替换已验证的候选结果，不再对候选
  额外执行一次跟随路径的 `stat`。枚举目录之后才被替换成的外部快照软链
  不能借由合法的 JSON 内容挤占本地保留预算。不可读、非常规或 schema
  不合法的候选仍逐个跳过，不中止尽力而为的淘汰。补偿 fallback 无法验证
  身份（例如 inode-0 卷）时，prune 可能保留超过上限的文件：这些候选留在
  磁盘上，不能为强行淘汰而削弱 no-follow 或删除无法确认身份的文件。unlink
  之前还会核对候选是否仍保持以 bigint 验证读取的 dev/inode 身份，避免较大
  文件索引仅因 number 舍入而在两次 stat 间表现为不同身份。在 Linux 上，最终
  候选、其兄弟 journal 目录和生成的 inline script 通过已验证父目录 descriptor 的
  `/proc/self/fd/<fd>/...` 路径打开和删除，目录名在 descriptor 打开后被替换
  也不会把删除重定向到 foreign 父目录。其他平台使用补偿性的父目录／候选身份
  复核，不声称 Node 提供可移植的原子 `unlinkat(dirfd)`。任一侧拒绝验证都跳过
  破坏性清理，安全地超过上限保留。过期 snapshot 临时文件的检查／删除和显式
  单 run 历史删除，对 snapshot、journal 与 inline script 使用同一个受信目录
  范围；递归删除 journal 仍受合法 run ID 判据约束。Linux 删除 inline 时会分别
  通过固定父目录以 directory/no-follow 标志打开 `generated` 和 `inline`，不穿过
  中间软链。journal/inline 淘汰与 resume 启动共用 fail-fast workflow mutation
  claim：已经活跃的 run 会拒绝清理，竞争启动也会被拒入；普通过期 snapshot 淘汰
  仍为 best-effort。该共享 active 谓词包含当前 claim 自身，因此 claim 内只复核
  registry/starting 状态，外层读取持久化活跃标记。被 fail-fast 拒入的启动尚未
  运行，不会反过来阻止该次过期清理。在缺少 `/proc/self/fd/<fd>` 的受限 Linux
  命名空间中，删除路径会先探测该 procfs 入口并在不可用时关闭句柄、回退到与
  其他平台相同的补偿式父目录／候选身份复检，避免静默空操作。快照写入
  （`persistWorkflowSnapshot`）在 `mkdir` 前后同样拒绝软链 runs 根目录，
  与 checkpoint、journal、读取、列表、删除和 prune 保持对称。prune 与显式
  删除统一先删 journal 与 inline 脚本、仅在 inline 删除成功后才 unlink
  `<runId>.json`，防止 inline 失败留下孤儿产物。journal/inline 清理前，
  prune 与显式删除还要求该 run 的 checkpoint writer 已可证明退出（或不存在）；
  checkpoint 不可读、同机 foreign writer 仍存活、或 writer 位于另一台主机，
  都会阻止破坏性清理并将该候选整体（含 `<runId>.json`）安全保留在上限之上。
  inline 父目录在任何 journal/snapshot 删除之前先 preflight，因此 inline 路径
  被拒不会留下半删除的 run。整个 runs 目录已缺失时显式删除仍成功。
  读取端的父目录检查只是有界观察，不是抵抗 ABA 恢复的祖先遍历。Linux 固定目录
  也不会把身份验证和最终文件名的 rename/unlink 变成同一个原子操作。
  只有真实读取错误才会绕过短列表缓存。
- 中断重启的 checkpoint 读取保留原有 runDir 与 schema/run ID 检查，实际
  读取也改用非阻塞 no-follow，在同一句柄上验证并读取文件。文件缺失、
  非常规项、读取失败、身份不可验证或 checkpoint 不匹配继续返回
  `undefined`；close 失败只记录，不覆盖已验证结果。因此换成外部软链的
  checkpoint 不能为后续重启提供脚本。文件系统无法验证身份时，读取和 claim
  一律 fail-closed，不信任该数据；这与没有 checkpoint 时的尽力可见性限制
  相同，不声称所有文件系统都支持身份安全重启。普通 checkpoint 缺失保持
  静默，其他读取拒绝连同 run id 记录日志，但仍返回 `undefined`。回放前缀
  失效处理区分永久类型／身份／属主拒绝与瞬时读取失败：前者包装为
  `WorkflowJournalWriteError` 时不再建议重试，保留原始 `cause` 与
  `__wfRunFailure`；后者继续保留原有的存储重试建议。更早的静态软链守卫、
  异用户属主检查和初次 `stat` 发现的非普通文件（包括 UNIX socket）也归入
  永久拒绝。journal 的 `ensureExists` 创建步骤与 `append()` 均通过跨平台
  非阻塞 no-follow 写入原语（`openNoFollowWrite`）打开并校验实际 descriptor
  的常规文件类型，避免在无 `O_NOFOLLOW` 平台上跟随迟到软链、在 FIFO 上挂住
  或对 socket 报告成功；`append()` 遇到永久类型／身份拒绝时立即抛出携带
  `__wfRunFailure: true` 的 `WorkflowJournalWriteError`。
- 恢复用 journal 的 JSONL 读取保留原先 root/runDir 守卫、missing/unreadable
  区分、replay 构造和容错恢复，但内容改为通过非阻塞 no-follow 打开，在
  同一句柄上验证常规文件并读取。open 前发生换链会被拒绝；open 后替换同
  名目录项不能把已持有句柄重定向到外部缓存结果或 replay 计数。close 拒绝
  仅记录而不覆盖已加载 replay；不可读 journal 也不会因尽力恢复而被解释成
  空 replay。
- workflow 目录的 `readdir` 失败在 Daemon 决策点报告，目录与 errno 写入
  其既有日志。`listWorkflowSnapshotsInDirDetailed` 的可选原始错误回调会把
  实际列表读取失败与签名扫描失败接入同一个逐 poll 的 reporter。每个桥接
  读取器最多保留 64 个 `(目录, errno)` pair，而不只是每个目录最后一次
  errno。已报告且未恢复的同一 pair 不重复告警，不同 pair 仍各自报告；
  超过上限时优先淘汰最早项。空目录、列表读取完成或缓存命中成功后，清除
  该目录已记录的全部 pair；目录缺失时同样清除且保持静默。不能仅因签名扫描
  成功就重新武装实际列表读取中尚未恢复的错误。普通的
  `ENOENT`/`ENOTDIR` 缺目录场景保持静默，不为这类 daemon 级读取承诺
  会话本地 error log。
- Daemon 在 `sessionTasks` 往返**之前**捕获会话条目，并在请求完成后
  使用该条目。RPC 进行中 `session/cd` 原地改变 cwd 时，本次轮询的
  本地历史读取使用更新后的 cwd。若 close 删除条目，或相同 ID 的会话
  重建替换了该条目，本次请求仍使用自己的会话条目，不能采用另一个
  会话的 workspace。未注册 ID 在 RPC 之前即被拒绝；迟到的注册不会
  成为该失败请求的 workspace 来源。
- 子进程每次轮询最多上报 `MAX_REPORTED_WORKFLOW_TOMBSTONES`（64）条删除墓碑，
  且按删除序号（而非 Map 插入顺序——重跑后再删会保持原位置）取最近的一批，
  只有它们可能与目录读取竞争。会话会保留历史上所有删除 id，
  全量上报会让该轮询载荷单调增长；更早的删除在磁盘上已不存在，而 Daemon 会
  重新读取磁盘。

### 4. `EventBus` 超大帧内存留存有界化

为 `EventBus`（`packages/acp-bridge/src/eventBus.ts`）新增可选构造参数：

- `oversizedFrameThresholdBytes`（默认 `256 * 1024`）
- `maxOversizedRingBytes`（默认 `2 * 1024 * 1024`）
- `oversizedFrameRetentionMs`（默认 `60_000`）

当留存字节数达到 `oversizedFrameThresholdBytes` 的事件进入 `this.ring` 时：

- 记录 `publishedAt` 时间戳，并维护 `oversizedRingBytes` 与 `oversizedRingCount`。
- 在 `publish()` 时以及仅当 `oversizedRingCount > 0` 时启用的单个 `unref()` 定时器
  触发时（在 `close()` 或环内无超大帧时自动取消），从环头淘汰一段连续前缀，直至
  超过 `oversizedFrameRetentionMs` 的超大帧或超出 `maxOversizedRingBytes` 的旧
  超大帧被移出（未超时的单条最新帧保留）。
- 由于始终从环头按连续前缀淘汰，事件 ID 连续性与 `state_resync_required` 重连语义
  保持不变，`ringEvictedEvents` 与 `ringEvictedBytes` 统计保持精确。

### 5. `large-pipe-frame-observer` 响应分类增强

扩展 `packages/cli/src/serve/large-pipe-frame-observer.ts` 识别两类响应：

- `session_transcript_response`：`result.events` 数组 + 布尔 `hasMore`（记录
  `eventCount` 与最大内嵌 `sessionUpdate` 摘要）。
- `session_tasks_response`：`result.tasks` 数组 + 字符串 `sessionId`（记录
  `taskCount`、`workflowTaskCount`、`historicalWorkflowTaskCount`）。

## 约束、安全边界与风险

- **文件行数棘轮：** `server.ts`、`run-qwen-serve.ts` 与 `acpAgent.ts` 在
  `scripts/ts-file-size-ratchet.json` 中几乎无余量。新增逻辑全部放入独立的
  `kebab-case.ts` 辅助模块（`same-host-staging.ts`、`same-host-bridge-options.ts`、
  `same-host-replay-staging.ts`），确保被钉文件不超限。
- **Staging 路径与符号链接安全：** `fileName` 严格匹配 32 位十六进制平坦正则，
  使用 `openNoFollow(..., { nonBlocking: true })` 打开，校验常规文件（`isFile()`）、
  POSIX 单硬链（`nlink === 1`）、同 UID 及精确 `byteLength`，并在 `finally`
  清理临时文件。
- **未启用时 fail-closed：** 未开启 staging 的客户端收到 `qwenStagedWrite` 或
  `qwenLoadReplayStaged` 时直接抛出 `RequestError.invalidParams`，防止空串截断。
- **远程 / SSH 隔离：** `createSameHostBridgeOptions` 校验 `!fsFactory.sshWorkspace`
  （以及自定义 `deps.fsFactory === undefined`），确保 SSH 与远程工作区绝不通告
  staging 或直读 Daemon 本地磁盘。
- **信任边界：** 本地读 transcript 遵守
  `allowPersistedIndexCache: isWorkspaceTrusted()` 并在
  `runWithWorkspaceRuntimeStorage` 内执行。

## 验证计划

1. **单元测试：**
   - `packages/acp-bridge/src/same-host-staging.test.ts`（staging 读写、未启用时
     fail-closed、符号链接/硬链接/大小/文件名拒绝、异常与关闭清理）。
   - `packages/acp-bridge/src/bridgeClient.test.ts` 与
     `packages/acp-bridge/src/bridge-file-capabilities.test.ts`（握手能力、
     staged `writeTextFile` 端到端回环、WFS 错误语义一致、未启用 fail-closed）。
   - `packages/acp-bridge/src/eventBus.test.ts`（超大帧预算与 TTL 淘汰、连续性、
     `close()` 定时器清理）。
   - `packages/cli/src/acp-integration/service/filesystem.test.ts`（staging 阈值、
     UTF-8 与转义 JSON 大小判断、清理与写入失败回退）。
   - `packages/cli/src/serve/same-host-bridge-options.test.ts`（本地 transcript
     分页、workflow 历史合并/缓存/worktree 锚点、SSH 禁用守卫）。
   - `packages/cli/src/serve/large-pipe-frame-observer.test.ts`
     （`session_tasks_response` 与 `session_transcript_response` 分类）。
2. **真实进程前后对比基准：** 在真实 `qwen serve` + `qwen --acp` 子进程上实测
   改造前后 ACP stdio NDJSON 帧字节数：
   - 500 KiB `fs/write_text_file`
   - 大会话热附着 `POST /session/:id/load`
   - 含大量历史 workflow 的 `GET /session/:id/tasks?includeWorkflows=true`
   - 大会话冷加载 `POST /session/:id/load`
3. **完整门禁：** `npm run build`、`npm run typecheck`、`npm run lint`、
   `scripts/tests/ts-file-size-ratchet.test.js` 及所有涉及包的单元测试。

## 验收标准

- [x] 40 小时 Daemon 日志中全部四类活跃超大（>256 KiB）ACP 管道帧来源
      （`sessionTasks`、`sessionTranscript`、`fs/write_text_file`、
      `load_session_bulk_replay_response`）在同机 `qwen serve` 下均降至远低于
      256 KiB。
- [x] 大文件写入与会话加载完整保留 WFS 信任/符号链接/大小/审计不变式及
      HTTP/SDK 响应一致性。
- [x] 远程/SSH 工作区与外部通用 ACP 客户端完全不受影响且保持向后兼容。
- [x] `EventBus` 有界限制超大（>256 KiB）帧的内存留存且不破坏 `Last-Event-ID`
      连续性。
- [x] `large-pipe-frame-observer` 准确归因 `sessionTasks` 与 `sessionTranscript`
      响应。

## 真实进程前后对照实测（真实 `qwen --acp` 子进程 + `ndjsonStream`）

| 场景                                                                               |  改造前（关闭同机分流） |                      改造后（开启同机分流） | 管道帧降幅 | 一致性校验                              |
| ---------------------------------------------------------------------------------- | ----------------------: | ------------------------------------------: | ---------: | --------------------------------------- |
| `GET /session/:id/tasks?includeWorkflows=true`（15 个历史 workflow，455 KiB 载荷） | 455,187 B（6.84 ms/次） |                 179 B（1.26 ms/次命中缓存） |    -99.96% | `deepStrictEqual` 完全一致（455,046 B） |
| 热附着 `session/load`（`session load (attached)`，360 KiB 会话）                   |               375,695 B | 120 B（`flushOnly` 响应；最大响应 2,894 B） |    -99.97% | 24 条回放事件一致                       |
| 冷加载 `session/load`（`load_session_bulk_replay_response`，360 KiB 会话）         |               377,308 B |                                     2,894 B |    -99.23% | 24 条回放事件一致                       |
| 500 KiB `fs/write_text_file`（`AcpFileSystemService` ↔ `BridgeClient` ↔ `WFS`）  |               512,188 B |                                       294 B |    -99.94% | 磁盘 512,000 B 完全一致，无临时文件残留 |
