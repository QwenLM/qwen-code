# Agent 团队重启恢复

[English](2026-12-17-agent-team-restart-restore.md) | [简体中文](2026-12-17-agent-team-restart-restore.zh-CN.md)

## 问题陈述

ACP 子进程是短命的：宿主重载或恢复 session 时，子进程重启，跑在它里面的每个
teammate 都会消失。团队文件仍留在磁盘上，但没有任何东西把它重新绑定到新进程，
于是 session 同时观察到三种故障。

- `task_list` 回答「No active team」，尽管 leader 仍然拥有这个团队。
- 未读的 teammate 报告留在 leader 收件箱里，没有消费者。
- `team_create <name>` 以 `unread-mail` 拒绝，团队名被卡住，只能手工删除目录。

## 当前状态

`team_create` 把 `leadSessionId`、`leadAgentId`、`leadPid`、`members` 与
`createdAt` 持久化到 `~/.qwen/teams/<name>/config.json`。只有 ACP 入口可能重新
绑定该文件，而在本设计之前它们并没有走这条路。所有权仅凭 `leadPid` 判定，因此
被复用的 PID 会让一个无关进程看起来像上一任 leader。

## 目标

- 在 ACP 子进程重启后恢复 leader 对持久化团队的所有权。
- 让未读的 teammate 报告仍能投递给新的 manager。
- 释放由随旧进程死去的 teammate 持有的进行中任务。
- 拒绝接管另一个存活进程仍在带领的团队。
- 让旧团队文件无需迁移步骤即可继续使用。

## 范围边界

- 只做 leader 侧恢复。不复活 teammate：它们跑在已死进程里，没有可恢复状态。
- TUI 与 headless 生命周期保持既有行为。
- 不做跨机器或跨用户恢复；所有权按全局 Qwen 目录划分。
- teammate 工具审批桥接属于投递路径，不在本设计内。

## 提议方案

`reattachTeamForSession(config)` 由 ACP load/resume 入口调用，凡是不该动作时
一律返回 `null`。

1. **候选扫描** —— 读取每个团队文件，保留满足以下条件的那一个：`leadSessionId`
   等于当前 session id、`name` 与其目录一致、`leadAgentId` 是字符串、`members`
   是数组、`leadPid` 是正数。若有多个匹配，取 `createdAt` 最大者；缺失或非有限的
   `createdAt` 记为 `0`。
2. **名称锁** —— `tryAcquireTeamOwnershipLock(teamName)` 用 `proper-lockfile`
   获取 `~/.qwen/team-locks/<teamName>`：`retries: 0`、`stale: 5000`，并带一个
   会中止控制器的 `onCompromised` 处理器。已被锁定的名称直接返回 `null`，不等待。
3. **字节一致性重读** —— 在锁内重读 `config.json`，与扫描时检查过的字节比较。
   任何差异都意味着另一个写入者赢了，返回 `null`。
4. **所有权判定** —— 当 `leadPid` 不等于当前 pid 且
   `isSameProcess(leadPid, leadProcStart)` 仍成立时，返回 `owned_elsewhere`。
5. **清理** —— 对每个成员用 `unassignTeammateTasks(teamName, agentId ?? name)`
   释放任务，并用 `clearInbox` 清空其收件箱，跳过尚未 sanitize 的名字。每一步都
   检查中止信号，且成员列表会一直留在磁盘上直到所有步骤成功，以便后续重试。
6. **第二次字节一致性重读** —— 清理包含多次 await，因此写盘前再比较一次文件字节。
7. **原子改写** —— 通过 `atomicWriteJSON` 写入 `leadPid: process.pid`、
   `leadProcStart: readProcStartToken(process.pid)` 与 `members: []`。leader
   收件箱不受影响，未读报告得以保留。
8. **启动 manager** —— 构造 `TeamManager`，调用
   `startRecoveredLeaderInboxPolling()` 并发布到 config 上。

## 设计决策与理由

- **用字节一致性重读而非版本号字段。** 两次重读包住多次 await 的清理过程，无需
  新增一个所有写入者都要维护的 schema 字段。任何外部改写都会被检测到，包括把内容
  改回相同逻辑值的改写。
- **在 `leadPid` 旁持久化 `leadProcStart`。** `readProcStartToken` 读取
  `/proc/<pid>/stat` 第 22 个字段并与 boot id 组合，因此被复用的 PID 无法冒充
  上一任 leader。
- **对旧文件保守降级。** `isSameProcess(pid, null)` 退化为存活检查，因此缺少
  `leadProcStart` 的文件仍可能被判为 `owned_elsewhere` 而拒绝。拒绝是可恢复的，
  抢走一个存活团队的所有权不是。
- **清理成功前保留 roster。** 释放任务与清空收件箱可能中途失败。先写
  `members: []` 会毁掉唯一记录「还有哪些需要释放」的地方。
- **按 `agentId ?? name` 释放。** 旧版本写出的 roster 可能缺少 `agentId`；回退到
  名字可让后续 reattach 继续工作。
- **只清理已 sanitize 的收件箱名。** 触碰文件系统前必须满足
  `sanitizeName(member.name) === member.name`，因此构造的 roster 无法越出团队目录。
- **永不重试锁。** `retries: 0` 让 session load 保持快速；被别的进程持有的团队
  会被报告，而不是被等待。

## 约束

- `proper-lockfile` 语义：锁是建议性的，并在 5s stale 窗口后过期。
- `readProcStartToken` 在非 Linux 以及 `/proc` 不可用时返回 `null`，这会在这些
  平台上关闭 PID 复用防护。
- `packages/core/src/**` 属于维护者把关区域。

## 风险

- **非 Linux 平台失去 PID 复用防护。** macOS 或 Windows 上被复用的 PID 会被当作
  上一任 leader，于是团队被判为 `owned_elsewhere` 而非重新接管。
- **清理耗时超过 stale 窗口。** 慢文件系统可能超过 5s 锁期；第二次字节一致性重读
  与中止信号是剩余保护。
- **恢复团队的过期报告通知。** `onExpired` 调用 `sendMessage`，它通过
  `teamFile.members` 解析接收者，而恢复后的团队写入 `members: []`。通知会抛错，
  `fireAndForget` 只记录日志，发送方永远收不到。这是已知缺口，本设计不修复。

## 验证计划

- `reattach-team.test.ts` 单测：字节一致性中止、锁拒绝、PID 复用、清理失败保留
  roster、缺少 `leadProcStart` 的旧文件、缺少 `agentId` 的成员、未 sanitize 的名字。
- 集成：ACP load 与 resume 入口能走到 reattach 路径。
- 变异取证：逐个还原关键守卫，确认对应测试转红，再还原并确认转绿。

## 验收标准

- ACP 子进程重启后，`task_list` 报告恢复出的团队。
- 未读的 teammate 报告通过新的 manager 到达 leader。
- 由另一个存活进程带领的团队绝不被接管。
- 缺少 `leadProcStart` 的旧团队文件不抛错。
- 并发 `team_create` 回收无法产生双 leader。

## 开放问题

- 恢复团队的过期报告通知是否应改用 `writeMessage` 直接写入邮箱，而非 `sendMessage`？
- `/clear` 是否应在切换 id 之前持久化轮换后的 `leadSessionId`，使崩溃不会让团队
  绑定到被废弃的 session？
