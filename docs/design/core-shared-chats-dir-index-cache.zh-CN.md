# 将 `chats/` 目录索引缓存下沉至 Core `SessionService` 并支持并发单飞合并

> 语言：[English](core-shared-chats-dir-index-cache.md) | 中文（本文档）

## 背景与问题

`SessionService.findSessionIdIgnoringCase()` 在 Daemon 与 CLI 中有 25+ 处高频调用点——覆盖每次 `POST /session/:id/load`、`POST /session` 会话 ID 准入、执行引擎选择、独立会话查询、归档协调、子会话创建与 worktree 路由。此前仅 `packages/cli/src/acp-integration/session-load-helpers.ts` 中的两处 ACP 恢复调用拥有带 `stat` 校验的目录索引缓存，Daemon 与 Core 侧所有调用方每次仍无条件对 `chats/` 和 `chats/archive/` 执行全量 `fs.promises.readdir()`。

在 `chats/` 包含约 12,600 个文件的工作区上，单次无缓存查询约需 **13.7 ms**，8 路并发查询需 **63.4 ms**（并发拉起 8 份全目录 `readdir` 与小写化扫描）。

## 设计决策

1. **将单一有界 `chats/` 目录索引缓存下沉至 Core（`packages/core/src/services/session-dir-index-cache.ts`）。**
   - 完整保留既有校准的双字节预算 LRU（16 MiB 共享类 + 64 MiB 超大类、全局 32 条上限、单目录 >64 MiB 不缓存）与 Git 风格 racily-clean 防护（50 ms 写入隔离窗 + 1,000 ms 粗粒度时钟校验）。
   - 在目录稳定超过 `1,000 ms` 粗粒度时钟窗口后启用按 `${dirPath}\0${sig}` 键控的**并发单飞合并（in-flight `readdir` coalescing）**，使同一冷目录上的并发查询共享 1 次 `fs.promises.readdir()`，同时杜绝同 tick 写入被早先在飞扫描掩盖；在 `readdir` 启动前采样 `filledAtMs`、防止慢速旧读取覆盖更新的目录缓存，并配合代次计数避免重置测试缓存后被旧在飞读取回写。
   - `packages/cli/src/acp-integration/session-load-helpers.ts` 改为直接复用 Core 模块，删除约 140 行重复缓存代码。

2. **直接加速 `SessionService.findSessionIdIgnoringCase()`，完整保留所有冲突与占位语义。**
   - 在 `sessionService.ts` 仅增加约 12 行接入 `lookupCachedSessionIdInChatsDirs()`。
   - 仅在以下确定情形走快路径：
     - `sessionId` 不满足 `SESSION_FILE_PATTERN`（直接返回 `undefined`）；
     - `active` + `archived` 合并后恰好命中唯一候选，且 `getSessionLocation()` 确认为 `'active'` 或 `'archived'`；
     - `activeDir` 已通过 `stat` 建立稳定索引、`archivedDir` 为稳定索引或不存在，且总命中数为 0（O(1) 确认未命中）。
   - `activeDir` 不存在、目录处于 racily-clean / 不可缓存状态、转录头不可读、多候选或 active+archived 冲突均回退至原有权威扫描路径，100% 保留 `SessionIdCaseConflictError`、大小写不敏感文件系统别名折叠与不可读转录占位语义。

## 约束与非目标

- 不削弱大小写冲突检测、不可读转录占位保护或 racily-clean 时间戳防护。
- 不触碰磁盘转录索引缓存与断连取消链路（由 #21416 独立覆盖）。
- 将 `packages/core/src/services/sessionService.ts` 净增行数严格控制在 `+30` 行 TS 文件体积棘轮上限之下。

## 验收标准

1. `SessionService.findSessionIdIgnoringCase()` 的重复命中与稳定未命中均复用 `stat` 校验索引，不再触发额外 `readdir()`。
2. 同一 `(dirPath, sig)` 上的并发冷查询合并为单次 `fs.promises.readdir()`。
3. 目录变更（mtime/ctime 变化或处于 racily-clean 窗口）、大小写冲突、active+archived 冲突以及不可读转录占位与无缓存路径行为完全一致。
4. 既有 `sessionService.test.ts`、`session-load-helpers.test.ts` 与 `session-load-helpers.byte-budget-classes.test.ts` 全部原样通过。
