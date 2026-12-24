# 跨会话共享进程级技能目录文件监听（SkillManager Watcher 池化）

> 语言：[English](share-skill-directory-watchers.md) | 中文（本文档）

## 背景与问题

每个活跃会话在 `Config.initialize()` 阶段都会构造独立的 `SkillManager` 并调用 `startWatching()`，此前会为工作区技能目录与用户技能目录按会话分别拉起一套 `chokidar` `FSWatcher`（depth=2）。

在包含约 60 个项目 skill 的大型仓库中，单个会话就需要监听约 81 个目录。当 Daemon / ACP worker 为同一工作区同时保留 8–16 个活跃或 detached 会话时，重复监听会把完全相同的两个技能根目录放大为 **648–1,296+ 个目录级监听句柄**，不仅增加会话打开与关闭开销、消耗 Linux `inotify` 配额，还会放大 macOS 下关闭 `FSEvents` 时的主线程同步阻塞风险。

此外，如果 `stopWatching()` 在 `startWatching()` 仍在等待 `ensureUserSkillsDir()` 或 `refreshCache()` 时被调用，此前 `startWatching()` 恢复执行后仍会继续创建 watcher，造成句柄泄漏。

## 设计决策

1. **按规范目录路径引用计数的进程级共享监听池。**
   - `packages/core/src/skills/shared-skill-watcher.ts` 维护进程级 `Map<string, SharedWatcherEntry>`，以 `path.resolve(watchPath)` 为键。
   - 首个订阅某技能目录的 `SkillManager` 创建唯一的 `chokidar` watcher（完整保留原有 `ignoreInitial`、`ignored`、`depth` 参数），仅注册 1 个 `'all'` 扇出监听器和 1 个 `'error'` 监听器。
   - 后续监听同一目录的会话仅以 O(1) 挂载内存回调，不再创建新的 `chokidar` / `fs.watch` 句柄。
   - 会话释放租约时仅移除自身回调；仅当最后一个订阅者释放租约时才调用 `closeFileWatcher()` 关闭底层句柄，完整保留 macOS 上 `prepareFileWatchersForProcessExit()` 的退出快路径语义。
   - 事件扇出基于监听者集合快照遍历并对单监听者异常做隔离，避免单个会话异常或退订影响其他会话。

2. **消除 `startWatching()` / `scheduleRefresh()` 与 `stopWatching()` 的异步竞态泄漏。**
   - `SkillManager` 配合 `watchStarted` 引入单调递增的 `watchGeneration` 代次计数。
   - 当异步等待期间发生 `stopWatching()`，后续恢复点会立即退出而不再重新申请 watcher 租约。

## 约束与非目标

- 不改变技能发现优先级、缓存失效语义或 `WATCHER_MAX_DEPTH`。
- 不涉及 Daemon 会话保留上限策略（由 #21414 独立覆盖）。
- 不修改 `file-watcher-cleanup.ts` 中 macOS 退出阶段行为。

## 验收标准

1. 同一工作区下多个并发 `SkillManager` 共享同一套目录级原生 watcher（原生 watcher 与监听目录数量与会话数解耦，保持常数）。
2. 中间会话释放租约不关闭底层原生 watcher；最后一个会话释放后干净关闭并移出监听池，后续会话可正常重建。
3. 在 `startWatching()` 异步阶段中途调用 `stopWatching()` 不会遗留任何泄漏 watcher。
4. 现有 `skill-manager.test.ts` 的全部监听测试（含 macOS `prepareFileWatchersForProcessExit()` 与 `chokidar` 参数校验）保持全绿。
