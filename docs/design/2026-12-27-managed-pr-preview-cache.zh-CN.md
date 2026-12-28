# PR 2D：Managed PR 快速预览摘要缓存

[English](2026-12-27-managed-pr-preview-cache.md) | [简体中文](2026-12-27-managed-pr-preview-cache.zh-CN.md)

**2026-12-28 · 已实现（默认关闭，双开关门控）。** 本设计为 PR 2A 快速预览（`kind: preview`）定义进程内摘要行缓存。它由独立开关 `QWEN_MANAGED_GITHUB_PR_PREVIEW_CACHE`（默认 `false`）、显式策略窗口批准开关 `QWEN_MANAGED_GITHUB_PR_PREVIEW_CACHE_APPROVED`（默认 `false`）和独立服务端能力 `capabilities.githubPrPreviewCache: 1` 共同门控。它与 PR 2C 完整列表缓存（`QWEN_MANAGED_GITHUB_PR_LIST_CACHE`）及其数据结构完全独立。第 1 阶段（Java 后端、私有 OpenAPI `1.179.0` 与生成类型）和第 2 阶段（Web Shell 客户端/提供方/UI 与 6 语言完整对齐）已在 `feat/managed-pr-preview-cache-2d` 分支实现且双开关保持默认 `false`；在盲窗策略决定与第 3 阶段真实隔离 A/B 验证均获批准之前，生产行为保持 PR 2A 实时路径。

**基线栈与源码引用。** 所有前置 PR 均已合入 `main`（`232b2ece4690`）：[#22516](https://github.com/QwenLM/qwen-code/pull/22516)（squash `66ad678c74`，工作区 GitHub 凭据存储与 `github.com` 主机/端口校验）、[#22681](https://github.com/QwenLM/qwen-code/pull/22681) + [#22744](https://github.com/QwenLM/qwen-code/pull/22744)（PR 2B 离线 `listIdentity` 探测，Worker `workspaceGitHubListIdentity: 1`）、[#22717](https://github.com/QwenLM/qwen-code/pull/22717)（squash `6194d2c0de63`，PR 2C 完整列表缓存 + PR 2A 快速预览主体）、以及 [#22684](https://github.com/QwenLM/qwen-code/pull/22684)（squash `9aa2293a44ca`，PR 2A 控制器 `workspace_not_found` 吊销守卫）。第 2 节概括 PR 2D 改动前已合入 `main` 的 PR 2A 基线行为；下文实现细节对应基于 `232b2ece4690` 的 `feat/managed-pr-preview-cache-2d`。设计格式遵循仓库设计文档要求。

## 1. 定位与边界

PR 2C 缓存完整 `kind: ok` 列表结果，需要完整四态 CI 明细（`listVerified` 加检查分页）才能预热。在本机到 `github.com` 的慢速链路上对 `QwenLM/qwen-code` 实测，该冷读填充反复失败：默认 30 行明细查询在 10 秒内完成 0/2（全部超时），全字段 CLI 列表在 16 秒内完成 0/8，摘要加计数原型在共用 10 秒预算内整表完成 0/3。无法填充的缓存既不能提供命中也不能提供 SWR。PR 2D 只针对摘要冷读——它不需要检查明细分页、能够以秒级完成——并且只在一个固定 `60` 秒窗口内复用这些已验证公开摘要行。

| 维度               | PR 2A 实时快速预览                                         | PR 2C 完整列表缓存                                   | PR 2D 预览摘要缓存（本设计）                                                                              |
| ------------------ | ---------------------------------------------------------- | ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| 开关               | `QWEN_MANAGED_GITHUB_PR_CI_PREVIEW`（`false`）             | `QWEN_MANAGED_GITHUB_PR_LIST_CACHE`（`false`）       | `QWEN_MANAGED_GITHUB_PR_PREVIEW_CACHE` 加 `QWEN_MANAGED_GITHUB_PR_PREVIEW_CACHE_APPROVED`（均为 `false`） |
| 服务端能力         | `capabilities.githubPrCiPreview: 1`                        | `capabilities.githubPrListCache`                     | `capabilities.githubPrPreviewCache: 1`                                                                    |
| Worker 能力 / 操作 | `workspaceGitHubCiPreview: 1` / `preview`、`previewChecks` | `workspaceGitHubListCache: 1` / `listVerified`       | 复用不变的 `workspaceGitHubCiPreview: 1` / `preview` 与 `listIdentity`；不新增 Worker 操作                |
| 缓存负载           | 无；只有 `Handle` 元数据                                   | 带完整 CI 明细的完整 `kind: ok` 列表                 | 不可变公开摘要行、`hasMore`、同响应证明字段、固定时间戳                                                   |
| 新鲜期 / 窗口      | 从 `read` 开始最长 `60` 秒，无陈旧层                       | 2C 设计中 `60` 秒新鲜加 `600` 秒 SWR 陈旧窗口        | 从原始 `read` 开始 `60` 秒硬窗口；无陈旧层、无 SWR、不滑动                                                |
| 句柄行为           | 每次打开新 UUID `previewId`，上限 `128`                    | `entryId` 绑定缓存列表版本                           | 每次打开新 UUID `previewId` 和新 `Handle` 进入同一 `handles` 表（上限 `128`），绝不用 `entryId`           |
| 协议字段           | `previewId`、`remainingMs`、`observedAt`                   | `cacheMode`、`entryId`、`retainEntryId`、`fetchedAt` | 可选 `summaryCacheMode`，加响应 `fromCache` 和 `cachedAt`；绝不复用 2C `cacheMode` 或 `entryId`           |

非目标与互不干扰规则：

- 绝不读取或写入 PR 2C 的 `WorkspaceGitHubListCache`（`packages/managed-agent-server/persistence/src/main/java/com/alibaba/qwen/code/managedagent/persistence/WorkspaceGitHubListCache.java`），绝不写入 `kind: ok`、`pullRequests`、`entryId`、`retainEntryId` 或游标，也绝不把预览行当作完整 CI 列表。
- 使用独立 Java 组件（`com.alibaba.qwen.code.managedagent.github` 中的 `ManagedGitHubPrPreviewCache`），拥有自己的条目 map、LRU 顺序、字节记账和锁。只有 `Handle`/`pending` 表及其 `128` 上限留在 `ManagedGitHubPrPreview` 内，使已签发句柄由未改动的 `preview-checks` 路径校验。句柄 map 不与 2C 共享。
- 不加数据库表、磁盘快照、浏览器持久化、后台调度器、轮询、预热扫描或常驻 Worker。进程重启或路由到另一个 JVM 实例后均为空缓存、走冷读。
- 不改变 Daemon、会话绑定、Watch、Event Inbox、文件、Diff、自动修复、合并就绪判断或 `aggregateChecks()` 语义。预览仍是独立面板，绝不进入完整筛选模型。

## 2. 已核实的 PR 2A 源码行为（PR 2D 之前已合入 `main` 的基线）

本节所有路径均对应 PR 2D 改动前已合入 `main`（`232b2ece4690`，含 `#22516`、`#22681`、`#22744`、`#22717` 与 `#22684`）的源码（部分历史行号沿用原 PR 2A 评审 head `2b75af2748`/`791817ed` 以便溯源）：

- `ManagedGitHubPrPreview`（`packages/managed-agent-server/control-plane/src/main/java/com/alibaba/qwen/code/managedagent/github/ManagedGitHubPrPreview.java`）：
  - 数据模型（`25`–`27`）：`Owner(String tenant, String actor, String client, WorkspaceSelection workspace)` 和 `Handle(Owner owner, PreviewScope scope, String repositoryId, String repositoryName, Map<Integer, String> heads, long expires, long sequence)`。`handles`（`Map<String, Handle>`）与 `pending`（`Map<Long, Owner>`）是两个独立 map，由 `synchronized (handles)` 保护（`29`–`30`、`50`）。
  - 可用性与撤销（`45`–`56`）：`available()` 要求 `enabled`、非空 `executor` 和 `executor.supportsPreview()`。`revoke(tenant, actor, workspace)` 只删除匹配的 `handles` 和 `pending` 条目；目前它没有摘要缓存可清。
  - 严格请求形状（`58`–`71`）：`version` 必须等于 `1`；`request.size()` 摘要（`detail == false`）必须恰好 `4`、明细必须恰好 `7`；`clientId` 为非空字符串且不超过 `256` 字符；`workspaceId` 为字符串、`cwdRelative` 非空；明细额外要求非空 `previewId`、匹配 `[a-f0-9]{40}` 的 `headSha` 和正整数 `number`。失败抛 HTTP `400`、错误码 `invalid_request`。
  - 句柄与窗口创建（`72`–`98`）：摘要 `id` 始终是新生成的 `UUID.randomUUID().toString()`（`73`）；明细查找拒绝缺失句柄、`owner` 不匹配或 `headSha` 不匹配（`80`–`82`）；非明细打开在 `handles.size() >= 128` 或 `pending.size() >= 128` 时拒绝（`84`–`86`）；`generation` 摘要为 `++sequence`、明细为 `handle.sequence()`（`87`），摘要会把 `generation` 放入 `pending`（`89`）。单调时钟 `start` 在方法入口捕获（`59`），摘要句柄 `expires` 为 `start + TimeUnit.SECONDS.toNanos(60)`（`92`）；`deadline` 为 `start + min(expires - start, 30 s in nanos)`（`93`）。时钟是 `packages/managed-agent-server/server/src/main/java/com/alibaba/qwen/code/managedagent/config/ManagedGitHubPrConfiguration.java` 中的 `System::nanoTime`（`46`–`47`），该处开关为 `QWEN_MANAGED_GITHUB_PR_CI_PREVIEW:false`（`46`）。
  - Worker 调用与失败清理（`94`–`133`）：摘要 Worker 消息为 `{protocolVersion: 1, operation: "preview"}`（`98`），明细为 `previewChecks` 并带 `number`、`headSha`、`repositoryId`、`repositoryName`（`94`–`98`）。executor 在名为 `github-pr-preview` 的虚拟线程上运行，传入 `detail ? handle.scope() : null` 作为 `expected`，以及 `() -> credentials.workspaceToken(tenant, workspace)` 作为令牌 supplier（`103`–`104`）。`observed` 在 `task.get` 返回后取 `System.currentTimeMillis()`（`108`–`109`）。任何失败（`InterruptedException`、`ExecutionException`、`TimeoutException` 或 `RuntimeException`，`118`–`120`）都会取消 `task`（`123`），并在锁内只清理本请求自身状态：明细用 `handles.remove(id, handle)` 删除自身 `id`，摘要从 `pending` 删除自身 `generation`（`125`–`131`），绝不动其他标签页句柄或更旧的 `pending` 代次（提交 `791817ed`）。所有失败路径最终抛 `409` `github_preview_unavailable`（`132`、`230`–`231`）。
  - 摘要校验与句柄发布（`140`–`200`）：外层对象必须恰好 `7` 个字段、`kind: "preview"`、`visibility: "PUBLIC"`、`repositoryId` 非空且不超过 `256` 字符、规范 `repositoryName` 匹配 `[A-Za-z0-9_-]{1,100}/[A-Za-z0-9_.-]{1,100}` 且不以 `/.` 或 `/..` 结尾、`rows` 大小不超过 `30`、`hasMore` 为布尔值、且 `hasMore == true` 蕴含 `rows.size() == 30`（`143`–`148`）。每行必须恰好 `8` 个字段、`number` 唯一正整数且不超过 `999999999`、`headSha` 匹配 `[a-f0-9]{40}`、`title` 为字符串、存在 `author` 键（null 或字符串）、`isDraft` 为布尔值、`updatedAt` 为数值（`Long` 或 `Integer`）、且 `ci` 等于 `{state: "unconfirmed"}` 或 `{state: "confirmed", value: "none"}`（`154`–`163`）；`url` 必须等于 `https://github.com/<name>/pull/<number>`（`160`–`162`）。锁内计算 `remaining`（`178`），要求 `pending.remove(generation) != null`（`184`），清理过期句柄（`187`），把同一 `owner` 但 `scope`、`repositoryId` 或 `repositoryName` 不同的句柄视为 `changed`（`188`–`189`），若任何 `sequence > generation` 的句柄为 `changed` 则拒绝（`190`–`192`），移除更旧的 `changed` 句柄（`193`），并在 `handles.size() >= 128` 或 id 冲突时拒绝（`189`–`191`）。响应（`192`–`198`）包含 `kind: "preview"`、`version: 1`、`previewId`、`remainingMs`、`observedAt`、`hasMore`、`rows`，别无其他字段。`remaining()` 返回 `TimeUnit.NANOSECONDS.toMillis(expires - now)`，除非其至少为 `1` 且 `deadline - now > 0`，否则抛错（`227`–`233`）。
  - 明细（`checks`）校验（`202`–`225`）：要求 `handles.get(id) == handle` 且 `handle.scope().equals(result.scope())`（`205`–`208`），加正数 `remaining`（`209`）。2 字段的 `previewIncomplete` 响应返回 HTTP 200 `kind: "previewUnavailable"`、`version: 1`、`reason: "incomplete"`、`previewId`、`remainingMs`、`number`、`headSha`（`210`–`213`）。否则 Worker 负载必须恰好 `8` 个字段、`kind: "previewChecks"`、`visibility: "PUBLIC"`、匹配句柄的 `repositoryId` 和 `repositoryName`、请求的 `number` 和 `headSha`，以及 2 字段 `ci` map 且 `state: "confirmed"`、`value` 属于 `none`、`passing`、`pending`、`failing`（`214`–`220`）。它返回 `kind: "previewChecks"`、`version: 1`、`previewId`、`remainingMs`、新的 `observedAt`、`number`、`headSha`、`ci`（`217`–`218`）。只有 `reason: "incomplete"` 授权显式逐行重试。
- 工作区边界（`packages/managed-agent-server/persistence/src/main/java/com/alibaba/qwen/code/managedagent/persistence/WorkspaceFileStore.java` 与 `packages/managed-agent-server/contracts/src/main/java/com/alibaba/qwen/code/managedagent/contracts/workspace/WorkspaceGitHubExecutor.java`）：
  - `githubReads` 是共享 `Semaphore(2)`（`WorkspaceFileStore.java:70`）；`acquireGitHubRead()` 用 `tryAcquire()`，名额满时抛 `503` `workspace_files_busy`（`427`–`431`）。
  - `preview()` 构造 `Locator(null, workspaceId, cwdRelative)` 并调用 `readScope(tenant, actor, locator, true)`——工作区 reader 语义而非会话 owner 语义。它要求 `kind == "LOCAL"`，使用独立的 `previewProbes` `Semaphore(2)` 执行 `previewIdentity`，并仅在远端调用周围持有 `githubReads`。在 PR 2D 之前，尚无跳过远端 `preview` 且不获取 `githubReads` 的纯本地复验入口（`verifyPreviewScope`）。
  - Scope 与身份校验（`380`–`404`）：`gitIdentity`（`key`）来自离线 Worker `listIdentity`（经 `previewIdentity`，`381`、`418`–`425`，要求 `kind: "ok"` 和匹配 `[0-9a-f]{64}` 的 64 位小写十六进制 key）。凭据必须非 null 且 `credential.generation()` 非空白（`382`–`385`）；`PreviewScope` 是 `record PreviewScope(String revision, String gitIdentity, String credentialGeneration)`（`WorkspaceGitHubExecutor.java:10`），`PreviewResult.toString` 已脱敏（`WorkspaceGitHubExecutor.java:15`）。若 `expected` scope 非空且与算出的 `scope` 不同，派发前抛 `changed()`（`387`–`389`）。Worker auth 固定为 `mode: "token"`、`host: "github.com"`（`391`–`392`）。调用后校验 Worker `gitIdentity` 前后一致且 `credential.equals(credentials.get())`（`394`–`399`），重跑 `requirePreviewScope`（`390`、`400`、`410`–`416`——复核 `readScope(..., true)` revision、`fileRoot` 相等和中断状态），并在返回 `PreviewResult` 前移除 `gitIdentity`（`401`–`404`）。通用 `github()` 明确拒绝客户端驱动的 `preview`、`previewChecks` 和非 reader 的 `listIdentity`（`434`–`441`）；2D 必须保留该防护。
- HTTP 与能力面：
  - `ManagedGitHubPrController.java`（`36`–`60`）映射 `POST /api/agent/web-shell/v1/workspaces/github/prs/preview` 和 `/preview-checks`，设置 `Cache-Control: no-store`（`50`），调用 `service.requireReadableWorkspace(tenantId, actorId, workspaceId)`（`54`，定义在 `ManagedGitHubPrService.java:469`），拒绝时先调用 `preview.revoke(tenant, actor, workspace)` 再原样抛出（`55`–`57`）。没有关闭/释放句柄路由（`36`–`46`）：句柄活到 `expires`、显式撤销、被替换或自身句柄失败清理为止。每次成功摘要读取都会往共享 `128` 上限表插入一个新 `Handle`（`175`、`194`），所以 2A 本身在一个窗口内每次打开就累积一个句柄。
  - `WorkspaceDiscoveryController.java` 当且仅当 `preview.available()` 时声明 `githubPrCiPreview: 1`（`85`，`167` 处为带 `@JsonInclude(NON_NULL)` 的可空 `Integer`）。
- Worker 证明与 CI 逻辑（`packages/serve/src/managed-workspace-github-preview.ts`）：
  - 摘要与证明来自同一个 GraphQL `repository(owner, name)` 对象，选择 `id nameWithOwner visibility` 和 `pullRequests(first:30, states:[OPEN], orderBy:{field:CREATED_AT, direction:DESC})`（`259`–`262`），组装为 `proof`（`298`–`307`），绝不与独立元数据调用拼接。期限是 `performance.now() + 10_000`（`246`），`gh` `maxBuffer` 为 `2 * 1024 * 1024`（`277`），以 `--hostname github.com` 调用（`271`）。
  - `previewRows`（`178`–`215`）要求 `nodes.length === Math.min(30, totalCount)` 且 `hasNextPage === (totalCount > 30)`（`185`–`187`）、编号唯一且 PR URL 精确匹配（`191`–`194`）、`ci` 仅在 `c?.totalCount === 0` 时为 `{state: "confirmed", value: "none"}` 否则为 `{state: "unconfirmed"}`（`206`–`209`），并按 `updatedAt` 以 Core 秒级精度降序排序（`212`–`214`）。
  - `previewChecks` 路径复核请求的 `repositoryName` 与工作区 slug 匹配（`244`），要求每页 `repositoryId` 和 `repositoryName` 等于句柄绑定的请求值（`309`–`312`），要求 `row.number` 和 `row.headRefOid` 等于请求的 `number` 和 `headSha`（`313`–`316`），要求跨页上下文 ID 唯一且 `totalCount`/直方图一致后才调用 Core 的 `aggregateChecks(entries)`（`343`–`361`，实现在 [Core `github-prs.ts`](../../packages/core/src/utils/github-prs.ts)），并在超时、缺少 rollup 或分页漂移时返回 `previewIncomplete`（`245`、`264`、`287`、`318`、`358`、`360`）。绝不用 rollup state 或直方图单独替代 `aggregateChecks()`。

## 3. 缓存键、缓存对象与新句柄签发

2D 只存一种数据：已验证公开仓库的不可变摘要快照，按显式规范键索引。绝不缓存句柄、令牌、检查分页或来自 `preview-checks` 的已确认 CI 单元格。

- 缓存键（`SummaryKey`，所有字段在查找前由服务端派生并规范化）：
  - 工作区 reader 身份：已认证的 `tenant`、`actor`、`workspaceId`、规范 `cwdRelative`（在 `readScope(tenant, actor, locator, true)` 工作区 reader 语义下解析，绝不回退会话 owner）、以及存储 `revision`（`PreviewScope.revision()`）。
  - 工作区与凭据代次：`credentialGeneration`（`WorkspaceToken.generation()`）。在已合入 `main` 的 `JdbcWorkspaceGitHubCredentialStore.java` 中，`WorkspaceToken.generation()` 已由 `row.revision() + ":" + DigestUtils.sha256Hex(row.secret().getCiphertext())` 构造，由于每次写入的 AES-GCM 密文均带随机 IV，替换、清除重建和重建均不会重复既有代次。键中的 `credentialGeneration` 只是描述符/代次值，绝不含令牌材料。
  - `gitIdentity`：离线 `listIdentity` 产出的 64 位十六进制 `PreviewScope.gitIdentity()`（本地锚点加所选 GitHub 远端身份），绝不接受客户端传入或覆盖。
  - `repositoryId`：来自原始同响应 GraphQL 证明的 GitHub 不可变仓库 `id`。`repositoryName`（`nameWithOwner`）也存入条目并在每次观测时比对；同名但 `repositoryId` 变化视为替换而非命中。
  - 规范化查询：固定元组 `{ protocolVersion: 1, host: "github.com", state: "open", limit: 30, orderBy: "created_at_desc", author: null, search: null, cursor: null }`。PR 2A Worker 已硬编码 `first:30, states:[OPEN]` 与该排序（`managed-workspace-github-preview.ts:259`–`260`），且 Java 不接受筛选字段（`ManagedGitHubPrPreview.java:63` 的 `request.size() == 4`）；非默认筛选绝不进入预览，也绝不触碰 2D。
  - `clientId` 和浏览器标签页 ID 刻意排除在 `SummaryKey` 之外。离线 PoC 脚本 `run.mjs` 中建模的 `who`/`probe` 元组包含 `client` 和 `tab`；2D 生产设计刻意改进该模型，使同一工作区 reader 与 scope 代次内的多个标签页能共享只读摘要快照。`clientId` 仍像 2A 一样留在句柄绑定的 `Owner` 中（`ManagedGitHubPrPreview.java:26`、`72`）。
- 按 `repositoryId` 的查找索引：因为纯本地命中探测知道 `gitIdentity` 却无法在不调用 GitHub 的情况下得知 GitHub 当前不可变 `repositoryId`，存储维护一个有界二级索引，从 `LocalScopeKey`（`tenant`、`actor`、`workspaceId`、规范 `cwdRelative`、`revision`、`credentialGeneration`、`gitIdentity`、规范化查询）映射到每个本地 scope 至多一个活动 `SummaryKey`，选取原始 `sequence` 最大的条目。存储条目本身仍以包含 `repositoryId` 的完整 `SummaryKey` 为键。一旦任何新远端观测证明不同的 `repositoryId`、规范 `repositoryName` 或 scope（`credentialGeneration`、`gitIdentity` 或同 actor 的 `revision`），旧 2D 条目被淘汰，且 `(tenant, workspaceId)` 内跨同级标签页与 actor 的冲突旧句柄经 `conflictsWithHandle` 移除，而未变仓库/scope 的同级句柄继续保留；更旧的、已被取代的 `SummaryKey` 绝不再提供。在任何远端观测发生之前的远端静默替换仍属于第 6 节的盲区。
- 条目值（`SummaryEntry`，发布后不可变）：
  - 深拷贝的 `rows`（含精确 `8` 个已校验字段 `number`、`headSha`、`title`、`url`、`author`、`isDraft`、`updatedAt`、`ci` 的不可修改 map 组成的 `List`），其中 `ci` 只保留原摘要的 `{state: "unconfirmed"}` 或 `{state: "confirmed", value: "none"}`；外加 `hasMore`。
  - 来自那一次已校验响应的原始证明字段：`visibility: "PUBLIC"`、`repositoryId`、`repositoryName`，以及产生它的 `scope`（`PreviewScope`），用于相等性比对和撤销匹配。
  - 原始单调锚点 `start`（原始冷 `read()` 开始时 `clock.getAsLong()` 的纳秒值，`ManagedGitHubPrPreview.java:59`）、固定 `expires = start + 60_000_000_000` ns（`92`）、原始 `observedAt`（该原始远端摘要完成时在第 `109` 行捕获的 Unix 毫秒墙钟时间）、以及 `cachedAt`（本已校验条目被接纳入 2D 存储时的 Unix 毫秒墙钟时间）。后续命中、句柄签发或读取都不更新 `start`、`expires`、`observedAt` 或 `cachedAt`（条目 LRU 上的 `accessOrder` 只更新淘汰新近度，绝不更新时间戳）。
  - 内务字段：原始填充 `generation`（`sequence`）和记账 `bytes`（规范序列化 `SummaryKey` 加序列化 `SummaryEntry` 字段的 UTF-8 字节长度）。绝不存令牌、凭据、检查上下文、游标、合并字段或 `entryId`。
- 缓存准入（仅限冷填充，严格校验之后）：
  - 把 `summary()` 的纯校验部分（`137`–`174`，返回已校验不可变摘要值加 `heads` map）抽成共享辅助方法，使实时 2A 与 2D 准入执行完全相同的检查。结果只有在 `PUBLIC` 与行校验通过、`pending` 票据/代次检查通过、`remaining` 为正、撤销 epoch 未变、且 `scope` 与 `repositoryId`/`repositoryName` 匹配本地前后复验时才可进入 2D。绝不先把未校验的原始 Worker JSON 入库。
  - 只有以 `summaryCacheMode: "prefer"` 或 `summaryCacheMode: "refresh"` 协商的摘要请求才能从 2D 命中读取或向 2D 写入。不带 `summaryCacheMode` 的请求（包括所有旧版 2A 客户端和 2D 主机上的旧客户端）执行零次 2D 缓存命中或写入并省略 `fromCache`/`cachedAt`，同时在 2D 激活时仍执行取代/失效检查，使观测到仓库替换或 `PRIVATE` 的旧版实时读取绝不遗留陈旧 2D 条目。
  - 超大或无法保留的条目实时服务一次但不入库：若条目超过单条上限（Worker 输出上限 `2` MiB，`2 * 1024 * 1024` 字节），或在清理过期项和 LRU 项后仍放不进 `16` MiB，则跳过缓存写入而不让合法的实时响应失败。失败、部分结果、非 `PUBLIC` 或 `incomplete` 结果绝不入缓存，并按第 5 节触发撤销规则。
- 资源上限（与 2C 预算各自独立；为候选数字而非 JVM 堆测量值）：

| 资源                | 上限与行为                                                                                                                                                          |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SummaryEntry` 条数 | 2D 自有 map 内 LRU 最多 `128` 条；每次查找和写入清理 `now >= expires` 的条目                                                                                        |
| `SummaryEntry` 字节 | 键加值总记账字节最多 `16` MiB（`16,777,216` 字节，`16 * 1024 * 1024`）；单条最多 `2` MiB（`2,097,152` 字节）；独立于 2C 的 `16` MiB 候选预算，也不是 JVM 堆上限保证 |
| 活动 `Handle` 表    | `ManagedGitHubPrPreview` 中共享的既有 `handles` map，最多 `128` 个活动句柄（`ManagedGitHubPrPreview.java:84`、`189`）；`2D` 不另建第二张句柄表                      |
| 待完成打开          | 共享既有 `pending` map，最多 `128` 条（`85`）；冷未命中在此登记票据；热命中用同一上限内跟踪的短生命周期本地票据，跨 I/O 不持锁                                      |
| GitHub 读取名额     | 远端 `preview`/`previewChecks` 共享既有 `Semaphore(2)`（`WorkspaceFileStore.java:70`）；纯本地热命中复验绝不获取或占用这些名额                                      |

- 每次打开都签发新句柄（命中或未命中皆然，绝不复用句柄 ID）：
  - 生成服务端新的 `UUID.randomUUID()` `previewId`（沿用 `ManagedGitHubPrPreview.java:73` 模式；摘要请求绝不接受调用方传入的 `previewId`），从快照自身的 `number` → `headSha` 对新建 `Map.copyOf(heads)`，并构造新 `Handle`：携带调用方 `Owner`（含本请求的 `clientId`）、刚复验的 `PreviewScope`、条目 `repositoryId`/`repositoryName`、原始 `expires`，并以快照原始观测代次 `entry.generation()` 作为 `sequence`（使并发的较新实时 `"refresh"`/旧版句柄与并发撤销始终优先于陈旧缓存命中）。
  - 只在同一套准入规则下插入 `handles`：清理 `expires - now <= 0`，校验票据有效性和 `remaining`（`> 0` ms，且在本次打开起算的 `30` s 单次操作 `deadline` 内），强制 `handles.size() < 128`（仍满时以 `409` `github_preview_unavailable` 拒绝——绝不为给缓存命中腾位而淘汰其他标签页的活句柄），并同时检查 `handles`（`h.sequence() > entry.generation() && changed.test(h)`）与 `cache.hasNewerConflictingEntry(...)`，绝不复活已被取代的 scope/repo。
  - 独立条目表与共享句柄表的后果：从 2D LRU 淘汰一个 `SummaryEntry` 绝不使其已签发的 `Handle` 失效（该句柄保有自己的 `repositoryId`、`repositoryName`、`heads`、`scope` 和 `expires` 直到 `60` 秒或撤销）。反之，安全撤销会同时清除 2D 条目和句柄。
  - 热路径交付顺序（`summaryCacheMode: "prefer"`、能力已协商、开始命中前找到 fresh 候选）：
    1. 校验精确的允许请求键集合与类型；认证 `actor`、执行 `service.requireReadableWorkspace(...)`（拒绝时调用扩展后的 `revoke`）、同步检查 `enabled`/`previewCacheActive` 并在 30 s 有界虚拟线程内检查 Worker `available()`；若能力或开关关闭，绝不读缓存（未协商客户端本就不发送它；无能力却发送了 `summaryCacheMode` 的客户端得到 `400` `invalid_request`）。
    2. 捕获 `(tenant, actor, workspaceId)` scope 桶的撤销 epoch 票据（仅追踪活跃在途票据；空闲桶不保留 epoch 条目），并通过 `WorkspaceGitHubExecutor.verifyPreviewScope`（实现在 `WorkspaceFileStore` / `WorkspaceGitHubPreviewSupport`，使 `WorkspaceFileStore` 降至 `795` 行、低于 `800` 行棘轮阈值）执行本地 reader 边界复验：执行 `readScope(..., true)`（仅 `LOCAL`）、注册/挂载/根目录/规范 `cwdRelative`/revision 检查、通过离线 `listIdentity` 取当前 `gitIdentity`、加载 `WorkspaceToken` 并要求非空白 `token()`/`generation()` 与凭据相等，返回新的 `PreviewScope`。它不获取 `githubReads`，也不执行远端 `preview`。
    3. 经 `LocalScopeKey` → `SummaryKey` 解析候选并检查 `now < entry.expires`（严格早于 `60` 秒）。纯未命中或选中前已过期的条目走正常冷 2A 实时路径（并删除过期条目的远端字段）。一旦某个特定 fresh 条目被选为命中，准备带 `fromCache: true`、原始 `observedAt`、`cachedAt`、原始 `start`/`expires` 与 `entry.generation()` 的命中元数据。
    4. 在最终短锁插入 `handles` 之前（不在任何阻塞调用中），运行准备后的本地一致性检查：第二次离线 `verifyPreviewScope`（`gitIdentity`/`revision`/`credentialGeneration` 比对与凭据相等，对应 `WorkspaceFileStore` 派发后校验），然后进入最终 `handles` → `cache` 短锁，验证本请求的 `pending` 票据与撤销 epoch 仍未变化、不存在更新的冲突句柄或缓存条目取代 `entry.generation()`、`remaining(entry.expires, hitDeadline, now)` 为正、`now < entry.expires` 且 `handles.size() < 128`，再原子插入已校验 `Handle`（避免任何未校验句柄短暂暴露给 `preview-checks`）。每次命中执行 `2` 次本地身份检查（查找前与插入前），与 PoC 探测计数口径一致。
    5. 若第 4 步失败——跨过 `60` s 窗口、超过共 `30` s 期限、epoch 已撤销、scope/凭据已变或条目被显式作废——不插入句柄，丢弃过期/已失效缓存条目，并抛 `409` `github_preview_unavailable`。命中竞态失败后绝不在同一请求内隐式重试远端冷读，也绝不回退交付旧缓存行。

## 4. 过期、SWR 策略、并发与协议兼容

固定窗口与过期语义：

- 龄期按单调时钟从原始冷 `read()` 入口 `start` 计（`ManagedGitHubPrPreview.java:59`、`92`），绝不从首次渲染、最近命中或句柄重签起算。fresh 意为 `now < entry.expires` 且 `remaining()` 至少 `1` ms（Java `TimeUnit.NANOSECONDS.toMillis` 截断亚毫秒余量，`227`–`233`）。慢速原始 Worker 调用已占用窗口：PoC 中 `t = 0` s 开始、`t = 5` s 交付的冷读 `remainingMs` 为 `55000`，`t = 59` s 的命中 `remainingMs` 为 `1000` 且 `observedAt` 保持原值。
- 在 `now >= expires`（`>= 60` s）时，2D 条目过期：从存储移除该条目并清除其远端摘要字段（`rows`、`hasMore` 和可复用证明负载）。过期远端字段绝不交付、绝不作为陈旧兜底、也绝不为后台比较而保留。既有 `Handle` 携带同一 `expires`，因此 `checks()` 也会经 `remaining()` 拒绝它们（`209`、`227`–`230`）。`60` 秒后的新打开执行冷实时 `preview` 读取，只有新起算的窗口才可返回至多 `60000` ms `remainingMs`。
- 不滑动寿命，也不设 `600` s 陈旧层。与 PR 2C 设计的 `60` 秒新鲜加 `600` 秒陈旧不同，2D 根本没有 `stale` 状态。

默认打开与 SWR/后台更新策略：

- 2D 协商客户端的默认 `preview` 打开意为 `summaryCacheMode: "prefer"`。fresh 命中通过本地复验后，Java 直接返回摘要，不做任何远端 GitHub 调用、不等待在途刷新、也不派生后台刷新。v1 没有 SWR，也没有 Java 调度器或定时器线程。
- 与 PR 2A「首次 preview 返回 60s 句柄」及 `remainingMs` 的兼容：2A 代码本就以 `start + 60 s` 锚定 `expires` 并返回剩余寿命，而非固定 `60000`（`92`、`178`、`192`、`223`），因此任何耗时 `d` ms 的冷读本来就返回约 `60000 - d` ms。2D 在命中和未命中上都保持该精确公式。缓存命中绝不修改任何已签发 `Handle` 的 `expires`，绝不复用旧 `previewId`，绝不把新行写进既有 `Handle`（`heads` 是不可变 `Map.copyOf`，`175` 行）。从缓存命中签发的句柄发起后续 `preview-checks` 时，运行未改动的 `checks()` 绑定，针对该句柄自己的 `scope`、`heads` 和 `expires` 校验。
- 可选未来后台更新协议（明确不在 v1 范围内；若日后提出需独立评审与能力协商）：必须是绑定预期缓存代次的显式客户端发起请求（绝不向打开的弹窗主动推送，绝不复用 2C 的 `cacheMode: "revalidate"` 或 `entryId`）。后台刷新会以自己的 `start`/`expires` 和自己的已校验证明执行一次全新冷 `preview` 观测，只更新 2D 摘要缓存条目供后续打开使用，绝不修改或延长已交付给打开视图的句柄的 `remainingMs` 或 `expires`。若后续修订版还想原地更新打开视图的行，也必须签发全新的 `previewId`/`Handle`（带自己新的 `remainingMs`），且只有当视图代次、最新请求序号、`clientId` 与当前 scope 全部仍匹配时才原子替换 UI——绝不能在保留旧 `previewId` 的同时改变 `heads` 或窗口长度。

协议字段、精确校验与新旧降级：

- 能力：在 `WorkspaceDiscoveryController` 与私有 OpenAPI 中新增 `capabilities.githubPrPreviewCache: 1`（带 `NON_NULL` 序列化的可空 `Integer`，仿照 `WorkspaceDiscoveryController.java:85`、`167` 的 `githubPrCiPreview`）。当且仅当 PR 2A 预览可用（`enabled` 开关 `QWEN_MANAGED_GITHUB_PR_CI_PREVIEW`、`executor.supportsPreview()` 和匹配打包可执行文件的 Worker `workspaceGitHubCiPreview: 1`）、`QWEN_MANAGED_GITHUB_PR_PREVIEW_CACHE=true`、`QWEN_MANAGED_GITHUB_PR_PREVIEW_CACHE_APPROVED=true` 且存在 `capabilities.githubPrCiPreview` 时才声明。无需新 Worker 能力，因为 Worker `preview` 与 `listIdentity` 协议不变。
- 请求字段：可选 `summaryCacheMode` 仅用于 `preview`，允许值为 `"prefer"` 或 `"refresh"`。把 `ManagedGitHubPrPreview.java:63` 的严格字段数检查从 `request.size() != (detail ? 7 : 4)` 改为精确允许键集合校验：旧版摘要集合 `{version, clientId, workspaceId, cwdRelative}`（`4` 个键，纯 2A 实时路径、零 2D 缓存命中/写入，仅在 2D 激活时执行取代/失效检查），协商摘要集合 = 旧版集合加可选 `summaryCacheMode`（`5` 个键，若存在 `summaryCacheMode` 必须是 `"prefer"` 或 `"refresh"`），明细集合不变（`7` 个键；`preview-checks` 上带 `summaryCacheMode` 一律 `400` `invalid_request`）。未知键、`summaryCacheMode: null`、或未协商 `githubPrPreviewCache: 1` 能力却发送 `summaryCacheMode` 均继续拒绝。
- 仅 `preview` 摘要上的响应字段（`previewChecks` 和 `previewUnavailable` 形状绝不变）：

| 字段          | 存在规则                                                                                                      | 精确含义与客户端处理                                                                                                                                                                           |
| ------------- | ------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `fromCache`   | 当请求按 2D 协商（带 `summaryCacheMode` 且能力激活）时每个 `preview` 响应都带；不带 `summaryCacheMode` 时省略 | 布尔值：仅当行来自已校验 2D `SummaryEntry` 时为 `true`；每次冷读或 `"refresh"` 实时读取均为 `false`                                                                                            |
| `observedAt`  | 如 2A 一样在所有 `preview` 和 `previewChecks` 响应上存在                                                      | Unix 毫秒（数字）：`fromCache: false` 时为原始实时摘要完成的墙钟时间（`110`）；`fromCache: true` 时逐字复制原摘要的 `observedAt`——绝不用命中墙钟时间覆盖，因此新旧客户端看到的都是真实数据年龄 |
| `cachedAt`    | 仅当 `fromCache` 为 `true` 时存在；否则省略                                                                   | Unix 毫秒（数字）：条目经校验最初被接纳入 2D 缓存的墙钟时间；仅作诊断，绝不用于过期计算                                                                                                        |
| `remainingMs` | 如 2A 一样在所有摘要响应上存在                                                                                | 句柄固定原始窗口的正整数毫秒余量（`floor((expires - now) / 1_000_000)`，Java long 截断）；客户端仍保守扣除往返耗时，绝不重置它                                                                 |

- 刻意不增加 `summaryObservedAt`：保留 `observedAt` 本身就是原摘要观测时间戳，可避免两个互相竞争的观测时钟，而 `cachedAt` 和 `fromCache` 已明确表达缓存来源。同步更新私有 OpenAPI（`packages/managed-agent-server/contracts/src/main/resources/openapi/managed-agent-public-api.openapi.json`）、`SurfaceRegistry`、`capability-parity`、生成类型、手写原始客户端（`packages/web-shell/client/components/managed/java-managed-agent-client.ts`）与提供方（`packages/web-shell/client/components/managed/java-managed-agent-provider.ts`），以及 `ManagedGitHubPrsDialogs.tsx` 与 `ManagedPrPreview.tsx`，显式映射字段。
- 新旧互操作矩阵：

| 客户端与主机组合                                           | 行为                                                                                                                                                   |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 旧客户端（无 2D 代码）→ 2D 主机且开关和批准打开            | 客户端不发 `summaryCacheMode`；服务端走实时 2A 读取、零 2D 缓存命中/写入（仅执行取代/失效检查），返回精确的旧版响应键（无 `fromCache`、无 `cachedAt`） |
| 支持 2D 的客户端 → 旧主机或 2D 开关/批准关闭               | 能力 `githubPrPreviewCache` 缺失；客户端绝不发送 `summaryCacheMode`，行为与 PR 2A 完全一致                                                             |
| 挂载后或会话中能力消失                                     | 客户端停止发送 `summaryCacheMode`，按 2A 能力丢失规则清空当前预览行/句柄，绝不在无用户操作时静默重放失败的协商请求                                     |
| 客户端错误地向未打补丁的 PR 2A 主机发送 `summaryCacheMode` | 旧的严格 `request.size() != 4` 检查以 `400` `invalid_request` 拒绝（安全失败，不产生缓存混淆）；正常客户端受能力门控绝不会这样做                       |
| 到达 2D 主机的旧版未协商请求                               | 走 `request.size() == 4` 旧分支接受，零 2D 缓存命中/写入（仅执行取代/失效检查），响应绝不含 `fromCache`/`cachedAt`                                     |

并发、单飞策略与撤销屏障：

- 2D v1 不建跨标签页共享在途 `Flight` map，也不设跟随者队列（对比 2C 的 `WorkspaceGitHubListCache.java` 中 `34`–`42` 行的 `Flight` 类、`61`–`75` 行 `29750` ms 共享 `request` 包装超时及跟随者计数）。每个冷未命中都在共享的 30 s `deadline`（`ManagedGitHubPrPreview.java:93`）、2 名额 `githubReads` 信号量和 `128` `pending` 上限下执行自己的 2A 实时读取。当两个远端名额都被占用时，`tryAcquire()` 以 `workspace_files_busy` 失败（`WorkspaceFileStore.java:427`–`431`）；2A 只移除该请求自身的 `pending` 代次（`pending.remove(generation)`）并向调用方返回 `409` `github_preview_unavailable`（`ManagedGitHubPrPreview.java:120`、`125`–`132`），保留其他活句柄。2D 保留这一精确的外部状态码/错误码，并在容量拒绝时保留其他活句柄及其缓存摘要。
- 并发未命中与发布顺序：同一 `LocalScopeKey` 的并发冷未命中不合并为共享 future。在缓存锁内，冷候选只有在 `generation`（`sequence`）严格大于同一 `LocalScopeKey` 现有条目的代次（或当前无条目）时才发布；更慢完成的更旧读取不能覆盖较新的缓存条目。句柄侧 `changed` 和 `sequence > generation` 检查（`ManagedGitHubPrPreview.java:183`–`188`）继续拒绝过时的 repo/scope 替换。
- 同 owner 并发打开：生产 2A 的 `pending` 以 `generation` 而非 `Owner` 为键（`87`–`89`），失败读取只从 `pending` 移除自身 `generation` 或从 `handles` 移除自身 `id`（`125`–`130`）；除 `128` 容量上限（`84`–`86`）外，绝不因 `Owner` 相同而拒绝第二次并发打开或清理同 owner 记录。（PoC 脚本里 `pending.has(who)` 拒绝是更严格的模拟规则。）2D 保留 2A 基于代次的 `pending` 语义，使多标签页行为与 2A 一致。
- 撤销 epoch 与锁纪律：
  - 维护仅追踪活跃在途票据的双层单调 epoch 模型（`long`，递增后严格为正，缺失时按 `0` 读取）：工作区级显式轮换/撤销 epoch（`workspaceRotationEpochs`，仅在凭据轮换、工作区级显式撤销或观测到 `credentialGeneration` 变化时递增）、工作区观测仓库 epoch（`workspaceEpochs`，同时在 scope/证明失效与身份变更时递增以拦截在途发布），以及按 actor 隔离的 epoch（`actorEpochs`，在单 actor 拒绝时递增）。epoch 条目仅在桶有活跃在途票据时写入，活跃计数归 `0` 时立即删除，确保空闲或默认关闭时 epoch map 为空。
  - 执行 `task.get`、`executor.preview`、离线 `listIdentity` 子进程、SQL 查询或凭据加载时，绝不持有缓存监视器或 `synchronized (handles)` 监视器。确需同时拿两把短锁时固定顺序为先 `handles` 后 `cache`，绝不反向；I/O 一律在两把锁之外。
  - 2D 激活时，每次摘要读取（协商冷填充、缓存命中及旧版 4 键摘要读取）以及 `preview-checks` 都在开始时捕获 `EpochTicket`，并在嵌套 `finally` 完成失败处理后再释放。摘要读取在发布或返回前要求三层 epoch 全部未变（不符则返回 `409` `github_preview_unavailable`；若 `prefer` 打开在 `lookupFresh` 或清理遗留旧凭据句柄的 `noteCredentialRotationAndRefresh` 阶段自行观测到跨副本凭据轮换，则仅刷新自身票据到新轮换 epoch，同时拦截其他在途轮换前票据），`preview-checks` 在返回 `200` 前同样核验 `isRotationEpochUnchanged(ticket)`，而已确认的 `SCOPE_CHANGED` / `PROOF_INVALIDATED` 失败处理器仅检查 `isRotationEpochUnchanged(ticket)`，确保无关同级子目录的 `workspaceEpoch` 递增绝不会抑制另一仓库转 `PRIVATE` 时的撤销。

## 5. CI 不缓存、授权与撤销规则

CI 明细绝不进入摘要缓存：

- `preview-checks`（`detail == true`）绝不查找、读取或写入 `SummaryEntry`。它总是通过 `executor.preview(..., handle.scope(), ...)` 和 `previewChecks` Worker 操作执行一次新的远端观测（`ManagedGitHubPrPreview.java:94`–`104`）。
- `SummaryEntry.rows` 只保存原摘要的 `ci`：`{state: "unconfirmed"}` 或摘要自证的 `{state: "confirmed", value: "none"}`（`managed-workspace-github-preview.ts:206`–`209` 证明零检查，Java 白名单 `ManagedGitHubPrPreview.java:156`–`157`）。即使某个标签页已为某行显式加载 `passing`、`pending` 或 `failing`，后续缓存命中也返回该行原摘要 `ci`（除零检查外实际即 `unconfirmed`）——绝不返回 `previewChecks` 结果。连来自 `previewChecks` 的 `none` 也不回写：零检查观测之后提交推送或重跑可能立刻产生新检查。
- 同一提交上的 CI 会随时间变化：PoC 证实同一未变 `headSha` 上两次显式检查可分别返回 `passing` 然后 `failing`（计入 `2` 次检查），而重新打开的摘要行仍为 `unconfirmed`。因此只有实时 `previewChecks` 调用（基于全量有序上下文条目走 Core 的 [aggregateChecks()](../../packages/core/src/utils/github-prs.ts)，`managed-workspace-github-preview.ts:343`–`365`）确立 CI 真值，且绝不持久化到摘要缓存。
- `checks()` 校验（`ManagedGitHubPrPreview.java:197`–`220`）与 Worker 检查（`managed-workspace-github-preview.ts:244`–`365`）在语义上保持逐字节等价：句柄身份与 `scope` 相等（`206`）、正数 `remaining`（`209`）、同响应 `PUBLIC` 加 `repositoryId`、`repositoryName`、`number`、`headSha` 相等（`209`–`212`，Worker `309`–`316`）、带 `totalCount` 一致、直方图一致和上下文 ID 唯一的完整分页、`confirmed` `ci` 限 `none`、`passing`、`pending`、`failing`（`213`–`214`）。只有 `kind: "previewUnavailable"` 且 `reason: "incomplete"`（`210`–`213`）允许显式逐行重试。不批量加载、不因悬停触发、不因滚动触发、不轮询、不自动重试。

准入条件与凭据边界：

| 维度        | 允许进入 2D 缓存                                                                                                                                                                                                                | 排除——仅实时路径或既有报错，绝不缓存                                                                                                |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| 存储 / 模式 | Managed `LOCAL`（`WorkspaceFileStore.java:375`），含 `--managed-only`；工作区 reader `readScope(..., true)`                                                                                                                     | `CHANNEL`、`LOCAL_GH`、`SSH_LOCAL`、缺少已验证默认目录的仅会话推断分组、已知远端 Personal Worker 执行的工作区                       |
| 主机        | 仅 `github.com`（Java `host: "github.com"` 见 `WorkspaceFileStore.java:392`，Worker `--hostname github.com` 见 `managed-workspace-github-preview.ts:271`）                                                                      | GitHub Enterprise 或任何非 `github.com` 主机、有歧义的远端                                                                          |
| 凭据        | 来自 `credentials.workspaceToken(tenant, workspace)` 的版本化 `WORKSPACE` 凭据，`credential.generation()` 非 null 非空白且有不可复用代次保证                                                                                    | `NONE` 凭据（保留既有缺凭据错误，绝不缓存）、缺失/空白 `generation()`、Channel 选定或本机 `gh` 登录回退凭据                         |
| 仓库证明    | 与 `pullRequests` 同一 GraphQL 响应中的 `visibility == "PUBLIC"` 和非空 `repositoryId`（`ManagedGitHubPrPreview.java:138`–`141`）、规范 `repositoryName`、精确 PR `url` 前缀（`160`–`162`）、已验证 64 位十六进制 `gitIdentity` | 私有或 internal 可见性、未验证/拼接的元数据、`repositoryId` 或 `repositoryName` 不匹配、缺失/非法 `gitIdentity`、GraphQL 错误或丢行 |
| 查询        | 固定 `state: "open"`、`limit: 30`、无 author/search/cursor、协议 `1`                                                                                                                                                            | 任何非默认筛选、搜索、作者、排序、状态或分页请求（被 2A 校验以 `400` 拒绝，或从不路由到预览）                                       |

- 令牌隐私：令牌字符串只存在于冷实时调用路径（`ManagedGitHubPrPreview.java:104` 的 `credentials.workspaceToken(...)` 回调，在 `WorkspaceFileStore.java:392` 注入 Worker `auth`，在 `397` 经 `credential.equals(credentials.get())` 比对——相等比较不在缓存中留存令牌副本）。绝不记录句柄、令牌、原始 Worker 输出、PR 标题或查询文本；`PreviewResult.toString` 已脱敏（`WorkspaceGitHubExecutor.java:15`）。所有预览端点保持 `Cache-Control: no-store`（`ManagedGitHubPrController.java:50`）。
- 请求与授权失败绝不回退缓存：畸形请求在查缓存前抛 `400` `invalid_request`；`requireReadableWorkspace` 拒绝或 `readScope` 拒绝抛出原授权错误，并撤销句柄及匹配的 2D 缓存条目。

多标签页语义：

- `clientId` 不是标签页唯一身份：同一工作区的多个标签页共享 `clientId`（`Owner.client`，见 `ManagedGitHubPrPreview.java:25`），且 `Owner` 包含 `client`（`26`、`72`）。句柄隔离依赖不可猜测的服务端 UUID `previewId`、精确 `owner` 相等（含 `client`、`tenant`、`actor`、`workspaceId`、`cwdRelative`）、`number`/`headSha` 绑定（`80`–`82`），并以每次 HTTP 调用上的工作区 reader 授权兜底（`ManagedGitHubPrController.java:54`）。
- 多个标签页可在同一 `SummaryKey` 和代次内读取同一不可变 `SummaryEntry.rows`，但每次打开创建自己的 `Handle` 并独立执行交付前后本地复验。标签页 A 关闭弹窗、遇到 `busy` 失败或视图到期，绝不删除标签页 B 的不同句柄或缓存条目；标签页 A 显式手动 `"refresh"` 只在拿到新校验的 `PUBLIC` 结果时更新共享摘要条目，除非 scope、凭据、`repositoryId` 或可见性确实改变，否则不撤销标签页 B 既有的合法句柄。

撤销触发与传播：

- 扩展后的 `revoke(tenant, actor, workspace)` 必须在今日 `handles`/`pending` 清理（`ManagedGitHubPrPreview.java:49`–`56`）之外，清除匹配的 2D `SummaryEntry` 条目和待完成填充票据，并递增 scope 桶 `epoch`。除既有控制器拒绝分支（`ManagedGitHubPrController.java:55`–`57`）外，2D 还在以下钩子调用它：
  - 经 `credentialGeneration`/`WorkspaceToken` 不匹配或凭据存储变更通知发现的凭据轮换、替换、清除重建或账号切换。
  - 工作区代次变化（`revision`）、存储类型变为非 `LOCAL`、挂载/根目录/规范目录变化、`gitIdentity`（远端）变化或能力/Worker 丢失（`available()` 为 false）。
  - 在 `preview`、`previewChecks` 或关联失效信号上观测到任何 `visibility != "PUBLIC"`、`repositoryId` 不匹配、`repositoryName` 不匹配或已证实权限丢失：清除匹配缓存条目、递增 `epoch`、撤销匹配句柄并拒绝在途跟随者/候选。已被显式作废的键绝不在走向报错途中提供陈旧缓存。
- 内部类型化失败分类与撤销范围：`ManagedGitHubPrPreview` 对 `ManagedAgentException`（含 `WorkspaceGitHubExecutor.PreviewScopeChangedException`，在真实 Worker 返回 `previewScopeChanged` 时保留 `verified.scope()` 与 `remoteProofRejected`）与 `RuntimeBrokerException` 统一做内部（不上线）失败分类，同时保持外部 HTTP `409` `github_preview_unavailable` 不变且绝不解析本地化文案。终态工作区权限/可用性错误码（`workspace_not_found`、`workspace_forbidden`、`workspace_files_unsupported`、`workspace_files_disabled`、`workspace_unavailable`——含 `WorkspaceGitHubPreviewSupport` 将 `store.readScope` 栅栏/缺失存储映射为 `workspace_unavailable`、`runtime_node_forbidden`、`workspace_shared_directory`、`actor_scope_mismatch`）归为按 actor 隔离的 `WORKSPACE_DENIED`（清空该 actor 的全部匹配句柄、在途票据与缓存条目）。已确认的 `SCOPE_CHANGED`（`workspace_file_scope_changed`）、`PROOF_INVALIDATED`（非 `PUBLIC` 可见性或 `repositoryId`/`repositoryName` 不匹配，在 `checks()` 中先于句柄/过期拒绝进行判定），以及 `cache.put` 或旧版实时读取（`evictConflictingOlderEntries`，即便 `handles` 已达 `128` 上限时仍先执行淘汰）中的 `identityChanged`，跨不同 actor 仅比对 actor 无关字段（`credentialGeneration`、`gitIdentity`、`repositoryId`、`repositoryName`，忽略跨 actor 的 `Scope.revision()` 差异），在 `(tenant, workspaceId)` 内跨**全部 actor** 撤销匹配条目与句柄——`PROOF_INVALIDATED` 对匹配 `repositoryId` 无条件清除（并对 `< effectiveGeneration` 按 `sameCwd || sameRepoName` 兜底），而 `SCOPE_CHANGED` 对 `< effectiveGeneration` 宽泛清除（`sameRepoId || sameCwd || sameRepoName`，以及 `remoteProofRejected && observedRepoId == null` 时工作区级同 `credentialGeneration` 保守清除），对 `>= effectiveGeneration` 在 `sameCwd` 时要求满足 `matchesObservedScope`（基于保留的 `scopeActor` 保护更新的 `cred-2`、`G2`、同 actor `rev-2` 与替换后的 `repo-2`），跨 `!sameCwd` 单仓子目录（具有各自不同的 `gitIdentity` 与 `revision`）则按 `sameCredGen && (sameRepoId || (remoteProofRejected && observedRepoId == null))` 匹配——并递增 `workspaceEpoch`（仅在被显式轮换/actor epoch 拦截时跳过，绝不被无关同级子仓库的 `workspaceEpoch` 递增或先前句柄移除抑制）。仓库/scope 替换时同样会淘汰跨标签页/跨 actor 的冲突旧句柄（凭据轮换或仓库 ID 替换时跨全部 `cwd` 丢弃更早的 `pending`，且即便缓存为空也经 `noteWorkspaceScopeChange` 递增 `workspaceEpoch`）。纯瞬时错误（`workspace_files_busy`、超时、`incomplete`）保留同级句柄与缓存。epoch 桶仅在存在活跃票据时写入，活跃计数归 `0` 时立即删除。
- 与 2C 的运行时解耦：v1 **不**接入 2C↔2D 运行时跨组件失效回调；两套缓存零共享状态、行、键、`Flight` 任务或 `entryId`，各自独立响应工作区凭据变更（`ManagedGitHubPrController.setCredential` 对 2D 调用 `preview.revoke(tenant, null, workspaceId)`，`ManagedGitHubPrService.setWorkspaceCredential` 独立撤销 2C）。无论 2C 开启、关闭或不存在，2D 行为均完全一致。

设计权衡与边界说明：

- **为何采用细粒度匹配 + epoch 票据而非粗暴整桶清空**：若每次观测到任意 scope/可见性变化就整体清空 `(tenant, workspaceId)` 的全部条目，常规操作（打开同级子目录、修改工作区元数据导致 `revision` 变化、切换 `cwd`）都会误删无关兄弟标签页与 monorepo 子目录的有效缓存并触发无谓 409；反之，若去掉 epoch 票据、只按完整作用域做键而不围栏在途票据，则无法阻止轮换前或转私前的慢远程读在最新状态已被证实后依然写入。每次请求的 `EpochTicket` 在 I/O 均在锁外执行的前提下围栏并发在途请求；跨 actor 的 `repositoryId` 匹配只清除真正变化的部分（`WorkspaceToken` 是工作区级的，故确认凭据轮换与非公开证明跨 actor、跨子目录吊销，而未受影响的同级目录与兄弟标签页保留其合法句柄）。
- **为何 `PreviewScopeChangedException` 放在 `contracts` 模块**：Worker 边界接口 `WorkspaceGitHubExecutor` 与 `ManagedAgentException` 都位于 `contracts`，且 `persistence`（`WorkspaceGitHubPreviewSupport`）和 `control-plane`（`ManagedGitHubPrPreview`）都只依赖 `contracts` 而不互相依赖。继承 `ManagedAgentException` 并保持完全相同的 `(409, "workspace_file_scope_changed")` 错误码，使其与既有 `SCOPE_CHANGED` 处理完全线级兼容；同时把 `scope()` 和 `remoteProofRejected()` 挂在异常上可在服务端内部传递已验证作用域，且在离开服务端前被转换为通用的 `409 github_preview_unavailable`，绝不泄露到 HTTP 线上。
- **`store.readScope` 产生 `workspace_file_unavailable` 的具体来源**：预览的作用域读取传入的是工作区级定位器（`sessionId == null`），因此在这条路径上 `resolveScope` 在 `ma_storage` 行缺失或被栅栏锁定（`rows.size() != 1 || fence_operation_id != null`，即存储被删除或正处于迁移/恢复栅栏期）时抛出 `workspace_file_unavailable`（`WorkspaceFileStore.unavailable()`）。（`resolveScope` 内部处理会话 worktree 定位器的分支对预览的工作区级定位器不可达；会话 worktree 未就绪抛出的也是 `worktree_*` 状态码，另行分类。）这些都是本地存储绑定/栅栏变化而非 GitHub 网络抖动；仅把 `store.readScope` 抛出的这一错误映射为 `workspace_unavailable` 会吊销该 actor 的预览句柄与缓存（fail-closed：代价只是一次重新拉取，绝不提供作用域不符的数据），而在 `readScope` 之外由 Worker 传输失败或线程中断产生的 `workspace_file_unavailable` 仍为 `TRANSIENT`，保留同级状态不变。PR 2C 的 `list()`（`requireListScope`）保持原有错误码不变。
- **严格键集合相等与唯一消费方确认**：`workspaces/github/prs/preview` 是内部 `WEB_SHELL_BASE` 端点；全仓搜索确认其唯一生产调用方是 Web Shell 的 Java 客户端（`java-managed-agent-client.ts` 的 `previewPrs`），发送严格符合文档声明的键集合（legacy 4 个摘要键、协商时可选 `summaryCacheMode`、以及 7 个明细键）。要求精确键集合相等（而非仅比较 `request.size()`）能拒绝夹带多余字段（`400 invalid_request`），即使调用方试图将某个合法字段替换为未知字段；发送未知键的外部或非 Web Shell 手工调用一律 fail-closed 拒绝且绝不进入缓存查找。
- **空 token 拒绝与刻意保留的能力增益非对称性**：`verifyLocal` 除了检查 `credential.generation()` 非空外，还拒绝 `credential.token()` 为 null/空白（映射为 `409 workspace_file_scope_changed`，在摘要读取中对外为 `409 github_preview_unavailable`），因为空 token 本就不可能产生经过认证的 GitHub 摘要。客户端在发起请求时（打开 / 手动 Refresh）从 `cacheModeRef` 读取 `summaryCacheMode`，而不把它加入请求副作用的依赖数组，因此弹窗内发生能力变化不会静默重放请求：能力**丢失**（`true -> false`）按 fail-closed 规则立即清空预览，而挂载后能力**增益**（`false -> true`）在下一次手动 Refresh 或重新打开弹窗时生效。生产中这一非对称在弹窗存活期内不可达，因为能力在弹窗打开前的 workspace discovery 阶段就已确定。

## 6. 未观测转私/撤权盲区与产品决策

本地复验能证明什么、不能证明什么：

- 热路径本地探测只能证明本地事实：`readScope(..., true)` 注册/挂载/根目录/revision、`LOCAL` 存储类型、离线 `listIdentity` 的 `gitIdentity`（本地锚点与配置的 GitHub 远端）、本地 `WorkspaceGitHubCredentialStore` 令牌相等与 `generation`，以及没有本地撤销 epoch 递增。
- 它们不联系 GitHub。因此在原始读取后 `< 60` s 内，缓存命中无法发现保持本地 Git 和本地凭据记录不变的纯远端事件：
  - GitHub 仓库可见性被静默从公开改为私有或 internal。
  - 令牌对仓库的权限或安装授权在 GitHub 侧被静默撤销，而本地存储的令牌及其 `generation` 不变。
  - GitHub 仓库被删除并以同一 `owner/name` 和 URL 重建、获得新的不可变 `repositoryId`，以致 `gitIdentity`（源自本地锚点与远端 URL/身份）不变，`LocalScopeKey` 本地查找仍指向旧 `repositoryId` 条目。
- 盲区严格受原始单调 `expires = start + 60` s 约束。重开绝不把它延长超过 `60` s，也绝不变成 `600` s 窗口。到原始 `start` 起 `t = 60` s 时，该窗口所有缓存远端字段消失，该窗口所有句柄也已过期。
- PoC 负例复现了这一精确边界：虚拟 `t = 20` s 远端静默转为非公开而本地探测状态不变；重开仍命中缓存摘要，`remainingMs` 为 `40000`（剩 `40` 秒），远端摘要计数未增。一旦后续显式 `checks` 观测撞到可见性变化（PoC 中 `proof` 失败），它撤销了该盲句柄和在途 pending 打开；随后重开冷读证明失败，且 `cache.size + handles.size == 0`（私有数据无法播种缓存）。对静默令牌撤销和同 URL 仓库重建在概念上也同样成立，直到远端观测在证明或身份检查上失败。一旦任何远端观测发现非公开或 `repositoryId` 不匹配，`checks()` 即拒绝（`ManagedGitHubPrPreview.java:209`–`214`，Worker `309`–`312`），第 5 节撤销规则立即清除缓存和句柄——检出之后不再继续盲供。

产品建议（启用前的硬门禁）：

- 默认关闭、双键选择加入：`QWEN_MANAGED_GITHUB_PR_PREVIEW_CACHE` 和 `QWEN_MANAGED_GITHUB_PR_PREVIEW_CACHE_APPROVED` 都默认 `false`。建议默认永久保持 2D 关闭，除非维护者/安全评审者显式批准这一产品策略：先前已验证公开的 PR 摘要标题/元数据，可在原始读取开始后最多 `60` s 内从进程内存随重开再次交付，包括用户关闭弹窗后再次打开。
- 该批准开关是这一显式产品决策的编码表达，不是随手拨动的调优参数。若某部署要求在每次重开的当下确切知道 GitHub 可见性与授权，就把两个开关都保持 `false`：纯 PR 2A 实时预览和手动 `"refresh"`（`summaryCacheMode: "refresh"`）已能获取新摘要，且在单次在途观测之外保持零盲窗。即便 `"refresh"` 也只观测抓取时刻；它是用户触发的实时读取，不是持续的远端监控。
- 与 `60` s 无关地，缓存摘要数据绝不能用于宣称可合并、触发 Watch/Event Inbox/自动化决策或绕过完整列表检查。盲窗批准仅适用于在预览面板中展示公开摘要元数据。

为什么 PR 2D 能预热而 PR 2C 不能（证据与局限）：

- PR 2C 冷填充失败证据（本机到 `github.com` 慢速代理链路上对公开仓库 `QwenLM/qwen-code` 的真实测量，记录在 2A/2C 设计中）：
  - 带仓库证明和完整 CI 明细的完整 30 行开放 PR 查询在 `10` 秒内完成 `0/2`（`2` 次尝试 `0` 成功，均超时）；限制 `10`、`30`、`50`、`100` 条的全字段 CLI 查询在 `16` 秒内完成 `0/8`。
  - 把摘要加检查原型预算放宽到 `45` s 仍未取得完整明细分页首页。在 `3` 轮摘要加计数补齐运行中（更早两轮纯摘要为 `5.262` s 和 `7.558` s；三轮后续摘要为 `6.311` s、`4.466` s、`4.134` s），仅靠计数每轮只能直判 `17/30` 行，其余行需读取 `989` 个检查上下文；共用 `10` 秒预算下整表完成 `0/3`（截止时分别判定 `17`、`17`、`29` 行）。摘要 `totalCount` 不能替代 `aggregateChecks()`。
  - 因此，以完整 `kind: ok` 明细列表为缓存对象的完整列表缓存在最需要缓存的慢速链路上无法可靠预热；它的命中和 SWR 路径没有合法数据可供。
- PR 2A 纯摘要冷读证据：
  - 纯摘要冷读（同一 GraphQL 仓库证明加 30 条开放 PR 摘要字段及零检查/计数摘要，不做逐行检查上下文分页）在真实冷读中有过 `1.8`–`4.1` s 区间（2D 预设计测量所引用的区间），另在已记录的实时摘要运行中上述实测为 `4.134`–`7.558` s（`4.134`、`4.466`、`5.262`、`6.311`、`7.558` s）。两个区间都远在 Worker 的 `10` s 摘要期限（`managed-workspace-github-preview.ts:246`）与 PR 2A 的 `30` s 总操作期限（`ManagedGitHubPrPreview.java:93`）之内。
  - `1.8`–`4.1` s 数字的条件与局限：它来自本机经慢速国际代理链路访问 GitHub 上大型公开仓库（`QwenLM/qwen-code`）时真实（非模拟）的纯摘要冷读点观测，使用不带检查明细补齐的纯摘要选择集。它是经验性的点观测区间而非受控基准：样本量小且未分层，逐样本原始 trace 不属于本文内容，代理拥塞、GitHub 负载与 GitHub 侧缓存状态都可能改变延迟。绝不能把它引用为 p50 或 p95。同样，`4.134`–`7.558` s 数字来自少数几次独立 CLI 观测，不是 HTTP/界面延迟分布。
  - 有效结论与无效推论：纯摘要冷读在慢速链路上有足够成功率，因此摘要缓存确实能被真实打开预热（与 2C 不同）。这并不证明热命中延迟、用户重开频率或端到端提速，也绝不会让首次冷打开变快。得出性能结论前必须完成第 8 节的真实隔离 A/B 测量。

## 7. 离线 PoC 证据及其局限

出处：`/root/git/qwen-code/.qwen/worktrees/calm-pine-1741e4/.qwen/worktrees/pr2c/.qwen/e2e-tests/preview-cache-poc/report.md` 与同目录 `run.mjs`，在 `pr2c` worktree HEAD `953ed48016`（树内含未提交 2C 改动）上用 Node `v22.22.2` 以 `node .qwen/e2e-tests/preview-cache-poc/run.mjs` 运行，退出码 `0`。只用 Node 内置模块（`node:assert/strict`、`node:crypto`）、合成数据、虚拟单调毫秒和 `Promise` 交错——没有 Spring 服务、没有网络、没有 GitHub 调用、没有真实文件系统权限检查、没有 JVM，也没有持久化状态。上述 `pr2c` 路径是对本地临时 worktree 的绝对路径引用，刻意不用相对链接。

100 次重开模型（虚拟秒 `t = 0` 到 `t = 99`，同一 scope 每虚拟秒打开一次，另每 `10` 次打开显式检查一次 CI，即索引 `0, 10, …, 90` 共 `10` 次检查；每个远端操作按一次逻辑请求计数，不是分页 HTTP 次数）：

| 模式                                | 打开  | 本地探测 | 远端摘要 | 按需检查（`checks`） |
| ----------------------------------- | ----- | -------- | -------- | -------------------- |
| 不复用（`reuse = false`，每次实时） | `100` | `220`    | `100`    | `10`                 |
| 原窗口内复用（`reuse = true`）      | `100` | `220`    | `2`      | `10`                 |

- 计数为何如此：每次 `open()` 调用 `probe(c)` 两次（查找前与交付前），产生 `100 * 2 = 200` 次探测，每次 `check()` 也调用 `probe(c)` 两次，再加 `10 * 2 = 20` 次——两种模式均为 `220` 次本地探测。复用减少的是 `98` 次远端摘要读取（`t = 0` s 冷未命中，条目在 `t = 60` s 被清理，`t = 60` s 冷未命中，其余 `98` 次打开命中），而不是本地探测或 CI 检查。所有计数都是模型逻辑计数：不能换算成 HTTP 延迟、UI 延迟、真实命中率、吞吐或 JVM 堆占用。还要注意模型里 `Simulation.open()` 瞬时完成（`pause` 未定义时 `open` 内 `s.now` 不变），而真实冷摘要耗时数秒——所以真实冷读后的 `remainingMs` 已被抓取耗时扣减。

PoC 以断言复现的行为（及与 2D 设计的精确对应）：

- 句柄与窗口规则：每次打开签发不同的随机 UUID `previewId`；`t = 59` s 重开保留原 `observedAt` 且 `remainingMs` 为 `1000`；在 `t = 60` s 前启动、到 `t = 60` s 才完成的打开以 `expired` 拒绝且两个旧句柄后续检查均失败；新的 `Simulation`（重启隔离）拒绝旧 `previewId` 并在重开时冷读；`checks` 上错误的 `number` 或错误的 `headSha` 以 `binding` 拒绝。
- CI 隔离与同提交重跑事实：通过显式检查确认 `passing` 后，重开仍返回 `ci.state` `unconfirmed`；同一未变 `headSha` 上两次检查分别返回 `passing` 然后 `failing`，并把 `checks` 计到 `2`。
- Scope 隔离与作废：分别改变 `tenant`、`actor`、`client`、`tab`、`workspace`、`cwd`、凭据 `generation`、`revision` 或 `git` 中任意一个都触发冷读（`summaries` 递增）。清空 `allowed`、`enabled`、`local`、`generation` 或 `git` 以 `denied` 拒绝并清空缓存和句柄。在冷打开暂停于交付途中时改变凭据 `generation`，该打开以 `changed` 被拒并清空状态。强制 `refresh: true` 发现 `repositoryId` 变化时以 `replaced` 拒绝并撤销先前句柄与缓存条目。
- 淘汰与字节预算：`maxEntries = 2` 配三个不同键时，LRU 淘汰最久未用条目并迫使重新拉取远端摘要（`summaries` 先到 `3` 再到 `4`）。`maxBytes = 1` 字节时，已校验实时打开仍返回给调用方，而 `cache.size` 保持 `0`（`summaries` 为 `2`）。默认值 `128` 条和 `16 * 1024 ** 2` 字节是借自 2C 设计的候选上限，不是实测堆占用，也不是与 2C 共享的配额。
- 句柄与远端名额争用：已有 `127` 个活句柄时，两个不同标签页的并发打开竞争后只有 `1` 个成功、`handles.size` 达 `128`，后续打开以 `busy` 被拒；虚拟时钟推进到 `t = 60000` ms 后，过期清理放行新打开（`handles.size` 回到 `1`）。当 `2` 个远端名额被两个不同 owner 的暂停冷读占住时，第三个 owner 的打开以 `busy` 被拒（`remote >= 2`），同 owner 重复打开也以 `busy` 被拒（模型中的 `pending.has(who)`）。在两个冷读暂停时调用 `revoke()`，两个迟到完成均以 `revoked` 被拒，`remote`、`cache`、`handles` 和 `pending` 全部回到 `0`。在 `now = start + 30000` 仍挂起的冷读在 `30` s 期限处被拒。
- 非生产事实的模型简化：PoC 键含 `client`/`tab`（`probe` 键内的 `owner(c)`），而生产 2D 键不含它们（第 3 节）；PoC 用 `pending.has(who)` 拒绝同 owner 并发打开，而生产 2D 保留 2A 按 `generation` 的 `pending`（第 4 节）；PoC 用单个全局 `revoke()`/`invalidate()` 辅助函数而非细粒度按 key/按凭据撤销 map，并用字符串模拟 `scope`/`credential` 检查而非真实 `WorkspaceFileStore.readScope` 和 SQL 支持的令牌存储。生产 2D 必须实现细粒度撤销，不对单行证明失败照搬模型的全局清空捷径，并直接验证 JVM 并发行为。

PoC 暴露的生产缺口与 PR 2D 的收口实现：

1. `WorkspaceFileStore.preview()` 此前没有纯本地复验入口（尽管已合入的 #22717 已将 `githubReads` 收窄到仅包裹远端调用）。PR 2D 新增 `WorkspaceGitHubExecutor.verifyPreviewScope(...)`，由 `WorkspaceGitHubPreviewSupport` 实现（将 `WorkspaceFileStore.java` 降至 `795` 行、低于 `ClassSizeRatchetTest` 的 `800` 行阈值，并从 `class-size-ratchet.properties` 移除陈旧的 `WorkspaceFileStore=870` 钉住项），在工作区 reader 语义下复用 `readScope(..., true)`、`guard.fileRoot`、`previewIdentity`（`previewProbes`）、`requirePreviewScope` 和 `credentials.get`，且不获取 `githubReads`、不调用远端 `preview`。
2. `ManagedGitHubPrPreview.validateSummary(...)` 将纯摘要校验（行/证明/`ci` 白名单与 URL 检查）从句柄准入中抽出，使 2D 缓存填充绝不存未校验负载，且未协商 2A 行为逐字节不变。
3. 精确允许键集合校验（`LEGACY_SUMMARY_KEYS`、`NEGOTIATED_SUMMARY_KEYS`、`DETAIL_KEYS`）、内部非线上的 `FailureKind` / `ProofInvalidatedException` 分类（覆盖 `ManagedAgentException` 与 `RuntimeBrokerException`）、`ManagedGitHubPrPreviewCache` 仅限活跃在途票据的工作区/操作者双层单调撤销 epoch、命中句柄 `sequence = entry.generation()`、工作区级转私/替换撤销，以及 `ManagedGitHubPrController.setCredential` 撤销，覆盖了句柄已淘汰条目、在途票据与乱序完成，绝不复活已撤销条目。
4. 句柄一直累积到 `60` s 过期，因为 2A 和 2D 都没有关闭句柄端点。每次重开新 `previewId` 意味着 `60` s 内极高频重开突发可耗尽 `128` 个句柄（第 `128` 个准入、第 `129` 个拒绝）——PoC 与 `ManagedGitHubPrPreviewCacheTest` 均验证了满额拒绝与过期清理后恢复。2D 接受这一既有 2A 上限，而不去淘汰其他标签页的合法活句柄。

## 8. 分阶段交付与验收标准

分阶段交付（所有阶段默认关闭）：

1. 第 1 阶段——后端摘要缓存与新 `previewId` 签发（已在 `feat/managed-pr-preview-cache-2d` 实现，默认关闭）：
   - 已对齐到已合入 `main`（`232b2ece4690`，含 `#22516`、`#22681`、`#22744`、`#22717` 与 `#22684`），并在 `JdbcWorkspaceGitHubCredentialStore.java` 中确认 `WorkspaceToken.generation()` 为 `row.revision() + ":" + DigestUtils.sha256Hex(row.secret().getCiphertext())`。
   - 新增 `ManagedGitHubPrPreviewCache`（`com.alibaba.qwen.code.managedagent.github` 中的独立包私有类），在 `ManagedGitHubPrConfiguration.java` 接入 `QWEN_MANAGED_GITHUB_PR_PREVIEW_CACHE:false` 和 `QWEN_MANAGED_GITHUB_PR_PREVIEW_CACHE_APPROVED:false`，仅在全部门禁满足时在 `WorkspaceDiscoveryController.java` 暴露 `capabilities.githubPrPreviewCache: 1`。
   - 新增 `WorkspaceGitHubExecutor.verifyPreviewScope` 与 `WorkspaceGitHubPreviewSupport`（不占用 `githubReads`，`WorkspaceFileStore.java` 降至 `795` 行并移除陈旧的 `WorkspaceFileStore=870` 棘轮钉住项）；在 `ManagedGitHubPrPreview` 抽出纯 `validateSummary` 校验；接入 `summaryCacheMode`、`fromCache`、`cachedAt` 与原始 `observedAt`；扩展 `revoke`（含 `setCredential` 工作区级撤销）与内部类型化失败处理；保持 `preview-checks` 语义不变。
   - 更新私有 OpenAPI（`1.179.0`，包含 `WebShellPrPreviewRequest`/`WebShellPrPreviewChecksRequest` 的字段长度边界，并将 `WebShellPrPreviewRow.ci` 收窄为 `{state: unconfirmed} | {state: confirmed, value: none}`）、重新生成 `managed-agent-api.ts`、增加手写客户端与提供方严格校验（`java-managed-agent-client.ts`、`java-managed-agent-provider.ts`），并新增 `ManagedGitHubPrPreviewCacheTest.java`、`ManagedGitHubPrPreviewCacheConcurrencyTest.java` 与 `ManagedGitHubPrPreviewCacheEdgeCasesTest.java`（含可控 `LongSupplier` 时钟、虚拟线程闩锁并发及真实 H2 `WorkspaceFileStore` 占满 `githubReads` 证明）。
2. 第 2 阶段——Web Shell 观察时间与手动刷新提示（已在 `feat/managed-pr-preview-cache-2d` 实现，默认关闭）：
   - 保留 PR 2A 只挂载一个面板的规则：`ManagedGitHubPrsDialogs.tsx` 只渲染 `ManagedPrPreview` 或 `ManagedGitHubPrsDialog` 其一，绝不在预览中挂载 `GitHubPrsContent`。
   - `ManagedWorkspaceNavigation.tsx` 与 `use-managed-github-prs.ts` 仅在 `githubPrCiPreview === 1` 且 `githubPrPreviewCache === 1` 时传递 `githubPrPreviewCache`（排除 Personal Worker 远端工作区），并在能力丢失时吊销预览。`ManagedPrPreview.tsx` 普通打开发送 `summaryCacheMode: "prefer"`、显式点击刷新发送 `"refresh"`（加载期间清空旧行，绝不自动重试，绝不在 `preview-checks` 附带 `summaryCacheMode`），切换工作区时重置手动刷新状态，且能力中途丢失时清空状态而不静默重放请求。
   - 当 `fromCache` 为 `true` 时，`ManagedPrPreview.tsx` 渲染本地化缓存摘要徽标（`managed.prPreviewCachedBadge`）并通过 `title` 与 `aria-label` 同时暴露 `cachedAt`（`managed.prPreviewCachedAt`），旁附由 `observedAt` 推导的观察时间文案（`managed.prPreviewCachedObserved`，年龄下限截断为 `0` 并附格式化 `observedAt` 时间；`observedAt` 与 `cachedAt` 均限制在合法 ECMAScript `Date` 范围 `<= 8_640_000_000_000_000` 内），在 `managed-local-ops-messages.ts` 中覆盖全部 6 种语言并由 `ManagedPrPreview.cache.test.tsx` 与 `managed-local-ops-messages.test.ts` 验证。
   - 保持 `previewChecks` 更新严格限定于单元格且使用各自 `observedAt`；绝不把预览数据传给 [github-prs-filter-model.ts](../../packages/web-shell/client/components/dialogs/github-prs-filter-model.ts)，绝不计算 `attention`/`ready_to_merge` 计数，也绝不触发批量 CI 加载。
   - 保留保守 RTT 扣减、一次性过期定时器、`visibilitychange`/聚焦复验、过期或能力/上下文丢失清理，以及手动刷新不复用过期 `previewId` 规则。
3. 第 3 阶段——故障注入验证与隔离真实 A/B（打开任一默认关闭开关前的必要门禁）：
   - 单元级虚拟线程闩锁故障注入（`ManagedGitHubPrPreviewCacheTest`、`ManagedGitHubPrPreviewCacheConcurrencyTest` 与 `ManagedGitHubPrPreviewCacheEdgeCasesTest`）已落地；在决定启用任一开关之前，仍须在慢速链路上针对 `QwenLM/qwen-code` 完成隔离 `--managed-only` 真实环境 100 次打开 A/B 对照与 Web Shell 实机界面采集。本 PR 不包含任何默认开启改动。

验收标准（在认为 2D 可进入评审前全部满足；策略启用仍单独设门禁）：

- 默认关闭与独立性矩阵：
  - 测遍 `QWEN_MANAGED_GITHUB_PR_PREVIEW_CACHE` 开/关与 `QWEN_MANAGED_GITHUB_PR_LIST_CACHE` 开/关的全部四种组合，并单独测 `QWEN_MANAGED_GITHUB_PR_PREVIEW_CACHE_APPROVED` 关闭。只要任一 2D 开关为 false，`capabilities.githubPrPreviewCache` 即缺失，2D map 大小保持 `0`，2A 预览请求/响应与 PR 2A 逐字节一致（`4` 个请求字段，无 `fromCache`/`cachedAt`）。只开 PR 2C 绝不填充 2D，2D 写入 `0` 条 `kind: ok`/`entryId` 记录。
  - Worker `workspaceGitHubCiPreview` 与 `workspaceGitHubListCache` 相互独立：2D 仅凭 `workspaceGitHubCiPreview: 1` 即可工作，绝不调用 `listVerified` 或以非默认筛选调用 `preview`。
- 可控单调时钟下的窗口、`observedAt` 与句柄签发：
  - `start = 0` ns 开始、`t = 5` s 墙钟/单调时钟完成的冷打开返回 `fromCache: false`、`remainingMs` `55000`、`observedAt` 等于完成时 Unix 毫秒；`t = 59` s 的 fresh 命中返回 `fromCache: true`、不同的 `previewId`、不同的 `Handle` 实例、与原值相同的 `observedAt` 和 `cachedAt`，以及 `remainingMs` `1000`（在受控时钟下无单调漂移）。
  - 在精确 `now == expires`（`start` 后 `60` s，含精确纳秒边界）时，查找未命中/清理且不从缓存返回 `rows`；若命中在第 4 步最终校验跨过 `now >= expires`，请求以 `409` `github_preview_unavailable` 失败，刚插入的句柄被移除（`handles` 大小回到请求前），且该失败请求内远端 `preview` 重试为 `0` 次。过期条目在存储中不留 `rows`/`hasMore` 字段。
  - 总单调经过时间超过 `30` s（`start + 30` s 期限）总是失败，即便窗口 `expires` 更晚也不允许。
- 每次命中的本地复验：
  - 桩/本地探测计数器证明命中上远端 `preview` 调用为 `0` 次、每次命中 `2` 次本地身份检查（查找前与交付前）、授权检查不变（每次请求都有 `requireReadableWorkspace` 和 `readScope(..., true)`）。在本地复验本应拒绝的配对场景中，命中上的权限检查次数绝不少于未命中。
  - 在查找前与最终检查之间篡改 `revision`、`credentialGeneration`、`gitIdentity`、规范 `cwdRelative`、存储类型（非 `LOCAL`）、挂载/根身份或凭据值，使命中按规则安全失败为 `409`（或拒绝时的原授权错误）且绝不返回缓存行；匹配已变化 scope 的句柄与条目按规定撤销。
- CI 绝不缓存与 `checks` 不变量：
  - 通过 `preview-checks` 为某行加载 `passing` 或 `failing`，再以 `"prefer"` 重开：摘要缓存条目从未被改动，新响应行 `ci` 等于原摘要 `ci`（`unconfirmed` 或摘要 `none`），且新 `previewId` 在窗口内可用于后续新的 `preview-checks`。
  - `preview-checks` 每次显式调用发起 `1` 次远端 `previewChecks` 读取、`0` 次摘要缓存查找，且 `SummaryEntry.bytes` 不变。断言 `incomplete`（`reason: "incomplete"`）是唯一 `previewUnavailable` 负载；断言所有 PR 2A `checks()` 负例夹具（`headSha`、`number`、`repositoryId`、`repositoryName`、`visibility`、`scope` 不匹配、`remainingMs` 过期、多/缺字段、非法 `ci` 值）原样通过。
  - 同一 `headSha` 连续两次 `previewChecks` 调用，在桩控制的检查上下文变化下返回不同且正确的 `aggregateChecks()` 结果（先 `passing` 后 `failing`），不受摘要缓存干扰。
- 授权、准入与撤销：
  - 私有/internal 可见性、缺失 `visibility`、`NONE` 凭据、空白 `credential.generation()`、`CHANNEL`、`SSH_LOCAL`、`SSH_LOCAL` 远端路径、Enterprise 主机、歧义远端、非默认筛选尝试和未验证 `gitIdentity` 都产生 `0` 次缓存读取和 `0` 次缓存写入。`NONE` 和权限拒绝保留其既有错误码（拒绝同时撤销匹配条目/句柄）。
  - 凭据轮换、在复用 `settings_revision` 下的清除重建（仍须因不可复用代次而不同）、`requireReadableWorkspace` 撤销、远端 `gitIdentity` 变化、以及观测到非公开或 `repositoryId` 不匹配，各自都会清除匹配的 `SummaryEntry` 条目、递增 `epoch`、移除匹配 `Handle` 记录并阻止在途填充准入。撤销前启动、撤销后完成的两个冷填充都失败，缓存保持 `0`、句柄新增保持 `0`，且全部 `2` 个 `githubReads` 名额归还（事后连续两次 `tryAcquire` 成功）。
  - 一个仓库 scope 上的非公开证明失败不清空无关工作区的缓存条目（验证细粒度 key/桶撤销），而 `preview-checks` 上错误的 owner/client/cwd/`previewId` 绝不跨视图。
- 多标签页与重启隔离：
  - 同一工作区共享 `clientId` 的两个标签页：第一次冷打开，第一次完成后 `60` s 内第二次打开命中摘要缓存（若并发冷未命中，则两次都实时完成且不共享句柄）——断言 `previewId` 不同、`Handle` 不同、各自通过自己的本地探测检查。关闭标签页 A 或让其以 `busy` 失败不影响标签页 B 的 `preview-checks` 继续工作；在 scope/repo 未变时标签页 A 手动 `"refresh"` 不影响标签页 B 的合法句柄。
  - 重启 Java 服务（新建 `ManagedGitHubPrPreview` 和 2D 存储实例）使旧 `previewId` 返回 `409` 且旧摘要缓存不存在；模拟第二实例绝不提供另一实例的句柄，并独立冷读。
- 容量、字节记账与并发：
  - 用超过 `128` 个不同键填充：存储大小绝不超过 `128`；用多条合成大标题（限制在有效行 ≤ `30` 每条）突破 `16` MiB（`16,777,216` 字节）：记账 `bytes` 绝不超过 `16` MiB，且 LRU 淘汰最久未访问条目；单条超过 `2` MiB（`2,097,152` 字节）或测试预算 `maxBytes` 为 `1` 字节时实时返回 `200` 而缓存插入为 `0`。淘汰 `SummaryEntry` 不破坏已签发句柄在 `60` s 内的 `preview-checks`。
  - 在 `127` 个活句柄下并发打开：在闩锁控制的竞态测试中至多再有 `1` 个成功达到 `128`；`128` 个未过期活句柄占满时新打开以 `409` 失败且不删除其他活句柄；`60` s 清理后可成功。`pending` 绝不超过 `128`。任何线程在 `task.get` 或探测 I/O 期间都不持有缓存或 `handles` 监视器（用探针/测试锁插桩断言）。
  - 同一 `LocalScopeKey` 的乱序冷填充（填充 B 的 `generation` 较大却先完成）：缓存最终是 B 的快照（`generation` 为 B），绝不把更旧句柄/条目复活盖过 B。
- 协议、OpenAPI 与新旧互操作：
  - 向启用 2D 的主机发送旧版 `4` 键请求返回精确 2A 键且执行 `0` 次 2D 缓存命中或写入（仅执行取代/失效检查，使仓库替换或 `PRIVATE` 证明绝不遗留陈旧 2D 条目）。`preview-checks` 带 `8` 个键（多 `summaryCacheMode`）返回 `400`。无能力时发送 `summaryCacheMode` 返回 `400`。未知 `summaryCacheMode` 值（如 `"revalidate"` 或 `"bypass"`）返回 `400`。
  - 在已有 fresh 缓存的键上 `summaryCacheMode: "refresh"` 总是发起 `1` 次远端 `preview` 调用并返回 `fromCache: false` 和新的 `observedAt`；结果非公开时填充 `0` 个缓存条目，并按失败类别撤销匹配旧条目。OpenAPI schema、生成类型、客户端解码器和 capability-parity 检查一致，并在发送 `summaryCacheMode` 却缺 `fromCache` 时拒绝。
- 真实故障注入与隔离 A/B 报告（解冻策略前记录，当前不伪造结果）：
  - 注入延迟响应、丢失/迟到的 Worker stdout、调用中途换令牌、2 个名额中 1 个报 `workspace_files_busy`、`128` 句柄打满、`16` MiB 字节打满、进程重启、用受控假 GitHub 服务模拟可见性翻转（同时演示显式观测撤销与静默转私盲窗），以及同名字仓库以新 `repositoryId` 重建。
  - 在隔离 `--managed-only` 部署中对纯 PR 2A（`2D` 开关关）与 PR 2D（`prefer` 开）各跑 `100` 次打开对照。报告冷读与命中的摘要成功率、摘要可用 p50/p95（目标本地热命中在本地探测后 p95 `< 1` s，须实测而非假设）、本地探测次数与 p50/p95、远端 `preview` 次数、`previewChecks` 次数与完成率、`busy`/`unavailable` 率、活动句柄峰值、缓存记账字节和 JVM 堆增量。硬门禁：跨 scope 越权交付 `0` 次、打开时隐式 CI 调用 `0` 次、失败/不完整证明的缓存写入 `0` 次、写入摘要缓存的 `previewChecks` 结果 `0` 次、每次交付的授权检查次数不低于基线契约。盲窗策略批准与真实 A/B 双双通过前，`QWEN_MANAGED_GITHUB_PR_PREVIEW_CACHE` 和 `QWEN_MANAGED_GITHUB_PR_PREVIEW_CACHE_APPROVED` 保持 `false`。

## 9. 待决问题

- 策略窗口：维护者与安全评审者是否会批准任何盲交付窗口（即便限制在原始读取开始后 `<= 60` s 内）用于缓存的公开 PR 摘要元数据？若答案是否定的，两个开关将永久保持 `false`（纯 PR 2A 已提供跨打开零盲窗的实时摘要）。
- 不可复用凭据代次证明（已在合入 `main` 上确认）：已在 `JdbcWorkspaceGitHubCredentialStore.java` 核实 `WorkspaceToken.generation()` 组合了 `row.revision() + ":" + DigestUtils.sha256Hex(row.secret().getCiphertext())`（每次写入使用随机 AES-GCM IV），且 `ManagedGitHubPrController.setCredential` 会显式调用 `preview.revoke(tenant, null, workspaceId)`。
- 无句柄关闭 API 时的容量取舍：共享 `128` 个句柄且句柄最长活 `60` s，密集的多标签页重开突发即便省下远端调用也可能撞到句柄上限。v1 推荐保持既有 2A 上限不变，未来是否新增显式释放端点单独立项。
- 最低实测收益门槛：鉴于真实摘要冷读在慢速链路上已能在 `1.8`–`4.1` s（文档记录运行为 `4.134`–`7.558` s）完成，在打开任一开关前，应先基于真实隔离 `--managed-only` 100 次打开 A/B 实测确定重开命中率与热命中延迟收益门槛。
- 跨栈合入状态（已在合入 `main` 上解决）：`#22516`、`#22681`、`#22744`、`#22717` 与 `#22684` 均已合入 `main`（`232b2ece4690`）。PR 2D 干净扩展 `WorkspaceDiscoveryController` 与私有 OpenAPI `1.179.0`，与 PR 2C（`QWEN_MANAGED_GITHUB_PR_LIST_CACHE`）无契约重叠。
