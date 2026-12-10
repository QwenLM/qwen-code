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

热保留继续复用同一个自动关闭基础设施，不另设缓存进程。生产 `qwen serve` 默认解析为 60 秒，并把解析后的值传给每个 runtime 构造点；显式 0 仍立即关闭。prompt settled 后首次申请 detach 宽限时会取消旧 deadline，并以本次 detach 的时刻起算；成功 reattach 会取消 detached-retention 标记。内存压力逐条回收时，在每项 await 之前重新核验该标记、当前无注册客户端以及 child 条件，轮候中的另一个 entry reattach 后不再被关闭。四条上限只数真正的 detached-retention entry，不影响保留 prompt 归属，`maxSessions` 为替代会话预留学生成空间。worktree reset、显式 close、kill、失败初始化和 runtime 停止仍走原有条件或立即关闭路径。`memoryPressureMode:'off'` 保留压力读数，但抑制告警与定向回收；不抑制 bounded replay 或普通 idle teardown。

复现入口是 `.qwen/e2e-tests/issue-19755-lifecycle.mjs` 和 `.qwen/e2e-tests/issue-19755-cold-benchmark.mjs`。`frontier` 是主活动链，`foliate` 会额外索引两条废弃分支记录，同时要求选择完全相同的 961 条主链记录。harness 用 `ISSUE_19755_CORPUS=large-24mib`、`ISSUE_19755_REPEAT=3`、逐 daemon 隔离 HOME/runtime、`QWEN_ENTRY=<fixed worktree>/dist/cli.js`，并用从未修改 `b5698f6b07c` 构建的 `/tmp/qwen-issue-19755-baseline-build/dist/cli.js` 作为 before，三轮交替 primary/baseline 顺序，不发起真实模型调用。

评审修正后的最终 bundle SHA-256 为 `7abe480c1b3d09b5dea9b7adbc84e6bc8632e36bd392c3a81c5c4a3638c5fc51`；之后仅测试修订重新执行 CLI/workspace，生产源码保持一致。独立 test-engineer 完整执行 6/6 组（26/26 生命周期断言）和六个新 24 MiB 样本。默认 detach 后一秒 load 返回同一 session id 和 transcript 的 `attached:true`，耗时 31.14 ms，过程中未出现立即关闭。deferred HTTP worktree reservation、coordinator placement 与同一 verdict 对象传入 reconcile 通过另建真实 rig 得到验证，不是只依据 capability 适配层的小测试。

最终 A/B 原始证据位于 `/tmp/qwen-issue-19755-cold-review-fix-r2-ab`：36 个按交替顺序执行的样本全部正确。single-dangling、full-replay、frontier 对比的三轮中，冷加载中位数固定产物为 **1775.65 ms**、未修复为 **1853.38 ms**。未修复每轮都出现额外整文件流；修复侧根进程仅有界 64 KiB/256 KiB 读取，没有额外全文件读取。目标身份、每条且仅一条 `completed / reconstructed_from_transcript` 终态、等价 Goal/API history、replay 上限以及后续续写都保持。此处是每格三轮生成语料、每次新 daemon/session 进程，不代表丢弃 OS page cache，也不证明通用生产 p95，更不是原始 221 MiB 生产会话的数据。

评审修正严格收束在原两个目标之内：timer/cap 准入正确性、reattach 和可迁移 workspace 的安全性，以及共享 reconciliation 候选的归属。无关全局脚本红项记录在本地验证报告中，不声称全仓全绿；压力分类和生命周期成员选择均有独立定向测试。formal verifier `wf_33cd7daf142da589` 未完成，不能表述为清洁评审通过；验收以最终单元套件、实际构建产物和 test-engineer 的行为验证为准。
