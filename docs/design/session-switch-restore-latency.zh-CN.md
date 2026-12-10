# 有界会话热保留与冷恢复延迟

[English version](./session-switch-restore-latency.md)

Issue：#19755。范围：按用户确认，同时覆盖 detach–reload 断层与冷恢复剖析/裁剪。

## 问题与现状

`qwen serve` 在最后一个已注册客户端 detach 时同步关闭空闲会话。后续 `load` 必须重新查找持久化记录、重建选择性 transcript 投影、创建 ACP 会话并恢复 replay 状态。全局安装的 CLI 已复现 `last_client_detached` 后紧接冷 `load`：立即请求 `status` 返回 404，稍后 `load` 返回 `attached:false`。

冷恢复目前已有选择性 replay 分页、有界 replay 投影、持久会话启动 profiling 以及 live-session attach span。现有计时字段区分 transcript 建索引、选中记录读取、replay、注册等阶段，但不能证明所有 transcript 形状都由同一个热点主导。一个条件性缺陷从代码结构上已经明确：dangling prompt ledger 的 reconcile 会在 ACP 子进程恢复同一 transcript 后，再调用旧式全量 session loader。

## 提议改动

### 1. 复用现有关闭宽限机制

`sessionPromptSettledCloseGraceMs` 继续作为唯一的自动关闭宽限选项。`qwen serve` 的默认值改为 60 秒；显式设为 0 仍表示立即关闭。底层 Bridge 的默认值保持 0，避免静默改变直接嵌入方的行为。

最后一个已注册客户端 detach 时，符合既有自动关闭条件的 entry 记录 detached-retention 时间戳，并复用现有 settled-close timer 与 idle reaper。暖 `load` 注册客户端时清除 detached retention 与 timer；之后的 detach 开启一个新的有界窗口。

只有既有自动关闭谓词接纳的会话才符合热保留条件。closing/reset/quarantine、活跃或排队 prompt、后台 turn、Goal drain、后台 shell、child-held work、事件订阅者和剩余注册客户端继续阻止热保留或关闭。worktree reset 绕过宽限，使 `severSessionClients` 保持原有立即、条件关闭语义。

### 2. 约束保留条目并在压力下回收

每个 workspace runtime 最多允许四个 detached-retained entry 使用宽限。达到该上限，或 `maxSessions` 已满时，本次 detach 按原有路径立即执行条件关闭，不另造一套会话准入算法。

显式 close、delete/archive teardown、kill ownership、channel failure 与 runtime shutdown 继续走各自无条件路径并清除宽限。daemon 使用现有 metrics sampler 的 5 秒 tick 计算 root 内存压力；达到 hard 或 critical 时，各活跃 workspace runtime 通过 `closeIfChildUnheld` 从最旧开始释放符合条件的 detached-retained entry，已附着或仍持有工作的会话不受影响。`memoryPressureMode: off` 关闭压力告警与定向回收，但保留压力读数。条目数、TTL 与压力回收共同约束热保留，不添加第二个 timer。

### 3. 先剖析冷恢复，再选择优化点

使用隔离的真实 daemon 做基准，before/after 交错采样；在涉及文件页缓存或进程冷启动时分别控制条件。记录 HTTP wall time、现有 restore-stage 属性、内存与会话身份，覆盖：

- frontier 与 foliate 两种布局的 `historyPageSize:200` 分页；
- SDK/ACP 客户端省略分页大小时的 full replay；
- compressed 与 uncompressed model history；
- 小/大 transcript，含超大记录；
- clean 与 one-dangling prompt ledger。

fresh ACP-channel 启动与 restore 阶段成本分开报告，未归因开销单列。优先复用可靠现有 harness，不重复搭建其装配逻辑。

根据测量选择最小优化。初始候选是重复整段 replay 序列化，以及 dangling-ledger reconcile 中条件触发的旧式全量加载；writer-lease 与快照校验要求当前 transcript 权威，因此不允许用缓存或跳过 fresh index 的方式抄近路。任何优化都必须保持 canonical model history、replay 形状/cursor、分页上限、降级、artifact restore 和后续 prompt 行为。若测量否定两个候选，就继续分析下一个实测热点，不宣称未经测量的提速。

## 预计涉及文件

- ACP Bridge 生命周期/类型及配套测试：detached retention 与压力释放。
- CLI serve 默认值、metrics-sampler 接线、daemon 配置文档及测试。
- 一个经测量确定的冷恢复站点及配套回归/性能计数测试。
- issue 复现记录、E2E 计划/结果与本双语设计记录。

## 验收标准

1. 默认生产配置下，detach 让空闲持久会话在有界窗口内保持 live；窗口内 reload 返回 `attached:true`，且会话身份不变。
2. TTL 到期、四条目上限、`maxSessions`、reset、显式 close/kill 与 hard/critical 内存压力只释放预期的合格会话；已附着和仍持有后台工作的会话保留。
3. 文本/无订阅行为保持原有挂起修复：session notification 不会冒充普通文本回复。
4. 冷恢复基准给出可比较的 before/after 数据；选中的优化消除了实测工作，外部可见恢复结果一致。
5. 大会话 smoke 覆盖分页与 full replay、超大行、相邻会话切换、后台任务与 worktree 操作，无会话/历史丢失或无限 spinner。

## 范围边界与待决问题

不建立无界 session cache、第二套 supervisor/reaper，也不建立跨进程 transcript-index cache。不削弱 close guard、writer-lease ownership、快照检查、replay 上限或 reset containment。后台任务和未确认工作继续由既有工作所有权规则保留，而不是依赖新的 detached 宽限。

## 已交付机制与评审修正轮测量（2026-12-10）

基线定位出：恰好存在一个 dangling prompt 的 ledger 需要终态重建时，会额外发起旧式会话全量加载。交付改为复用 ACP 子进程本来就要计算的选择性投影，把结果传给 ledger；`classifySessionPromptReconciliation` 同时服务投影路径与旧式回退，避免两套归因规则分叉。projection 请求只把共享 classifier 所需的活动链 UUID 纳入选中记录（包括 Goal 预读的 bootstrap 记录），普通 replay 仍受分页/内存上限约束。子进程通过私有 `qwen.session.promptReconciliation` 传递判定结果；bridge 对原请求 `{ v:1, promptId, at, tailUuid?, latestOtherTerminalAt, wedgedOtherTerminal }` 完整校验后提取 `{ outcome }`，并从公开及缓存状态中删除这一私有载荷。ledger 仅在把投影目标与当前 admission、marker、其他 terminal 和 deadline 字段逐一核对相符后才省去 `SessionService.loadSession`；若 ledger 归属、提交顺序或终态无法判明，保留权威旧加载作为回退。deferred fire/discard 分支和普通分支均接收同一 verdict。旧式全量恢复对歧义 transcript 仍然 fail-closed。

热保留继续复用同一个自动关闭基础设施，不另设缓存进程。生产 `qwen serve` 默认解析为 60 秒，并把解析后的值传给每个 runtime 构造点；显式 0 仍立即关闭。prompt settled 后首次申请 detach 宽限时会取消旧 deadline，并以本次 detach 的时刻起算；成功 reattach 会取消 detached-retention 标记。内存压力逐条回收时，在每项顺序条件关闭之前重新核验该标记、当前无注册客户端以及自动关闭资格，确保轮候中的另一个 entry 在前一项 await 期间 reattach 后不再被关闭。四条上限只数真正的 detached-retention entry，`maxSessions` 保留准入余量。worktree reset、显式 close、kill、失败初始化和 runtime 停止仍走原有条件或立即关闭路径。`memoryPressureMode:'off'` 保留压力读数，但抑制告警与定向回收；不抑制 bounded replay 或普通 idle teardown。

任何检出本仓库的开发者可直接运行的已提交验证命令：

```bash
NODE_OPTIONS=--max-old-space-size=6144 npm run build && npm run bundle
cd packages/acp-bridge && npx vitest run src/session-detached-retention.test.ts src/bridge.test.ts
cd ../core && npx vitest run src/services/session-transcript-reader.test.ts src/core/turn-interruption.test.ts
cd ../cli && npx vitest run src/serve/prompt-terminal-ledger.test.ts src/serve/server/session-restore.test.ts src/serve/daemon-memory-pressure-reclamation.test.ts src/serve/routes/session-worktree-reset.test.ts
cd ../../integration-tests && QWEN_SANDBOX=false npx vitest run cli/qwen-serve-routes.test.ts
```

如需对 `dist/cli.js` 手工做默认 detach 热保留冒烟：在隔离 `HOME`/`QWEN_RUNTIME_DIR` 下启动 `node "$PWD/dist/cli.js" serve --port 0 --workspace "$TMP_WS"`，调用 `POST /session` 创建会话，带 `X-Qwen-Client-Id` 调用 `POST /session/:id/detach`，确认 `GET /session/:id/status` 仍为 `200`，1 秒后 `POST /session/:id/load` 返回 `attached: true`；改传 `--session-prompt-settled-close-grace-ms 0` 作为立即关闭对照（`status` 变 `404`、`load` 返回 `attached: false`）。下文 24 MiB 合成语料历史测量（`frontier` 为常规活动链，`foliate` 额外索引两条废弃分支记录且仍选择同一 961 条主链，对未修改 `b5698f6b07c` 基线交替重复 3 轮、零真实模型调用）由未入库的会话本地脚本采集。

此前评审修正轮的固定 bundle SHA-256 为 `7abe480c1b3d09b5dea9b7adbc84e6bc8632e36bd392c3a81c5c4a3638c5fc51`；之后仅测试修订重新执行 CLI/workspace，生产源码保持一致。独立 test-engineer 完整执行 6/6 组（26/26 生命周期断言）和六个新 24 MiB 样本。默认 detach 后一秒 load 返回同一 session id 和 transcript 的 `attached:true`，耗时 31.14 ms，过程中未出现立即关闭。全部 13 个隔离 daemon（12 个后续加 1 个原始）均以 0 退出。deferred HTTP worktree reservation、coordinator placement 与同一 verdict 对象传入 reconcile 通过另建真实 `/tmp` rig 得到验证，不是只依据 capability 适配层的小测试。

此前 A/B 历史证据目录为 `/tmp/qwen-issue-19755-cold-review-fix-r2-ab`：36 个按交替顺序执行的样本全部正确。single-dangling、full-replay、frontier 对比的三轮中，冷加载中位数固定产物为 **1775.65 ms**、未修复为 **1853.38 ms**。未修复每轮都出现额外整文件流；修复侧根进程仅有界 64 KiB/256 KiB 读取，没有额外全文件读取。目标身份、每条且仅一条 `completed / reconstructed_from_transcript` 终态、等价 Goal/API history、replay 上限以及后续续写都保持。此处是每格三轮生成语料、每次新 daemon/session 进程，不代表丢弃 OS page cache，也不证明通用生产 p95，更不是原始 221 MiB 生产会话的数据。

评审修正严格收束在原两个目标之内：timer/cap 准入正确性、reattach 和可迁移 workspace 的安全性，以及共享 reconciliation 候选的归属。无关全局脚本红项记录在本地验证报告中，不声称全仓全绿；压力分类和生命周期成员选择均有独立定向测试。formal verifier `wf_33cd7daf142da589` 未完成，不能表述为清洁评审通过；验收以当前单元套件、实际构建产物和真实 daemon 行为验证为准。

## 第 4 轮评审线程闭环与加固（2026-12-10）

针对 PR #19799 评审（`R1-1`～`R1-13` 及其三处未审完缺口披露），最终实现补齐以下改动：

- **90 秒生产默认值（`R1-12`）**：`qwen serve` 将 `sessionPromptSettledCloseGraceMs` 默认值定为 `90000`（覆盖 issue #19755 实测的 36 秒与 64 秒两次切回间隔）。显式 `0` 保持立即关闭，底层 Bridge 嵌入方默认仍为 `0`。
- **condemned-channel、`maxSessions` 准入、尾随订阅者与槽位卫生（`R1-3`、`R1-5`、评审缺口）**：`packages/acp-bridge/src/session-detached-retention.ts` 封装关闭宽限控制器、上限计数、最旧优先排序（`promptSettledAt === null` 排最前）和回收循环（使 `session-control-plane.ts` 保持在 18380 ≤ 18396 行）。condemned channel 在 detach 或尾随订阅者断连时绝不热保留；无注册客户端时的尾随匿名订阅者断连走同一有界热保留守卫；`clear()` 同步清除 `detachedRetention`；`spawnOrAttach`、`loadSession`/`resumeSession` 与 `branchSession` 在达到 `maxSessions` 时先按最旧优先经 `closeIfChildUnheld`（`trigger: 'session_limit'`）淘汰合格 detached-retained 条目再抛 `SessionLimitExceededError`，且 `claimDetachedRetention` 计入在途槽位。
- **Managed-header 投影与共享谓词（`R1-8`、`R1-9`、`R1-11`）**：`readManagedRestoreProjection` 同样计算 `promptReconciliation`（使 `session-transcript-reader.ts` 保持在 7367 ≤ 7368 行，且 `readManagedLiveRestoreProjection` 缓存保持 target 无关）；`session-prompt-reconciliation.ts` 复用 `isApiHistoryCompressionCandidate`、补回 `isLocalSlashCommandResult` 保持镜像的原因注释，并更新 `turn-interruption.ts` 指向；`prompt-terminal-ledger.ts` 仅派生一次 `danglingPromptReconciliationTarget` 并移除加载后的不可达守卫。
- **CLI/SDK/文档口径对齐（`R1-1`、`R1-2`、`R1-4`）**：`--help`、`ServeOptions`、SDK daemon 类型、`bridgeOptions.ts`、`08-session-lifecycle.md`、`17-configuration.md`、`19-observability.md`、`20-quickstart-operations.md`、`qwen-serve.md` 与 `qwen-serve-protocol.md` 均统一反映 90 秒默认值、提前释放例外与定向 detached-retention 回收（保护已附着会话与子进程报告的后台工作，无通用堆缩减）。
- **第 4 轮验证**（bundle SHA-256 `2df691d12044b5939b3c84ed00fda3a01419ae0eb9afd89958ec8dcc0ec764b3`，零真实模型调用）：10/10 定向变异（`M1`～`M10`）全部 KILLED 并逐字节还原；Bridge 控制面套件 1228/1228；Core `session-transcript-reader.test.ts` 319/319 + `turn-interruption.test.ts` 34/34；CLI `session-restore.test.ts` 12/12 + `prompt-terminal-ledger.test.ts` 52/52 + `daemon-memory-pressure-reclamation.test.ts` 5/5 + `session-worktree-reset.test.ts` 43/43 + `acpAgent.worktree.test.ts` 3/3 + `acpAgent.test.ts` reconciliation 用例 2/2（完整前序 1026/1026）+ `run-qwen-serve.test.ts` 5 秒采样器与 90 秒默认用例 7/7；真实 daemon `integration-tests/cli/qwen-serve-routes.test.ts` 50/50；真实 daemon 90 秒默认 + `--max-sessions 2` 淘汰探针 PASS（`evictedA: 404`、`activeB: 200`、`admittedC: 200`、`refusedD: 503 session_limit_exceeded`）；会话本地真实 daemon 生命周期 6/6 组（26/26 断言）与 24 MiB 冷恢复 6/6（`wholeFileStreamObserved: false`、`ledgerTerminals: 1`）。TS 行数棘轮：本 PR 文件 0 违规（未触碰的 `routes/session.ts` 14360 > 14348 继承自 `origin/main`）。
