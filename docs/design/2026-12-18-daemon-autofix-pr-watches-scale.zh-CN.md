# 百级 Worktree 规模下 `autofix-pr/watches` 差量维护与冷热分层优化

[English](2026-12-18-daemon-autofix-pr-watches-scale.md) | [简体中文](2026-12-18-daemon-autofix-pr-watches-scale.zh-CN.md)

状态：已实现并完成本地验证（基线 `812d5fc9092e`，切片提交 `04cd5fedf006`，集成 A/B `05ab03514824`）。

## 问题背景

在挂载 **620 个 Git Worktrees** 的主仓上，线上 `v0.30.6` Daemon 4.9 小时内 151 次 `POST /autofix-pr/watches` 实测 P50 **121ms**、P95 **556ms**、Max **4,486ms**。

在 `packages/cli/src/serve/routes/autofix-pr-watches.ts` 中核实三处扩展性瓶颈：

1. 即使命中 300s 缓存，`validateCachedCloneEntry` 每次仍全量重验全部 620 个 worktree 的 `.qwen/tmp` 目录（单次轮询 620+ 次 `stat` / racy `readdir`）。
2. 任意会话新建或删除单个 worktree（触发 `<commonDir>/worktrees` mtime 变动）都会整库作废缓存，重跑全量 620 个 worktree 的 `realpath` + `readdir` + `vouch`。
3. 单工作区 `GET /autofix-pr/watches` 与 `GET /workspaces/:workspace/autofix-pr/watches` 仅依赖 Express 默认的整包体弱 ETag（包含每次递增的 `now` 字段），导致条件轮询始终返回 `200 OK` 而无法命中 `304 Not Modified`。

## 目标与非目标

### 目标

- `<commonDir>/worktrees` 变化时按差集增量更新缓存，新增/删除单个 worktree 仅对差量项做 `realpath`/`observeTmpWatchTarget`，未变动的冷 worktree 零 syscall。
- 将 worktree 校验划分为热层与冷层：热层/活跃/本次请求命中 worktree 每次严检，冷层在固定不滑动窗口内复用校验结果。
- 为双 `GET` 路由补齐弱 `ETag` / `If-None-Match` 304 支持，同时保持全部 JSON 响应 schema 及 trust/generation fail-closed 守卫不变。

### 非目标

- 不变更 `POST /autofix-pr/watches` 请求/响应 JSON 契约。
- 不滑动续期 300s 绝对 TTL 上限 `AUTOFIX_PR_WATCHES_CACHE_TTL_MS`。

## 方案设计

### 1. Worktree 增删差量刷新（`autofix-pr-watches.ts`、`autofix-pr-watches-cache.ts`）

- 当缓存未过期且主 worktree 仍指向同一 clone，但 `<commonDir>/worktrees` 印记变化时，将 `git worktree list` 与缓存集合求差：移除已删除项，仅对新增项执行 `realpath` 与 `observeTmpWatchTarget`，未变项直接复用原 `realWorktrees` 与 `tmpWatchNames`。
- 无 watch 文件变化且 `commonDir` 未变时零 `vouchedScanRootsAsync` / 零 `runStatusAsync` 复用视图。
- 严格继承 `prevEntry.expiresAt`（不滑动续期）；若新增项不可观测或仓库换 clone，按引用恒等精确驱逐旧条目。

### 2. 热/冷 Worktree 分层校验

- **热层（每次请求严检）**：主 worktree、含 watch 文件的 worktree、处于 `HOT_WORKTREE_GRACE_MS = 60_000` 热期的新增/活跃 worktree、尚未通过 racy-git 沉降复核的 worktree、以及本次请求直接命中的 `requestedRealCwds` 所在 worktree。
- **冷层（已沉降且无 watch 的历史 worktree）**：在 `COLD_WORKTREE_REVALIDATE_INTERVAL_MS = 10_000` 有界静默窗口内跳过重复 `stat`，跳过时不刷新 `lastValidatedAtMs`（绝不滑动续期，时钟回拨 fail-closed）。
- 共享单飞校验通过 `validatedRecords` 集合记录已校验项，保证同毫秒直接查询冷 worktree 自身时仍 0ms 即时补校。
- **签名快路径中的 racy 沉降屏障**：`validateWorktreeRecord` 仅在 `observedAtMs - dirLatestMs >= RACY_TMP_DIR_WINDOW_MS` 时才接受 `dirSig` 未变的快路径。粗粒度文件系统上写入 watch 文件可能不改变任何 stat 字段，因此强制回退 `readdir` 的是该屏障而非签名比较；冻结签名的 scale 用例将其钉死。
- **新增 worktree 不可观测时置 `tmpNamesOk = false`**，使不完整的扫描绝不入缓存并逐出陈旧增量基线——即便该不可观测记录恒为热态、每次轮询都会被重新校验，仍保持 fail-closed 的缓存卫生。
- **批量 clone 去重保留最后一个 available 视图**：同 clone 批组内先记录缓存已校验成员、再跑未校验成员的 `runIndividual` 回退，因此 `recordAvailable` 用较后（至少同样新鲜）的视图覆盖 `clones[view.root]`；否则复活 prunable worktree 的新 watch 会在存在已校验同 clone 成员时被首个批量 `POST` 响应丢弃。不可用视图在去重前提前返回，绝不会覆盖可用视图。双顺序批量回归用例钉死。
- 覆盖残留（披露）：cold-skip 候选 `realPath` 同步半支（verify 变异 M14）在冷窗口内无关 root 刷新后的后续直查中省一次 `git worktree list` 解析；我们的提交夹具无法确定性隔离该路径，故仍仅由 harness 钉死。

### 3. 双 `GET` 路由弱 ETag / 304

- 基于语义字段（`available`、`reason`、`root`、含 `checkedRecently` 与 `fix.fresh` 的 `watches`、`unreadable`，排除每次递增的 `now`）生成弱 ETag `W/"apw-..."`，命中 `If-None-Match` 返回 `304`。
- 显式 `304` 短路是有意为之：它在 Express `res.json` 序列化响应体之前返回，条件轮询因此跳过把（可能很大的）watches 视图序列化为响应体。弱 `ETag` 本身仍会对视图的稳定投影（去掉递增 `now` 后的载荷）做 `JSON.stringify` 以计算哈希——短路省去的是响应体序列化，而非一切字符串化；并采用引号感知的 RFC 9110 弱比较，而不依赖 Express 各版本不同的 freshness 内部实现。

## 设计决策、约束与风险

- **跨工作区发现沉降冷 worktree 新建 watch 的边界**：从该 worktree 自身直接查询时立即发现（含上次扫描为 prunable、随后在磁盘复活的 worktree），从其他兄弟工作区查询最多延迟 **10s**（`COLD_WORKTREE_REVALIDATE_INTERVAL_MS`，短于 Web Shell 15s/60s 轮询周期）。
- **模块化过棘轮**：抽离 `autofix-pr-watches-cache.ts`，使主文件稳定远低于 2,000 行软上限（`ts-file-size-ratchet` 0 red / 0 yellow）。

## 验证计划与验收标准

- 单元测试（`packages/cli`）：5 个 `autofix-pr-watches` 套件全部通过（68/68），含新增 `autofix-pr-watches.scale.test.ts` 验证增删 1 个 worktree 零旧冷 worktree `realpath`/`stat`/`readdir`、冻结粗粒度目录签名下的 racy 沉降屏障、双顺序批量 POST 最新 clone 视图回归、超过 2s 仍在 `HOT_WORKTREE_GRACE_MS` 内的热期覆盖、注入时钟窗口过期与时钟回拨 fail-closed、0ms 直接自查补校、prunable worktree 复活后 `realWorktrees` 缓存同步、复活 prunable worktree 冷窗口直查发现新 watch（及无 watch 复活 realPath 缓存命中）、300s 绝对 TTL 不滑动及双 GET 路由弱 ETag 304 与 403/503 守卫。
- 打包 Daemon 真机 A/B（集成提交 `05ab03514824` vs 基线 `812d5fc9092e`，200 个真实 Git Worktrees）：`GET /workspaces/:ws/autofix-pr/watches` 条件请求由 `200` 转为 `304`。

## 后续工作

- 后续可在 Web Shell 的 `GET` 调用方按需带回弱 `ETag` 消费 304。
