[English](2026-12-15-sub-session-safe-worktree-follow-up.md) | [简体中文](2026-12-15-sub-session-safe-worktree-follow-up.zh-CN.md)

# 已有本地 worktree 子会话的安全恢复与追派

Status: 本地已实现；单元验证、构建、类型检查与隔离真实 daemon 验证结果见下。

## 问题

在 qwen-code 0.30.0 中，向已有且拥有 worktree 的本地子会话追派时，会话在 bridge 内活跃则成功，但会话变冷后（例如空闲回收或 daemon 重启）会失败。追派路径读取到有效的 worktree sidecar 后直接以 `Open the destination worktree session before sending a follow-up.` 拒绝，而不是恢复会话。实测 7 次向已有 worktree 子会话追派出现 2 次该拒绝。该拒绝也没有给出可操作原因，调用方只能先手动打开目标会话再重试。

## 范围

支持已有本地 worktree 子会话的安全恢复与追派，前提是会话与 worktree sidecar 已存在于调用方工作区。复用正常打开/恢复校验链路：恢复准入、归档协调、worktree 归属锁、sidecar 校验、工作区/根目录包含校验、归属 marker 校验、cwd 迁移以及失败清理。必须在原会话身份、原工作区、原有效 worktree 内恢复，再派发追派 prompt。

活跃态既有行为不变。需验证权限、工作区信任、归属/谱系、审批模式兼容性与并发去重。归档、缺失、无效、保留快照、被替代、越出根目录、歧义、未信任或其他不确定状态必须拒绝并给出可操作说明。不得自动重建缺失的 worktree，也不得回落到主工作区检出执行追派。

不包含：S1 sent 模式超时/状态分离、S2 任务注册表持久化、S3 交付摘要、S7 机群总览、远端 daemon 协议改动以及新建 worktree。不得重启共享 daemon 或改动无关会话。

## 设计

子会话 launcher 新增可选的 `restoreColdWorktreeSession` 依赖。daemon 接线通过 `createSubSessionWorktreeRestorer` 为主运行时、次要运行时与动态工作区运行时注入该能力，绑定对应运行时、归档协调器、daemon 的 requested-session-id 准入和运行时 generation guard。未接 daemon 运行时的单测夹具保持 fail-closed。

`resumeExistingSession` 发现目标为冷会话且存在有效 worktree sidecar 时不再无条件拒绝。先拒绝准备期间发生变化的 sidecar、无效 sidecar、指向不同 worktree 的歧义 sidecar、保留快照（`worktreeRemoved`）、已被重置替代（`supersededBy`）以及未信任工作区，并给出具体原因。归档或 active/archived 冲突的本地会话也会显式报错，而不是落到通用“会话不存在”。随后以规范化 session id 和 launcher 绑定的工作区调用 `restoreColdWorktreeSession`。

daemon 回调调用新增的 `restoreSessionForFollowUp`，后者以 `action: 'resume'` 委托 `restoreSessionCore`。这样在 requested-session-id 准入、归档协调共享锁、`resolveSessionIdForRestore` / `assertSessionRestorable`、创建元数据谱系、worktree 归属锁下的严格 sidecar 校验、工作区与原 cwd 校验、受管根目录包含校验、归属 marker 校验、cwd 迁移与 `setSessionWorktree`、失败清理方面都与正常恢复完全一致。`restoreSessionCore` 新增显式 `suppressWorktreeContextRestore` 选项供该 helper 使用，使 daemon 的严格 reconcile 成为唯一 sidecar/marker 写入方：缺失检出、无效 marker 或被篡改 sidecar 会被拒绝，而不是由子进程自动修复或清除。这样既保留证据，也避免后续重试静默回落到主工作区。自动任务仍通过既有恢复标记挂起到 cwd 迁移完成。

恢复后，launcher 在派发前继续执行目标就绪断言：验证恢复得到的会话 id 与请求身份一致、sidecar 未变、持久化的 worktree 路径解析为唯一规范根、且 bridge 的 effective cwd 位于该 worktree 内。既有审批模式校验读取恢复后的会话模式，并拒绝不兼容的本地工具追派。恢复时附加的追派客户端由既有清理路径释放。活跃目标的 warm attach 路径保持不变。

拒绝统一使用普通错误并附带可操作文案，且不会派发 prompt。worktree 失败说明会指出未重建检出、追派未发送到主工作区。带类型的恢复错误（归档、冲突、被替代、保留快照、缺少 marker、重置中断、准入冲突、worktree.root 无效、检出缺失、越界、工作区不匹配、迁移失败）会被映射为带下一步操作的清晰消息。该映射按稳定的错误 `name` 而非消息文本匹配：上游已将 worktree 完整性错误类型化，并把消息改写为内嵌会话 id 与安全路径，因此按 name 匹配能在这样的文案改写后仍保留可操作的追派拒绝消息。一条聚焦回归用例钉住按 name 的映射对改写后的消息仍成立。

并发去重来自正常恢复链路：requested-session-id 准入跟踪同 bridge 的待处理恢复，归档协调器与归档/取消归档串行化，worktree 归属锁串行化该检出上的严格恢复/重置/清理，bridge 合并同一会话的并发冷恢复。因此并发追派会收敛到同一个已恢复活跃会话，而不是分叉或重复 worktree。

## 风险与限制

- 严格 worktree 会话恢复失败后，bridge 中可能短暂残留一个已恢复的活跃条目；目标就绪断言仍会阻止 prompt 派发，但该条目可能短暂出现在会话列表中。
- 追派触发的恢复复用 daemon 恢复链路，但不接收客户端断开取消谓词；一旦开始，会运行至派发或拒绝完成。
- 无 `workspaceCwd` 的 legacy sidecar 保留正常恢复的免锁 legacy 行为；严格 sidecar 会校验记录的工作区与归属。
- 冷追派的记录 cwd 守护区分可读、确切不存在与不可读/无效三类证据：cwd sidecar 或 transcript 头不可读/无效时按 fail-closed 返回可操作拒绝；只有 cwd sidecar 与 transcript 都确切不存在（无 cwd 证据的 legacy 记录）才落到普通恢复。
- 未信任工作区或 `worktree.root` 无效仍保持 fail-closed。
- 本改动不热修补已安装 daemon，不改远端 daemon 协议，也不覆盖 PR 阶段 CI 跳过的 macOS/Windows 单机 job。
- 真实环境验证使用隔离 daemon 与本地 stub provider，不代表发布认证或外部 provider 验证。

## 验证与验收

验收标准：

- 冷本地 worktree 子会话在 sidecar 有效、检出存在、归属 marker 匹配且工作区受信任时，通过正常恢复链路恢复，并在原会话、原工作区、原 worktree 中派发追派，且 sidecar/marker 不变。
- 活跃 worktree 追派、审批模式校验、自我追派拒绝、consensus 权限策略、跨 daemon 调用方归属校验均不回归。
- 检出缺失、归属 marker 缺失/属他人、sidecar 指向受管根目录外、保留快照、被替代、已归档、sidecar 歧义、未信任工作区均在派发前拒绝并给出可操作消息；main 工作区不收到 prompt，且不重建 worktree。
- 恢复失败会清理已恢复会话/客户端并保留 sidecar；并发追派同一冷 worktree 会话会收敛到同一个恢复会话。
- 定向单测、相关套件、构建、类型检查、两轮干净自审与隔离真实 daemon 证据均在本地通过。

本地验证结果（2026-12-15）：

- S4 定向单测：`packages/cli/src/serve/create-sub-session.worktree-recovery.test.ts` 覆盖在原会话/原工作区/原 worktree 恢复冷会话、sidecar 与 marker 保持不变、检出缺失（不重建）、归属 marker 缺失/属他人、越出受管根目录、保留快照、被替代、已归档、未信任工作区、审批模式兼容性、sidecar 歧义以及恢复准入；`packages/cli/src/serve/server/session-restore.test.ts` 覆盖子进程 worktree 上下文恢复被抑制。
- 相关套件：7 个测试文件共 415 条用例通过（`create-sub-session.test.ts`、`create-sub-session.worktree-recovery.test.ts`、`create-sub-session.worktree.test.ts`、`create-sub-session.linked-followup.test.ts`、`server/session-restore.test.ts`、`routes/session-worktree-restore.test.ts`、`fast-path.test.ts`）。
- 类型检查：`packages/cli` 的 `npx tsc --noEmit` 与全仓 `npm run typecheck` 均通过；改动文件的 Prettier 与 ESLint 定向检查通过。
- 构建：整仓 `npm run build` 在宿主高负载下触达本地 600s 前台超时（已完成大部分包）；改动的 workspace 包（`web-shell`、`web-templates` 及 core 依赖）与 CLI 包分别单独构建，并用最终源码重建了 CLI `dist/`。
- 隔离真实 daemon 验证（`.qwen/e2e-tests/ss-s4-real-rig.ts`，隔离 `HOME`/`QWEN_HOME`/工作区 + 本地回环 fake OpenAI + 真实 CLI `serve`）：活跃追派在 worktree 内执行；冷追派恢复同一会话并在原 worktree 派发，转录 cwd 为原 worktree，sidecar 与 marker 哈希不变，主检出保持干净；marker 不匹配、保留快照、被替代、检出缺失均返回可操作拒绝消息，未向子模型派发被禁 prompt，也未重建 worktree；两个并发冷追派均返回 `202` 且 sessionId 相同，两条转录均记录 worktree cwd。最终脱敏证据副本保留在本地 `/tmp/ss-s4-evidence-aaxPnv/sanitized/`。
- 隔离真实 daemon 未覆盖：归档与未信任工作区的真实 daemon 分支（由单测/接线测试覆盖）、PR CI 跳过的 macOS/Windows 单机 job、目标为冷 worktree 的跨 daemon linked 追派、外部模型 provider。
