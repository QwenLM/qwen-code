# RFC 用目录变更通知减少 PR Watches 的逐 worktree 校验

[English](2026-12-27-autofix-pr-watch-cold-worktree-validation.md) | [简体中文](2026-12-27-autofix-pr-watch-cold-worktree-validation.zh-CN.md)

已基于上游 `main` 的 `65dc0f5cec0e` 实现。下文的新鲜度取舍待评审。

## 问题与剩余工作

用户打开 Web Shell 的 PR Watches 页面时每 15 秒刷新，切到其他页面后每 60 秒刷新侧栏状态。先前 10 秒的快照有效期已由 #19761 延长至 300 秒。#20495、#21219 和 #21345 已经降低目录读取开销，并支持冷热校验和 worktree 成员增删的差量更新。 [Issue #19754](https://github.com/QwenLM/qwen-code/issues/19754) · [#19761](https://github.com/QwenLM/qwen-code/pull/19761) · [#20495](https://github.com/QwenLM/qwen-code/pull/20495) · [#21219](https://github.com/QwenLM/qwen-code/pull/21219) · [#21345](https://github.com/QwenLM/qwen-code/pull/21345)

1. **消除常规缓存命中时的逐 worktree `stat`。** `COLD_WORKTREE_REVALIDATE_INTERVAL_MS` 是 10 秒。假设上轮刚校验了 344 个无 watch 的目录，期间也没有其他请求重新校验，那么第 15 秒或第 60 秒的轮询仍要对这 344 个目录各做一次 `stat`。 [校验逻辑](https://github.com/QwenLM/qwen-code/blob/fd0b0190d1458bad08fd6ecb09550f85619dfd6b/packages/serve/src/routes/autofix-pr-watches-cache.ts#L304-L324)
2. **跳过轮询检查后，仍要发现已有 worktree 中的第一条 watch。** 例如用户在空闲 worktree 新建 `.qwen/tmp/autofix-pr-42-state.json`，`<commonDir>/worktrees` 的成员列表没有变化。另一个工作区的 Web Shell 仍需发现 PR #42。从该 worktree 直接查询要继续当次检查磁盘。
3. **补齐相同轮询节奏下的规模验收。** 在百级真实 worktree 上测量批量 `POST /autofix-pr/watches` 和单工作区 `GET /workspaces/:workspace/autofix-pr/watches`，把 300 秒到期重建、稳态命中和成员变化的开销分别计量。

## 设计

每个 clone 为符合条件的空闲 worktree 监听目录变化。回调把对应 worktree 标为待检查。下一次查询跳过监听覆盖内且未变更的冷 worktree，继续检查热 worktree、本次直接查询的 worktree 及需要回退的记录。热 worktree 包括主 worktree、有 watch 的 worktree 及仍处于活跃期的 worktree。

在 `packages/serve/src/routes/autofix-pr-watches-observer.ts` 管理监听和变更记录，由 `autofix-pr-watches-cache.ts` 的缓存辅助逻辑和 `autofix-pr-watches.ts` 的共享 clone 校验读取这些记录。每个 worktree 的监听组按已验证的 `commonDir` 和 worktree 真实路径标识。

```mermaid
flowchart LR
    A[CLI 在空闲 worktree 新建 watch] --> B[目录事件标记该 worktree]
    C[Web Shell 发起 GET 或批量 POST] --> D[检查 clone 成员签名]
    B --> E[复查发生变化的 worktree]
    D --> E
    E --> F[复用其他空闲 worktree 的结果]
    F --> G[返回含新 watch 的视图]
```

1. **建立监听。** 首版仅在 Linux 本地磁盘识别为 ext 系列或 XFS 时启用。仅为通过现有 clone 归属和嵌套目录检查、路径可确认且无 watch 的冷 worktree 建立非递归 `fs.watch`。监听其根目录及存在的 `.qwen`、`.qwen/tmp`，每个最多三处。父目录监听发现下一层目录的创建、删除或替换。关注 `.git`、`.qwen`、`tmp` 和 `STATE_FILE_RE` 对应的变化。忽略明确无关的临时文件事件，文件名缺失时将对应记录标为待检查。回调只更新内存，后续读取使用已验证路径。
2. **在查询时刷新。** 两种路由共用现有 clone 校验合并逻辑。快照未到期时，照常检查 `<commonDir>/worktrees`、已知 watch 文件和请求直接命中的 worktree。已覆盖且没有变化的冷目录跳过文件系统检查。目录事件触发强制重新列出受影响目录，通过现有状态读取逻辑更新视图。根目录移动、替换或 Git 归属变化时，重新确认成员并走现有差量路径，即使成员目录的签名没变。GET 的 ETag 在得到新视图后照常计算。
3. **处理扫描竞态和生命周期。** 先装监听，再取校验快照。校验前后核对目录身份，记录每个 worktree 的变更序号。扫描期间收到新事件时，复查后才能标记为已校验。只有枚举 Git worktree 前捕获到同一缓存条目和监听序号的请求才共用全量扫描。旧扫描无法覆盖更新的缓存视图。持续变化时走现有校验路径。目录被替换时为新目录重新装监听。首次需要重新校验冷目录时安装监听。重建快照时重新核对目录链和 `.git` 的身份，复用仍然有效的监听。worktree 移除、clone 退出缓存或 daemon 退出时释放对应句柄。
4. **回退与限额。** 首版全进程最多 2,048 个监听句柄。缺失根目录、符号链接、无法确认覆盖、当前不支持的文件系统及超限的记录继续按现有 10 秒规则校验。已覆盖的记录失去监听时，下一次查询强制复查，再回到该规则。保持 300 秒绝对有效期，到期重新枚举 worktree 并读取 watch 文件列表，以纠正未上报的变化。沿用现有 workspace 信任和 generation 校验。

## 新鲜度边界

- 正常收到事件时，兄弟工作区在事件送达后的下一次轮询看到新 watch。直接查询目标 worktree 时当次检查。
- `fs.watch` 可能沉默漏报。可检测到的监听故障立即回退。无声漏报时，最迟在首个达到 300 秒绝对过期点的查询中重新发现变化。**这是相对现有跨工作区 10 秒复查窗口的取舍，需在合并前明确接受。** [Node.js `fs.watch` 文档](https://nodejs.org/docs/latest-v22.x/api/fs.html#fswatchfilename-options-listener)

## 验证与关闭条件

| 场景                                                                                    | 验收条件                                                                                                                                                                                                                                                                                                            |
| --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 346 个真实 Git worktree，2 个含 watch、344 个已越过 60 秒热期，分别以 15 秒和 60 秒查询 | 在 Linux 本地文件系统独立运行每组轮询，GET 查询主 worktree，批量 POST 只选两个有 watch 的工作区。监听就绪且快照未过期时，对 344 个未直接查询的冷目录零 `stat`、`realpath`、`readdir`，且零 `git worktree list`。A/B 记录 p50、p95、Git 进程次数、目录操作数和监听建立开销，每组跨过至少一次绝对过期并单列重建成本。 |
| 独立 CLI 进程在缺少 `.qwen` 或 `tmp` 的空闲 worktree 创建第一条 watch                   | 从兄弟工作区查询，在收到目录事件后的下一次轮询返回该 watch。直接查询当次发现。覆盖原子写入、删除和目录替换。                                                                                                                                                                                                        |
| 扫描过程中写入、无关临时文件变化、worktree 增删或移动                                   | 并发写入不会被当作已校验。无关文件变化保持命中。单个成员增删或移动不会重扫其他已覆盖且未变更的冷目录。                                                                                                                                                                                                              |
| 监听报错、资源耗尽、静默漏报和缓存淘汰                                                  | 可检测错误走现有校验路径。注入静默漏报后，首次到期查询恢复正确结果。资源回收后句柄数回落，现有信任与 generation 用例继续通过。                                                                                                                                                                                      |

### 实测结果

在 Linux arm64、Node 22.23.5 和 Docker 本地 ext4 卷上，以相同基线打包，使用 346 个真实 Git worktree 和注入的 15 秒或 60 秒缓存时钟，对 loopback HTTP 请求计时。稳态 GET 和 POST 均从每次 344 个冷目录 `stat` 降为零次冷目录文件系统操作。60 秒稳态 GET 的 p95 从 40.94 ms 降至 5.00 ms，POST 从 21.80 ms 降至 6.47 ms。300 秒和 600 秒两次到期均保留 687 个有效句柄，零次重新打开。首次安装监听耗时 348–569 ms，使 60 秒轮询频率下的首个 300 秒窗口变慢。含第二次到期的第二个 300 秒窗口，GET 和 POST 分别耗时 116.61 ms 和 128.64 ms，上游分别为 189.53 ms 和 136.66 ms。

Linux 测试还验证了外部进程新建 watch、直接查询、监听错误回退、静默漏报在到期时恢复，以及移除 worktree 后释放句柄。macOS 下构建、打包、类型检查和 86 项相关测试通过，其中包括收到目录事件后新旧到期扫描并发的回归用例。生产流量、XFS、Windows 和逐次等待实际轮询间隔的场景仍待验证。

已完成上述实测。待接受并记录新鲜度取舍后，可以关闭 #19754。
