# Web Shell 跨会话搜索：流式、进度与有界工作量

- 日期：2026-12-11
- 状态：已实现（第一阶段）
- English: [2026-12-11-web-shell-streaming-session-search.md](2026-12-11-web-shell-streaming-session-search.md)

## 问题

在托管多个工作区的 daemon 上，Web Shell 侧栏的跨会话搜索既慢又不透明。在一台
注册了 23 个工作区、约 25 GB 转录的生产 daemon 上实测：

1. **浏览器在替服务端干活。** `use-session-search.ts` 在每次按键和每次目录轮询
   时都对每个受信任工作区做完整分页：`listWorkspaceSessionsPage`、
   `pageSize=50`、没有 `AbortSignal`、跨按键也没有缓存。仅 `qwen-code` 一个工作区
   就有 1,873 个会话，一次搜索要顺序爬 38 个 HTTP 页（实测 16.58 秒），反复超出
   `persisted-session-list-cache` 的 2 秒 TTL。同时它还为每个工作区发一个
   `GET /workspaces/:workspace/sessions/search`——23 个并发请求争抢浏览器
   HTTP/1.1 的 6 连接池。
2. **静默的原生扫描看起来像卡死。** `search.rs` 对不匹配的文件不输出任何内容，
   因此冷页缓存下扫描 11.14 GB（`qwen-code` 最近 200 个文件）完全没有 stdout。
   TS 侧的不活动看门狗（`SEARCH_TIMEOUT_MS = 30_000`）无法区分「还在读」和
   「卡住了」，于是杀掉 helper，回退到单线程 JavaScript 遍历同样的 11 GB——
   超过 120 秒的挂起，同时阻塞事件循环。
3. **线程数相乘。** `default_threads()` 每个 helper 最多起 16 个 worker。6 个
   并发工作区搜索因此最多有 96 个线程同时压同一块磁盘。
4. **没有进度，也没有控制。** `SessionSearchDialog` 只在头部显示一个 16px 的
   spinner，并且一旦有了第一条结果就隐藏「Searching…」。用户看不到哪个工作区慢、
   扫描到了哪里、结果是否被截断，也无法停止搜索。

## 设计

### Rust helper：节流的进度心跳

`packages/core/vendor/session-scan/src/search.rs` 新增 `SearchOutState` 结构，
持有按序排空的 stdout、`scanned` 计数与 `last_progress` 时刻。
`emit_search_file_result` 对每个完成的文件递增 `scanned`——包括以前什么都不写的
`NoMatch`——然后每 200ms 至多发一行
`{"type":"progress","scannedFiles":N,"totalFiles":M}`，并立即 flush。

`scanned` 统计的是「结果已知」的文件数，而不是按序排空的文件数：先被探测的大文件
会挡住按序排空，但其余文件早已完成，进度仍须前进。某个 tail chunk 完成但尚未决定
该文件结果时也会触发一次心跳，因此单个多 GB 文件不会让流静默数分钟。

`header`、`match`、`fallback`、`done` 行逐字节不变，且 progress 行只出现在 header
之后。不认识 `progress` 类型的旧 TS 读取端仍会把未知行当作协议错误，因此 vendored
二进制与其读取端一起发布；新读取端配旧二进制只是看不到进度，行为与之前一致。

### Core 扫描器：心跳感知的看门狗，超时返回部分结果

`session-search-scanner.ts`：

- `progress` 事件重置不活动看门狗并调用 `onProgress`。
- 另设总预算（`SEARCH_TOTAL_TIMEOUT_MS = 120_000`，可用
  `setSearchTotalTimeoutForTesting` 覆盖），约束「一直报进度但永不结束」的 helper。
- **超时不再回退 JavaScript。** 不活动超时与总超时都返回
  `{ hits, timedOut: true }`，带上被杀之前已确认的命中。单线程重扫多 GB 目录严格
  劣于给出部分结果。JavaScript 回退仍保留给原生路径确实不可用的情形：已退役或不
  受支持的二进制、spawn 错误、退出码 2/126/127、协议畸形，以及逐文件的 `fallback`
  事件。
- 前台超时直接释放共享门槽位而不是结算 `transient`，避免重复大目录超时触发 60 秒
  冷却并重新落回单线程 JavaScript 遍历；后台恢复探针超时仍结算 `transient`，保持
  冷却阶梯退避。
- `SessionContentSearchOptions` 新增 `threads`（转发为 `--threads`，按 helper 自身
  的 1–32 范围钳制）、`onProgress`、`onHit`。
- `searchSessionContentInDir` 与 `SessionService.searchSessionContent` 现在返回
  `SessionContentSearchResult`（`{ hits, timedOut, truncated? }`），仅当目录内
  会话文件数超过 `maxFiles` 时置 `truncated: true`。原生侧的这个标志读的是「只按
  文件名」的计数（不做 JS `lstat` 遍历）；两个扫描器都会跳过软链与非普通文件，
  因此该计数是它们实际检查量的上界：它绝不漏报真实截断，只有在 chats 目录里
  匹配软链数超过 `maxFiles` 时会多报，而 JS 侧此时不报。搜索类型移入
  `session-search-scanner.ts` 并由 `sessionService.ts` 再导出，使后者保持在其
  行数棘轮上限之下。
- 合入投影缓存工作（#19908）后新增了第三条 native 臂。三条臂——投影缓存、旧
  helper 回退、纯原始扫描——都转发同一组 `threads` / `onProgress` / `onHit`，
  因此暖缓存不会静默丢掉进度可见性与有界磁盘并行；`session-search-text-cache.test.ts`
  里有一条用例钉住这点，Rust 的文本搜索路径也共用 `SearchOutState`，从而发出同样
  的节流心跳。`truncated` 仍键于**原始扫描预算**而非候选上限：缓存命中不消耗原始
  槽位，所以完全暖的缓存可能让该标志多报，而冷缓存耗尽原始槽位时绝不能隐瞒上限。
  helper 不报告覆盖计数，因此保守上界是唯一不会漏报的口径。

### Daemon：一条流式路由，逐工作区鉴权

新模块 `packages/cli/src/serve/routes/session-search-stream.ts` 注册
`POST /sessions/search/stream`，并公告 `session_search_stream`。

**归属。** 路由本身是进程全局的（没有 `:workspace` 参数），但它触及的每个工作区
都经由共享 `resolveWorkspaceEntryBySelectorAsync` 解析到各自注册的运行时（支持
workspace id、绝对路径、规范路径及重复选择器去重，最多 256 个选择器），并在每阶段
前后经 `captureWorkspaceEntryCurrency` 做代次校验（中途 drain、reload 或 remove
立即 fail-closed，不泄漏陈旧结果），读取均在 `runWithWorkspaceRuntimeStorage` 内
执行。与兄弟目录/搜索路由不同，本路由不需要非受信任的日志策略包装：目标解析在目标
成立之前就拒绝所有不受信任的工作区，且运行时的 `trusted` 是 readonly，信任变更以
新代次到达并被代次校验拒绝。
未知与 internal 工作区报 `workspace_not_found`；`draining`、`transitioning`、
`blocked`、`removed` 报 `workspace_unavailable`；所有不受信任的工作区（含 primary
与 secondary）一律报 `untrusted_workspace`。以上任何一种都绝不回退到 primary
运行时。sidecar 写入遵循 `allowSidecarWrite: runtime.trusted`，读取使用该运行时
自己的 `sessionRuntimeBaseDir` 与 worktree 根。

**阶段 A——服务端元数据匹配。** 对每个按优先级排序的目标，路由在内部翻页工作区
目录（`size=100`、`recencyAt`），匹配 `displayName`、`sessionId`、绑定的 PR 号及
这些 PR 关闭的 issue 号（带或不带 `#`）、分支名、worktree 分支与 worktree slug。
这与浏览器的 `sessionMatchesGitQuery` 加标题/id 匹配一致，因此服务端找到的正是
客户端过去靠自己爬完每一页才找到的东西。命中立即以 `metadata_hits` 流式发出。当
请求携带 `sourceType` 时，阶段 A 会将其透传给目录翻页，使每个目标的 `maxResults`
元数据上限（省略时为 20）只消耗在匹配当前来源的条目上而非会被客户端丢弃的条目，达到
上限立即停止后续目录翻页。目录返回的 `liveMergeFailed` 与 `truncated` 标记也会并入
阶段 A 错误集合，在阶段 B 的唯一 `workspace_done` 终止帧中上报，既不中断流式命中，
又保留与旧路径一致的部分失败提示。这个只读 POST 在细化查询时发出，因此归入共享读
限流档位，不消耗 mutation 配额。
各目标按优先级顺序启动但相互重叠（并发 6）：目录翻页是廉价的缓存 I/O，第一轮实测
中串行翻页是暖缓存延迟的主因。元数据阶段错误暂存并在阶段 B 的唯一一条
`workspace_done` 终止帧中合并上报，确保每个工作区严格只发 1 条终止帧。

**阶段 B——有界内容搜索。** `runWithConcurrency` 同时最多扫 3 个工作区，每个
helper 限 `--threads 6`，最坏情况是 18 个原生 worker 而不是 96。sidecar 与 recency
富化**按确认命中**执行，不再等整次扫描结束成批：`SessionContentSearchOptions.onHit`
把每条扫描命中交给共享 flush 队列（逐命中的 `getSessionListItem` 查询受
`PAGE_SIDECAR_CONCURRENCY` 并发限制），只要工作区代次仍有效，富化完成即立刻发出
`content_hit` 帧。organization 快照只读一次，
runtime-roots loader 在 flush 之间共享，因此流式化不会给每条命中多付一次
`git rev-parse --show-toplevel`；尾部 flush 只补扫描器从未流过的命中；整次搜索共用
身份去重集合，因此重复确认的命中不会进入第二次 flush。收到 `done` 后，退出看门狗
会回收挂住的 helper 并向门控记一次 `exit-hang` 瞬态失败（连续挂住仍会触发冷却，避免
每次白等 30 秒），同时保持完整扫描的 `timedOut: false`。因此 Stop **不再丢弃**在扫工作区已确认的命中，包括触发 deadline 返回
`timedOut` 之前已确认的那些。不传 `onHit` 的调用方保持原来的成批结果。
`session-list.streaming.test.ts` 用「发出门控」的驱动钉住逐条形态、去重与超时保留；删
`onHit` 或删尾部去重都会把它打红。`progress` 帧携带 `stage`、
`completedWorkspaces`、`totalWorkspaces`、`activeWorkspace`、`scannedFiles`、
`totalFiles`；`workspace_done` 携带逐工作区的 `timedOut`、`truncated` 与 `error`。

**取消。** `req` abort 与 `res` close 都中止同一个 controller，它贯穿每次读取与
每次 helper spawn，因此关闭标签页会杀掉在跑的原生进程。路由复用共享的 SSE 准入
门与占用计数（`sessionSearch` 面）以及既有的具名 SSE 写入器，因此饱和的 daemon
会以与其他流式面相同的 503 + `Retry-After` 拒绝该流。

`GET /workspace/:id/sessions/search` 与
`GET /workspaces/:workspace/sessions/search` 除可选的 `timedOut` 与 `truncated`
标志（为 false 时省略）外保持不变。

### SDK

`DaemonClient.searchSessionsStream(request, { signal })` 是对具名 SSE 帧的异步
生成器，由 `parseSessionSearchStreamEvent` 校验。未知事件名与畸形载荷被丢弃而不是
抛错，因此更新的 daemon 增加帧类型不会让旧客户端在搜索中途崩掉。
`listWorkspaceSessionsPage`（客户端与工作区作用域门面两处）与
`listStandaloneSessionsPage` 接受可选的 `{ signal }` 第二参数，供旧 daemon 回退
使用。signal 作为独立参数而不是 `DaemonSessionListPageOptions` 的字段，因为该类型
被复用为 `POST /sessions/catalog` 的 JSON 正文。

既有的 artifact-library 流事件解析器逐字搬入 `daemon/stream-event-parsers.ts`，
新的搜索流解析器也放在那里；这使 `DaemonClient.ts` 保持在其行数棘轮上限之下。

### Web Shell

`use-session-search.ts`：

- daemon 公告该能力且查询至少两个 Unicode 码点时走流式路由。空查询和单码点查询
  仅拉各工作区和 standalone 来源的最近会话首页，不读写完整爬取缓存，也不搜索内容。
  方法缺失或路由回 404/501 或 400 `invalid_search_workspaces` 时
  干净地回退到旧路径。
- 当允许搜索的工作区集合为空（例如 `当前工作区` 下 primary 不受信任或未解析）时，
  绝不省略 `workspaces` 字段发请求，避免扩大到全部受信任工作区。
- `all` 作用域且启用 `includeStandalone` 时，在流式路径下仍并行分页 standalone
  会话。
- `catalogKey` 不再属于搜索 key。后台目录轮询就地合并新行并清空元数据页缓存，
  而不是中止并重爬一个进行中的搜索。
- 旧路径给每次翻页传 `AbortSignal`，仅在完整翻完所有页后按工作区与列表选项缓存
  元数据页，缓存生存期等于对话框打开期间，因此输入更长的查询不会重爬 38 页。
  完成前目录代次已改变的爬取不得写入新代次缓存；空查询绕过缓存，始终读取最新首页。
- 暴露 `progress`（含 `truncatedWorkspaces`）、`stopped`、`stop()`、`retry()`。

`SessionSearchDialog.tsx` 在头部与结果之间新增一个常驻的紧凑状态行：阶段标签、
`completed / total` 工作区、当前活动工作区及其 `scanned / total` 文件、进度条、
停止按钮。首批命中出现后该行仍然可见。仅阶段变化进入仅供读屏使用的 live 节点；
频繁变化的计数位于其外，进度条暴露 progressbar 语义。停止文案由提示行独占，不再
与阶段标签重复；俄语与阿拉伯语按总数选择复数形态。部分/超时提示带重试在超时或停止时显示，
每工作区 200 文件上限提示仅在至少一个工作区上报 `truncated: true` 时渲染。结果头部行
放一个两按钮的作用域组（`全部工作区` / `当前工作区`）；它是普通的 `role="group"`
加 `aria-pressed` 按钮，不需要 portal，在桌面与移动视口下行为一致。`当前工作区` 把
搜索限制在 primary 工作区，且 primary 工作区始终排在最前。

新字符串加入英文目录以及 zh-CN、zh-TW、ru、ar 目录，与既有 `sidebar.search*` 键
并列。

## 范围边界

- **不做持久化可搜索文本投影或 sidecar 缓存。** 那是另一个改动；本 PR 只是停止
  重复读取与重复爬取已经在进行中的工作。
- **standalone 会话仍走旧路径。** 流式路由覆盖已注册工作区；侧栏的 standalone
  分页量小且不变。
- 每工作区 200 文件的扫描上限与 20 条结果的默认值不变。

## 涉及文件

| 层          | 文件                                                                                                                                             |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Rust helper | `packages/core/vendor/session-scan/src/search.rs`、vendored 二进制                                                                               |
| Core        | `session-search-scanner.ts`、`sessionService.ts`                                                                                                 |
| Daemon      | `routes/session-search-stream.ts`（新）、`routes/session.ts`、`server/session-list.ts`、`sse-occupancy.ts`、`capability-parity.ts`               |
| SDK         | `daemon/stream-event-parsers.ts`（新）、`daemon/DaemonClient.ts`、`daemon/types.ts`、`daemon/capabilities.ts`、`daemon/index.ts`、`src/index.ts` |
| Web Shell   | `use-session-search.ts`、`SessionSearchDialog.tsx`、`WebShellSidebar.tsx`、五个 i18n 目录                                                        |

## 验证

- Rust：`cargo test --release`（49 条，含三条新进度用例）。
- Core：`session-search-scanner.test.ts`、
  `session-search-scanner.deadline.test.ts`、`sessionService.search.test.ts`。
  deadline 与有界扫描四组用例放在聚焦的兄弟文件里：diff 范围的测试文件体积门禁
  对已经超 2,500 行的文件禁止净增超过 +30 行，因此这四组按原文整体搬过去，而不是
  打豁免标签。看门狗用例钉住新契约——静默停顿给出带 `timedOut` 的部分命中且零
  JavaScript 重扫，仅靠心跳即可让扫描活过 30 秒，而一直心跳的 helper 仍会撞上总
  预算。另有一组用例钉住：匹配软链抬高「只按文件名」的计数时，绝不漏报真实截断。
- CLI/serve、SDK、Web Shell 针对新路由、客户端方法、hook 与对话框的单测。
- `npm run build`、`npm run typecheck`、`npm run lint`、
  `npm run check:serve-boundary`、`node scripts/ts-file-size-ratchet.mjs`、
  `.github/scripts/verify-session-scan-helper-parity.cjs`。

## 实测结果

生产 daemon（24 个受信任工作区、3,237 个会话），只读分页探针复现今天的客户端
路径：**81 次 HTTP 分页请求、4.44 秒墙钟**，尚在任何内容搜索之前；仅
`qwen-code` 一个工作区就是 38 页 / 1,884 会话 / 4.44 秒。

在本分支构建的同一台 daemon 上做本地 A/B：7 个注册工作区、2,822 个会话、查询
`worktree`、三轮且每轮交换两臂顺序，避免某一臂系统性吃到更暖的缓存。before 臂
镜像今天的客户端扇出（完整分页 + 每工作区一个并发内容搜索），且是*乐观*的：
Node fetch 没有浏览器 6 连接上限。

| 指标                                  | Before（旧客户端路径） | After（流式路由）            |
| ------------------------------------- | ---------------------- | ---------------------------- |
| 每次搜索的 HTTP 请求数                | 68（61 页 + 7 搜索）   | 1                            |
| 元数据命中呈现                        | 客户端爬完所有页之后   | 8 条，自 267ms（中位）起流式 |
| 内容命中                              | 99                     | 99（同一集合）               |
| 进度帧                                | 0                      | 18                           |
| 首个内容命中                          | 304ms（中位，暖）      | 3,334ms（中位，暖）          |
| 暖缓存总墙钟                          | 3,001ms（中位）        | 3,628ms（中位）              |
| 冷缓存总墙钟（此前 6 工作区轮的首轮） | 78,026ms               | 10,691ms                     |

如实解读：**暖**缓存下有界扫描的总墙钟比无界的 7 路 16 线程扇出慢约 20%，因为它
刻意把磁盘并行度封顶在 18 个 worker。收益在冷缓存情形（7.3×，且不再单线程
JavaScript 重扫 11 GB）、68→1 的请求数、扫描仍在进行时元数据命中已到达，以及
此前不存在的进度与取消。首个内容命中更晚是因为阶段 A 先于阶段 B 完成；标题/
分支/PR 类查询由元数据命中覆盖，而它们过去需要完整爬取。

## 待定问题

- 元数据阶段最终是否应读取持久化投影而不是翻页目录（第二阶段，独立改动）。
- 总扫描预算是否应随 `maxFiles` 缩放，而不是固定 120 秒。
