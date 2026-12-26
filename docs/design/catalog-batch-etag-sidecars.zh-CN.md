# 批量目录条件请求与 Sidecar 读取一致性

- 状态：已实现
- 日期：2026-12-11
- [English version](./catalog-batch-etag-sidecars.md)

## 背景

0.29.9 线上访问日志样本中，`POST /sessions/catalog` 与 `GET /workspaces/:workspace/sessions` 合计占 HTTP 服务耗时 52.9%。即使没有工作区变化，批量刷新仍会重建所有选中页面；live 列表指纹又通过序列化整个 summary 对象生成，使空闲 Web Shell 刷新承担了不必要的成本。

当前 `main` 基线已经具备若干关键机制：单工作区列表的有界 ETag 快速记录、持久化目录是否存在的缓存探测、PR/artifact/goal/prompt-ledger 行级读取缓存，以及精确的 `onSidecarDirty` 失效。本设计扩展这些机制，而不是另建平行缓存。新的存在性探测已带缓存，因此不会重新引入旧版 `size: 1` 完整列表探测。

## 目标

1. 允许 `POST /sessions/catalog` 的每个 selector 可选携带上次响应的校验器。未变成员返回精简的 `notModified`，不再重建并序列化页面。
2. 单工作区与批量读取共用快速记录实现，同时禁止不同分页或 groups 表示互相复用记录。
3. 只哈希可能影响列表成员、排序或响应内容的公开 live-summary 字段；未公开的运行时字段不能让未变响应失效。
4. 只在所属 watcher 健康时使用行级 sidecar 快照。精确 dirty 事件淘汰单个会话，watcher 降级时绕过保留读取。
5. Recent Sessions 在成员 `notModified` 时重放缓存页面；旧 daemon 与非条件调用方保持原行为。

## 非目标

- 修改 recency 存储或 `enrichRecencyTimes`（S1）。
- 修改 standalone-session service（S3）。
- 修改 Rust／原生扫描器（S6–S8）。
- 整个批次使用 HTTP 304。外层始终为 HTTP 200，因为各成员可独立变化或失败。
- 删除有意出现在列表响应中的 live 字段。`updatedAt`、活跃状态、待处理交互等易变字段只要改变响应，仍必须使校验器失效。

## 现状分析

`session-list-etag.ts` 已记录构造单工作区响应时实际观察到的 live 状态、持久化内容版本和 sidecar 版本。快速路径在页面构造前比较 live 状态、organization 文件戳、持久化版本和 worktree 标记。批量列表已经提供两个 observer，可在同一次读取中捕获这些观察值，无需第二次列表。

`session-list.ts` 已缓存页内各行的 PR、artifact、goal、prompt-ledger 与 worktree 读取。`PersistedSessionListCache` 在 `.pr.json`、`.artifacts.json`、`.goal.json`、`.jsonl` 或 `.ledger.jsonl` 变脏时删除对应会话的缓存项。剩余一致性问题是 watcher 不健康时仍可能复用保留读取。

OpenAPI 文件此前没有收录这条 capability-gated 路由。把它加入受支持的集成文档时，也必须同步 integration guide 行和契约测试 operation 映射；只向 JSON 添加未登记路径会违反仓库文档契约。

## 方案

### 1. 成员级条件目录读取

每个 selector 接受可选 `etag`（最长 256 字符）。成功的完整成员可返回 `etag`。条件命中且未变的成员返回：

```json
{
  "workspace": "workspace-a",
  "workspaceId": "workspace-a",
  "cwd": "/canonical/workspace-a",
  "ok": true,
  "status": 304,
  "notModified": true,
  "etag": "W/\"sl-…\""
}
```

这是成员表示，不是 HTTP 304。批次继续保持响应顺序、trust 检查、runtime generation 检查、成员错误隔离、并发上限、中止处理和完整成员 512 KiB 限制。

工作区解析后，路由先以 `usePersisted: true`、`paginateMerged: true` 尝试现有快速记录。命中时直接返回，不读取页面或 groups。未命中时捕获读前状态、注册现有 live/catalog observer，构造完全一致的完整成员（含 groups 与规范化 `workspaceCwd`），对规范化成员计算哈希——即完整成员去掉回显的 `workspace` 选择器、再去掉 `etag` 属性本身——并记录同一次读取的观察值。若最终校验器与请求匹配，则把成员替换成 `notModified`。

未传 `etag` 的调用方执行原有读取，只增加校验器生成。无效、过期或未知的校验器回退到完整成员；失败成员不获得成功校验器。

如果最后的逐行检查发现活跃任务并移除 `needsContinuation`，页面就不再对应先前的 live 快照。GET 和批量读取都会撤销本次响应的版本观察值：正文仍会生成校验器，但不能写入快速记录。仅在写入时再次采样会漏掉已经结束的任务。

### 2. 表示隔离与 live 指纹

快速记录键在现有 workspace、cursor、filter、archive、persisted/live 维度之外，加入 `paginateMerged` 与 `includeGroups`。即使 `view` 不是 `organized`，`includeGroups: true` 也必须校验 organization-store 文件戳，因为只修改 groups 也会改变成员正文。

live 指纹使用排序后的 `BridgeSessionSummary` 公开字段显式投影。未列入的运行时簿记字段不参与哈希；当前所有可能影响响应字节、成员归属、活动排序或 cursor 排序的字段仍保留。必须继续使用响应构造实际观察到的 summary，不引入近似的 live-state TTL。

### 3. Sidecar 快照一致性

保留现有精确 dirty 事件删除机制。watcher 健康时，行级 sidecar 读取可沿用现有有界 TTL；没有健康 watcher 时直接绕过保留读取，即使两次读取发生在同一毫秒也不能命中。每个已解析列表快照仍可复用一次已读取的 metadata。该降级只会增加磁盘读取，不改变 transcript 或 artifact 内容。

### 4. Web Shell 重放缓存

Recent Sessions 跨刷新保留成功成员页面与校验器，键覆盖 daemon client、工作区身份、cursor、filters、page size、sort 和 groups 开关。只有服务端曾返回校验器时，后续请求才携带它。缓存最多保留最近写入的 200 个成员页面。

成员 `notModified` 时，缓存页面重新进入现有分页、去重与排序流程。若找不到匹配缓存页，客户端删除该校验器并无条件重读；绝不把 `notModified` 当成空页。scope 变化清空缓存，普通轮询与 live-state 唤醒保留缓存。错误及旧版不支持路由的回退语义不变。

SDK 暴露可选请求校验器与新成员联合类型。Welcome Suggestions 不发送校验器，并显式忽略 `notModified` 成员，避免把它当成页面。

### 5. API 文档

批量协议文档说明请求／响应校验器及混合成员结果。OpenAPI、REST integration guide 与契约测试 operation map 描述相同路由和 schema。外层使用 `Cache-Control: no-store`；成员 `status: 304` 只是紧凑重放指令，不是 HTTP 缓存响应。

## 备选方案

- **整批 ETag：**不采用；任一成员变化或失败都会迫使所有工作区重建。
- **批量专用版本计数器：**不采用；会重复 live/persisted/organization/worktree 校验规则，并增加错误 304 风险。
- **从指纹中删除全部易变 live 字段：**不采用；其中许多会返回给客户端。安全优化是排除非公开字段，而不是提供过期可见状态。
- **仅靠 TTL 缓存 sidecar：**watcher 降级时不采用；绕过保留读取更简单且安全。
- **新增全局 Web Shell catalog store：**不采用。Recent Sessions 已拥有分页与刷新生命周期，在这里保存小型成员页缓存的消费者更少、重置规则更清晰。

## 验收标准

1. 未携带成员校验器的旧请求保持原有页面字段与错误行为；成功的完整成员可额外返回 `etag`。
2. 未变条件成员返回 `notModified`，且不调用页面／groups 构造；变化成员返回完整内容与新校验器。
3. 混合批次中的未变、变化、空页和失败成员互不影响。
4. 公开 live 字段变化使校验失效，非公开字段抖动不影响；`paginateMerged` 与 `includeGroups` 不交叉命中，groups-only 变化会使校验失效。
5. 热 sidecar 读取避免重复磁盘读取，精确 dirty 事件淘汰一个会话，不健康 watcher 绕过保留读取。
6. Recent Sessions 会发送已学习校验器、重放缓存页、对缓存缺失的条件响应无条件重试，并在 scope 变化时重置。
7. 使用相同 20 工作区语料，对 base 与最终 head 做真实回环 A/B，报告完整／条件请求耗时和字节数，以及单工作区 304 耗时。
8. 执行 build、typecheck、相关 Vitest、SDK/OpenAPI 契约、格式、lint 与行数棘轮；基线继承失败与本切片回归分开报告。

## 实施清单

- [x] 批量成员 ETag 协议与服务端快速路径
- [x] live 指纹投影与按表示隔离的快速键
- [x] watcher 降级 sidecar 旁路及专项测试
- [x] SDK 与 Recent Sessions 条件重放
- [x] 协议、OpenAPI 与 integration-guide 契约
- [x] 真实 A/B 基准与双语最终验证结果

## 验证结果（2026-12-11）

最终回环 A/B 使用 20 个工作区、每个 50 个持久化会话，以及真实 PR/artifact/goal/prompt-ledger sidecar；共 3 轮 daemon 测量并交替两臂启动顺序，runtime 目录完全隔离。base 是 `d891a1c91653f89ce7da67c9e3048bbf37442958` 的干净构建，final bundle 使用与本改动一致的生产代码。计时前的结构门禁要求 base 不含成员 ETag、final 的 20 个成员均含 ETag。每臂获得 9 个完整批量、15 个热刷新和 15 个单工作区样本。

| 测量项（中位数；P95） |                 Base |                Final |          变化 |
| --------------------- | -------------------: | -------------------: | ------------: |
| 20 工作区完整批量     | 175.03 ms；305.37 ms | 230.47 ms；305.91 ms |      慢 31.7% |
| 热刷新批量            | 181.49 ms；278.67 ms |  52.57 ms；137.85 ms |      快 71.0% |
| 单工作区 304          |    5.45 ms；28.47 ms |     5.22 ms；7.52 ms | 中位数快 4.2% |

热刷新字节数从 628,616 降到 4,776（减少 99.2%），300/300 未变成员成功复用。按假设的 10 秒空闲刷新频率外推，每小时响应量为 226.30 MB → 1.72 MB，中位服务耗时为 65.34 s → 18.92 s。这些是回环实测，不构成远程网络承诺；绝对耗时随语料和机器负载变化。完整响应增加 860 字节（20 个成员校验器），并承担上表所示的记录开销。真实改写一个 PR sidecar 后，一个变化成员返回完整页面，其余 19 个保持 `notModified`。

构建与全仓 typecheck 通过。专项套件通过 200 项 CLI/OpenAPI 测试、651 项 SDK 测试和 50 项 Web Shell 测试。所有改动文件均通过 ESLint 与 Prettier。行数棘轮只报告 base 已有的 `acpAgent.ts` 一行超限（两条仓库断言均因同一基线问题失败）；本改动没有新增棘轮违规。

## 跟进验证（2026-12-11，main `e7da6a4c0fb`）

首轮 CI 发现新增 SDK 序列化用例使一个已超限测试文件净增 39 行，超过 30 行净增缓冲。该用例移至 56 行的 `DaemonClient.catalog.test.ts` 兄弟文件，测试总数不变。门禁自己的 evaluator 随后报告 0 个阻断项，仅保留两个面向既有大套件的 Advisory。

CI 也复现了继承的生产行数棘轮问题，因为它检查 PR head 而非最新 merge ref。合并 `origin/main` 的 `e7da6a4c0fb3ffdd9ea97057e3f1ebafe3850c3d` 带入上游缩减。合并前后，本设计涉及的生产文件 diff 为空，因此上述 A/B 仍对应同一生产改动。合并后再次通过全量 build、全仓 typecheck、200/651/50 专项测试，生产棘轮也以 9/9 通过。

## 对抗审计与真实 Daemon 加固（2026-12-11，main `95cc58ece57`）

多轮无方向与对抗审计共发现并修复 6 类边界问题：

1. 在 `session-catalog.ts` 的会话列表与 groups 读取后均立即校验 `isCurrent()`，防止已 drain/replace 的 generation 把缺少 groups 的残缺记录写入全局快速 ETag 缓存。
2. 对不含回显 `workspace` selector 的规范化成员计算 ETag，使同一工作区按 id 或 canonical cwd 访问时共享同一校验器与缓存槽而不互相驱逐，同时 512 KiB 线长上限仍按 `{ workspace, ...canonical, etag }` 精确计算。
3. 未命中时复用 `checkFastSessionListNotModified` 已读取的 `orgStamp`，并在 selector `etag` 中忽略通配符 `"*"`，防止触发合成 304。
4. 将 `LIST_SUMMARY_FIELDS` 改为由编译期穷举的 `Record<keyof BridgeSessionSummary, true>` 派生，任何未来新增公开字段都会在编译期强制表态。
5. Web Shell 将 `notModified` 判定收紧为 `member.notModified === true`；旧版严格 schema daemon 返回 HTTP 400 时清空已学习校验器并对所有并发 chunk 无条件重试一次；413 回退删除旧缓存键；`batchCatalogEnabled=false` 的清缓存移入 `useEffect`。
6. 将真实文件系统批量 ETag 测试拆入独立 `session-list-etag.catalog.test.ts` 并补齐纯 groups-only 失效见证（3 条关键守卫均通过变异击杀：`includeGroups` orgStamp、通配符拒绝、降级 watcher 读穿）。

合并 `origin/main`（`95cc58ece57`）后，隔离打包的真实 daemon（20 工作区 × 50 会话 + 真实 PR/artifact/goal/prompt-ledger sidecar，`includeGroups: true`）通过全部 8 项端到端检查：20 工作区热 304 中位 40.66 ms（613,136 B → 5,176 B）、单工作区 304 中位 3.67 ms、id/cwd 跨 selector 共享 304、通配符 `"*"` 拒绝、真实 `POST /workspaces/:ws/session-groups` 纯 groups-only 单工作区失效、4 类 sidecar 各自单工作区精准失效（每次其余 19/19 兄弟工作区保持 304）、表示隔离以及 304/200/404 混合批隔离。

## 第 3 轮 bot 验证闭环与降级 watcher 实测（2026-12-11，main `427c2224cfb`）

沙箱验证第 2 轮与 triage stage 1–3 提出的可办项均已在当前 head 闭环：

- **F1（未声明 bridge 属性进入响应却不参与指纹）：** 导出 `projectListSummary` 并应用于每个 catalog 成员会话（`{ ...projectListSummary(session), workspaceCwd: runtime.workspaceCwd }`）。未声明的 own property 不再进入 catalog 线上字节，使线上字节与快速指纹覆盖完全一致的声明字段集。真实文件系统测试在 live bridge summary 上注入 `runtimeRevision` / `internalBookkeeping`，断言响应中不含这些字段、仅改 `runtimeRevision` 仍返回 304、改 `displayName` 触发重建。
- **F2（空转的 GET 隔离与缺失的规范化哈希 / displayName 断言）：** `session-list-etag.catalog.test.ts` 的批量 runtime 补齐 `env: { effectiveEnv: process.env }` 使 `worktreeRoot` 与 `createServeApp` GET runtime 一致；新增 id 与 cwd 全量重建 ETag 相等断言、`displayName` 指纹失效测试，以及同一多工作区注册表上的纯 `includeGroups: false` 隔离断言。
- **未发 `etag` 却收到 `notModified` 的协议违规：** Web Shell 现回退到单工作区 GET（`fallbackStates`），不再让该工作区失败或消失。
- **live 指纹 getter 边界：** 指纹投影声明的公开字段。可变 bridge getter（`isBridgeSessionRetirementFenced` 及 `activeWorkState` / `pendingPromptCount` 的数据源）可能在公开字段不变时变化。watcher 健康时快速记录完全没有年龄过期：它由 live-state 变化加上 dirty-sidecar、organization-store 与 worktree 检查失效。本层唯一的年龄上限是 `UNWATCHED_ETAG_MAX_AGE_MS = 2_000 ms`，仅在 watcher 不健康时生效（`WATCHED_PERSISTED_SIDECAR_TTL_MS = 15_000 ms` 限定的是持久化 sidecar 投影复用，不是 getter 取值）。这与现有单工作区快速路径已有的窗口相同，不是新的无界过期类。
- **多客户端 / 跨源快速记录槽：** `buildFastEtagCacheKey` 按工作区而非 Origin/Host 键控。两个客户端轮询同一工作区共享一个 LRU 槽；最坏情况是互相驱逐 → 完整读取（正确性不受影响）。常见的每工作区单客户端空闲刷新收益成立。
- **`includeGroups` 使用面：** Web Shell `RecentSessions` 不带 groups 调用 catalog；`includeGroups` 缓存键维度由原生 REST 调用方使用，并由契约与真实文件系统套件钉住。
- **OpenAPI 稳定性承诺：** `x-qwen-stability: stable` 明确覆盖增量的 `etag` / `notModified` 校验器契约。旧 daemon 不会收到抢先发送的校验器（客户端只发送已学习的 ETag；HTTP 400 清空缓存并无条件重试）。
- **降级 watcher 读穿成本：** 在 Linux 上强制 `fs.watch` 失败（非 darwin 回退路径），5 工作区 × 50 行，`includeGroups: true`，无条件全量批量：healthy 中位 **39.02 ms**，degraded 中位 **70.95 ms**（+31.93 ms / +81.8%）。在降级或无 watcher 主机（如 macOS）上，两项收益明确分离：
  - **延迟 / 页面构造节省：** 受既有常量与控制流 `UNWATCHED_ETAG_MAX_AGE_MS = 2_000 ms` 限制。在该 2 秒窗口内快速路径跳过重建与 sidecar 读取；更慢的轮询节奏下快速检查过期，路由需承担上述全量重建延迟。
  - **字节传输节省：** 在**任意**轮询节奏下均成立。慢速降级轮询重建成员后，未命中路径的校验比对（`session-catalog.ts:463-467`，不检查 watcher 健康状态、也不依赖 2 秒快速路径）仍会匹配客户端校验器并返回紧凑的 `{ status: 304, notModified: true, etag }` 成员而非完整页面。
    重建路径的取舍是正确性：watcher 降级时绕过保留的行级 sidecar 读取，避免返回过期投影。

## 第 4 轮评审闭环（2026-12-12，main `a9a529b4a5c`）

第 4 轮评审发出 1 条 Critical 与 11 条 Suggestion；第 3/4 轮验证报告另留有 `F2-residual`（两个缓存键位未被作者套件钉住）与降级主机 2 秒范围限定。全部已在当前 head 闭环。

- **R1-1（Critical，文档承诺的响应头从未发送）：** `POST /sessions/catalog` 现在在 handler 入口设置 `Cache-Control: no-store`，覆盖成功信封与全部三个 handler `400` 出口（schema、semantic/source 与 `too_many_workspaces`）；第 5 轮同时在 `error-handlers.ts` 中为该路由的 JSON body-parser `400`/`413` 路径补设该头。`gzip-response.ts` 不受影响：它只对 `GET` 且响应不含 `no-store` 时镜像 ETag。
- **R1-7 + F2-residual R2/R3（快速命中判据空转）：** 统计 `listSessions` / `listGroups` **不是**决定性的快速命中判据——当持久化快照与 `page.groups` 已热时，重建同样跳过两者；而重建后重算标签恰好再匹配客户端校验器时，返回的 `notModified` 成员完全相同。套件改为通过对 `session-list.js` 的委托式 `vi.mock` 统计页面构造器调用次数，并用有界 warm-settle 循环：只有当某次请求返回 `notModified` **且**页面构造器未运行时才接受其 settle。新增两个用例钉住键位：organized 视图下的 `includeGroups` 切换（两种取值读取同一 org-store 戳，故只有键位能区分），以及两侧均 `includeGroups: false` 的「批量记录后单工作区 GET」用例（故只有 `paginateMerged` 能区分）。
- **R1-8（不可达的重试上限）：** `conditionalRetries` 守卫永不触发——检查前缓存项已被删除，而只有完整成员会重建缓存项，重建前又会先清掉重试标记。已移除该集合与死分支；`!cached` 的 GET 兜底本就给循环设了界。行为不变。
- **R1-10（OpenAPI 窄于实际载荷）：** 新增 `SessionCatalogListSummary`，声明全部 36 个实际发出的列表字段，并把 `SessionCatalogPage.sessions` 指向它；`SessionSummary` 保持不动，继续服务 `/session/{id}/status`。新增兄弟契约测试：用穷举的 `Record<keyof BridgeSessionSummary, true>` 经真实 `projectListSummary` 派生期望字段集，因此 schema 漂移与生产方漂移都会判红，并断言请求 `sortBy` 的每个枚举值都已声明。
- **R1-2：** 被 mock 的 `notModified` 成员现在带 `sessions: []`，使守卫拒绝它的原因确实是 `notModified` 分支，而非同级的「缺 sessions」判断。
- **R1-3：** 已删除的 `PERSISTED_SIDECAR_TTL_MS` 契约仍被记录在 rust-scanner 设计稿中英两版与两处测试注释里；四处均改为「仅 watcher 健康时保留 15 秒、降级时透读」。
- **R1-4：** 两份 `daemon-rest-api-reference` 设计稿共 8 处操作计数由 25 改为 26。
- **R1-5 / R1-12：** 协议文档与设计稿中英两版现在精确写出哈希输入——规范化成员，即完整成员去掉回显的 `workspace` 选择器、再去掉 `etag`。
- **R1-6：** 示例中的 `notModified` 成员改为回显请求发送的校验器，这是 daemon 唯一可能呈现的形状。
- **R1-9 / F3：** getter 盲区那条不再声称 15 秒界。watcher 健康时快速记录没有年龄过期；唯一的年龄上限是 watcher 不健康时的 `UNWATCHED_ETAG_MAX_AGE_MS = 2_000 ms`。降级主机那条现明确拆分延迟节省（受 2 秒限制）与字节传输节省（经未命中路径比对在任意节奏下均成立）。
- **R1-11：** 畸形信封表新增 257 字符 `etag` 行，断言 `400` 且未调用 list/groups。

本 head 的验证：全量 build 与全仓 typecheck 通过；CLI 专项 210/210、SDK 2710/2710、Web Shell 54/54；20 个改动 TypeScript 文件全部通过 ESLint（已确认非空跑）与全部改动文件通过 Prettier；测试体积 evaluator 报 0 个阻断项、1 个既有 advisory；生产行数棘轮通过 4,165 个文件。8 条变异各自被点名断言击杀并逐字节还原：live 投影、`includeGroups` 键位、`paginateMerged` 键位、`no-store` 头、`etag` 长度界、`notModified` 分支、OpenAPI 删 `recencyAt`、穷举 Record 的编译期围栏。正对照整体禁用快速路径后，5 个真实文件系统用例全红。打包 daemon 通过 9/9 真实对抗场景（20 工作区 × 50 会话，含真实 PR/artifact/goal/ledger sidecar），其中新增 `Cache-Control` 契约覆盖完整响应、`notModified`、schema `400`、语义 `400` 与超长 `etag` 响应，单工作区 GET 仍为 `private, no-cache`；热批量中位 32.64 ms，613,136 B → 5,176 B，单工作区 304 中位 2.63 ms。

CI 归因：本 head 的两条红车道（`Linux unit tests (shard 2/2)` 及其聚合门 `Test (ubuntu-latest, Node 22.x)`）继承自 main。一次纯 main push run（`2252cd31147`）以完全相同的断言（`promise resolved "undefined" instead of rejecting`）失败于同样 4 个 `packages/acp-bridge` 用例；本 PR 未触碰任何 `acp-bridge` 文件。此前继承的 TS 行数棘轮红已由上游 `#20036` 解决，该修复随本次合并进入。

## 第 5 轮评审与验证闭环（2026-12-12，main `f197feea1c4`）

合入最新 `origin/main`（`f197feea1c4`，带入修复 `packages/acp-bridge` shard 2/2 继承红的 `#20065`；`Linux unit tests (shard 2/2)` 与 `Test (ubuntu-latest, Node 22.x)` 均已转绿）。闭环评审 `6308278083` 的全部 5 条跟进线程、正文 1 条 deferred OpenAPI 400 注记、验证报告 `7640970910` 的全部 5 条发现，以及本地对抗审计新发现的 2 处边角：

- **R1-10（fix-induced，PR 绑定 OpenAPI 与 SDK 漂移）：** 在 `docs/developers/daemon-rest-api.openapi.json` 新增 `SessionPrCommentActivity`（3 字段）与 `SessionPrActivity`（17 字段），以追加方式为 `SessionPr` 补齐可选 `source`、`role` 与 `activity` 并保持 `additionalProperties: false`（外科改动 134 增 / 1 删）。在 `packages/sdk-typescript` 导出 `DaemonSessionPrRole` 并为 `DaemonSessionPrInfo` 补齐可选 `role?: DaemonSessionPrRole`，由 `daemon-public-surface.test.ts`（`npm run typecheck:public-surface`）和 `DaemonClient.catalog.test.ts` 钉住。扩展 `rest-integration-docs-contract.catalog.test.ts`，通过真实 `toSessionPrInfo` 及 Core 生产类型的穷举 `Record` 派生并断言 PR、activity 与 comment 全部字段集。
- **R2-2（body-parser 缺少 `Cache-Control: no-store` 与 handler 出口计数）：** `installJsonBodyParser`（`packages/cli/src/serve/server/error-handlers.ts`）现对 `POST /sessions/catalog` 的错误响应设置 `Cache-Control: no-store`（覆盖畸形 JSON `400` 与超 10 MiB `413`），不影响单工作区 `GET /workspaces/:ws/sessions`（保持 `private, no-cache`）或其他 POST 端点。协议措辞收窄为路由及其 JSON body parser 发出的响应，更正第 4 轮说明中 handler `400` 出口为 3 个（schema、semantic/source、`too_many_workspaces`），并新增经由真实 `createServeApp` 的畸形 JSON `400`、超 10 MiB `413` 及 `GET` 负向控制测试。
- **R1-9（fix-induced，降级 watcher 两项收益拆分）：** 中英双语设计文档明确拆分降级或无 watcher 主机上的两项收益——延迟/页面构造节省受 `UNWATCHED_ETAG_MAX_AGE_MS = 2_000 ms` 限制，而 99.2% 字节传输节省在任意轮询节奏下均成立（未命中路径 `session-catalog.ts:463-467` 重建后仍比较 validator 并返回紧凑 `notModified` 成员）。
- **R2-1（sidecar 新鲜度上界）：** `docs/design/2026-12-03-rust-session-scanner` 中英两版第 108 行收窄为实际强制上界——健康 watcher 若静默丢失或合并写事件最多滞后 `WATCHED_PERSISTED_SIDECAR_TTL_MS = 15_000 ms`，降级 watcher 时仍立即透读。
- **R2-3（sortBy 路由/文档漂移守卫）：** 从 `session-catalog.ts` 导出 `SESSION_CATALOG_SORT_KEYS` 并用于构建 `catalogRequestSchema.options.sortBy`，`rest-integration-docs-contract.catalog.test.ts` 改为与 OpenAPI 枚举双向比对，同时保留侧栏重放的 4 键存在性循环。
- **Deferred OpenAPI `400` 注记（`openapi.json:217`）：** 明确顶层 `400` 涵盖畸形 JSON、信封/selector 语法（含超长 cursor/validator）、共享选项与工作区数量上限；而工作区查找、trust、runtime 不可用与 cursor 解码失败作为隔离成员错误在 `200` 信封内返回，不匹配的 validator 回退完整成员。
- **本地对抗审计加固：** 在 `RecentSessions.tsx` 为每个发出的 chunk 保留局部 `sentEntries` 映射，避免并发 LRU 驱逐把合法的 `notModified` 误判为未请求协议违规；在 `RecentSessions.test.tsx` 用专用的 rotated-validator 见证替换重复的 unsolicited-`notModified` 用例，断言删除陈旧缓存并在同次刷新内立即无条件重试。

本 head 验证结果：全量 `npm run build`、`npm run bundle`、全仓 `npm run typecheck` 与 SDK `npm run typecheck:public-surface` 全部通过；CLI 专项 8 文件（含 `error-handlers.test.ts`）215/215、SDK 全量 77 文件 2711/2711、Web Shell 54/54；22 个改动 TS/TSX 文件 ESLint 报告 0 errors / 0 warnings / 0 ignored；全部改动文件 Prettier 校验通过；测试体积 evaluator 报 0 阻断（1 既有 advisory）；生产行数棘轮通过 4,165 个文件。6 条新增变异各自被点名断言击杀并逐字节还原（body-parser `no-store`、路由单边 `sortBy` 漂移、OpenAPI 删 `SessionPr.role`、OpenAPI 删 `SessionPrActivity.approvedByTotal`、SDK `typecheck:public-surface` 删 `DaemonSessionPrInfo.role`、Web Shell 忽略 rotated-validator 不匹配）。真实打包 daemon（`dist/cli.js serve`，20 工作区 × 50 会话）通过 **10/10** 对抗端到端场景——热批量 304 中位 48.24 ms（613,136 B → 5,176 B）、单工作区 304 中位 7.83 ms、覆盖 body-parser 畸形 JSON `400` 与超 10 MiB `413` 的完整 `Cache-Control` 契约，以及真实 `.pr.json`（含 `source`/`role`/`activity`/`issues`）经真实 HTTP 响应体通过 Ajv 对照 `docs/developers/daemon-rest-api.openapi.json` 的全量校验。`installJsonBodyParser` 的压缩尾部数据行为另经直连探针证实无回归（`COMPRESSED_AND_NO_STORE_SCOPING_PASS`）；独立的 `compressed-body-security.test.ts` 在本机 load 34.27 下因 `tsx` 子进程冷启动耗时 11.55 s 略超其写死的 10 s 启动超时（进程退出码 0）。
