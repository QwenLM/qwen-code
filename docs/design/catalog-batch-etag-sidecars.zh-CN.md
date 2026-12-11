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

工作区解析后，路由先以 `usePersisted: true`、`paginateMerged: true` 尝试现有快速记录。命中时直接返回，不读取页面或 groups。未命中时捕获读前状态、注册现有 live/catalog observer，构造完全一致的完整成员（含 groups 与规范化 `workspaceCwd`），对不含 `etag` 属性的成员计算哈希，并记录同一次读取的观察值。若最终校验器与请求匹配，则把成员替换成 `notModified`。

未传 `etag` 的调用方执行原有读取，只增加校验器生成。无效、过期或未知的校验器回退到完整成员；失败成员不获得成功校验器。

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
- **live 指纹 getter 边界：** 指纹投影声明的公开字段。可变 bridge getter（`isBridgeSessionRetirementFenced` 及 `activeWorkState` / `pendingPromptCount` 的数据源）可能在公开字段不变时变化；这与现有单工作区快速路径的有界窗口相同（15 s watchdog / live-state 失效），不是新的无界过期类。
- **多客户端 / 跨源快速记录槽：** `buildFastEtagCacheKey` 按工作区而非 Origin/Host 键控。两个客户端轮询同一工作区共享一个 LRU 槽；最坏情况是互相驱逐 → 完整读取（正确性不受影响）。常见的每工作区单客户端空闲刷新收益成立。
- **`includeGroups` 使用面：** Web Shell `RecentSessions` 不带 groups 调用 catalog；`includeGroups` 缓存键维度由原生 REST 调用方使用，并由契约与真实文件系统套件钉住。
- **OpenAPI 稳定性承诺：** `x-qwen-stability: stable` 明确覆盖增量的 `etag` / `notModified` 校验器契约。旧 daemon 不会收到抢先发送的校验器（客户端只发送已学习的 ETag；HTTP 400 清空缓存并无条件重试）。
- **降级 watcher 读穿成本：** 在 Linux 上强制 `fs.watch` 失败（非 darwin 回退路径），5 工作区 × 50 行，`includeGroups: true`，无条件全量批量：healthy 中位 **39.02 ms**，degraded 中位 **70.95 ms**（+31.93 ms / +81.8%）。该成本仅影响无条件全量重建路径；条件 304 快速路径不重读 sidecar，因此空闲刷新收益（PR 的核心场景）在降级主机上仍然成立。取舍是正确性：watcher 无法保证失效时不提供过期 sidecar 数据。
