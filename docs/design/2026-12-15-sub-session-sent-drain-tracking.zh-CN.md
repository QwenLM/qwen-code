# 子会话 sent drain 生命周期与跟踪状态（S1）

[English](2026-12-15-sub-session-sent-drain-tracking.md)

**状态：** 已在本地实现（S1 切片，尚未合并）。日期：2026-12-15。

## 问题

`create_sub_session` 以 `completion: "sent"` 派发时立即返回，由后台 drain
跟随子会话回合，以保持调用方并发名额、更新调用方任务列表，并在需要回报时
投递完成通知。原实现用一次 `awaitFirstTurn` 调用，把
`SENT_MODE_DRAIN_TIMEOUT_MS`（30 分钟）当作墙钟上限；到期后把
`stopReason: "timeout"` 按执行失败映射，不缓存结果，将记录结算为 `failed` +
`resultUnavailable: true`，释放并发名额，并向父会话投递失败完成通知。

这把“监听/观察超时”与“执行状态”混为一谈。线上实测中，7 条 `sent` 任务在
1800 秒时被标成 `failed` + `resultUnavailable`，而子会话回合仍在运行；7 条
都在 12–72 分钟后的下一次真实用户输入前产生了输出。名额提前释放还会让调用方
在第一条子会话仍在运行时突破并发上限，之后到达的结果也丢失在调用方跟踪记录与
完成通知之外。

## 范围

本设计只覆盖 S1 切片：`create-sub-session.ts` 中 `sent` drain 的生命周期与
跟踪状态，以及为暴露降级跟踪状态所需的最小可选契约字段和消费接线。

不在范围内（独立切片）：S2 转录/任务持久化与重启补投；S3 结构化交付摘要；
S4 向已有 worktree 会话安全恢复/追派；S5 有界排队与公平调度；S6 批次派发与
统一 worktree 基线；S7 Web Shell 机群总览；S8 更广的资源观测与执行/交付双
状态。S1、S2、S3 随 PR A 一起交付，上述切片名只表示职责边界，不是独立发布。
`first-turn` 工具返回的结果与 `stopReason`（包括自身等待超时的 `"timeout"`）保持
不变；但后台观察超时、事件流不完整或订阅失败时，任务结算为 `failed` 且
`lostContact: true`，最终状态保持未知，除非前台首回合等待已确认回合结果
或派发失败。

## 目标

- 区分观察超时与执行失败：观察不到进展不等于子会话执行失败。
- 回合仍活跃时继续跟踪、继续收集结果，并在执行真正结算前持有并发名额。
- 对真正未知的两类情况做有界处理：无进展、失联；不是简单调大超时。
- 等待权限或提问交互期间暂停预算。
- 取消与各终态路径只结算一次。
- 保留 first-turn 的返回结果与 `stopReason`、既有任务 `status` 联合类型，以及对
  不发送新可选字段的旧 daemon 的兼容性；仅因观察结束的 first-turn 任务使用
  `lostContact: true`。

## 设计

### 基于进展的 sent drain

`sent` 路径改用 `followSentTurn`，不再使用 `awaitFirstTurn`：

1. `sentModeDrainTimeoutMs`（默认 30 分钟）是**无进展预算**，不是总墙钟上限。
   该 prompt 的 `session_update` 活动（非后台来源）会重置预算。权限请求或提问
   挂起期间暂停预算，解除后继续计时，`waitingForInput` 反映该状态；等待时间
   不消耗预算。
2. 第一个静默窗口到期时只降级跟踪状态：
   - 运行中任务行写入 `trackingStatus: "no-progress"`，事件流订阅保持打开；
   - 向运维 stderr 输出一条停滞日志；
   - 对尚未开始 ACP 写入的排队追派仍中止派发，避免之后意外执行（其拒绝属于
     真实的派发/执行失败）；
   - 任务保持 `running`，不投递完成，不释放并发名额。
3. 连续第二个静默窗口（再一个 `sentModeDrainTimeoutMs`）到期后，以
   `failed` + `lostContact: true` 结算，作为真正卡死回合的有界无进展出口。
   在此之前出现任何进展都会清除 `"no-progress"` 并重新开始两个窗口。
4. 事件流在没有终态帧的情况下结束或抛错时，drain 写入
   `trackingStatus: "lost-contact"`，并从最后看到的数字事件 id 重新订阅，
   重试次数有界（`SENT_MODE_RECONNECT_DELAYS_MS`，默认两次立即重试）。每次
   订阅从保存的游标消费重放事件；出现新的数字事件 id 会重置重试预算；耗尽后
   以 `failed` + `lostContact: true` 结算。断流期间清除无进展/重连计时器，
   避免两类边界互相竞态。
5. 漏掉终态帧时，以 `sendPrompt` promise 作为执行完成依据：拒绝即执行失败
   （`failed`，完成通知保留错误文本）；成功解决则启动短宽限计时器
   （`SENT_MODE_TURN_SETTLE_GRACE_MS`，默认 100 ms）等待终态帧，若仍未来到
   则按 promise 的 `stopReason` 与已累计文本结算。
6. 取消（`stop()`、远端调用方断开，或回合以 `cancelled` 结束）只结算一次
   `cancelled` 并清除跟踪状态。本地关闭或远端断开不发送完成通知的既有规则
   保持不变。

drain 内的单一 `settled` 闩锁与 `OutgoingReport.settled` 既有的仅运行态守卫，
保证所有路径上记录结算、结果缓存、名额释放和通知投递最多发生一次。并发名额
只在结算后释放；跨工作区远端目标仍像以前一样在等待完成确认前释放自己的名额，
源端待完成通知额度则在投递解决前保持有界。

### 跟踪状态契约与消费端

`OutgoingSubSessionTask` 与 TypeScript SDK 的
`DaemonSessionSubSessionTaskStatus` 新增可选字段 `trackingStatus`：

- `"no-progress"`：在 drain 预算内没有回合活动，但执行可能仍在运行；
- `"lost-contact"`：事件流断开，drain 正在有界重试或已耗尽重试。

该字段只在任务行处于 `running` 且跟踪降级时出现；跟踪健康时省略，结算时由
`settled` 删除。旧 daemon 不发送该字段，消费方按正常状态处理。daemon 任务路由
原样展开任务字段，因此无需扩展 wire 协议即可到达 Web Shell 快照。最小消费
接线：

- `queryOutgoing` 在任务快照中返回该字段（元数据展开）；core 的
  `wait_sub_sessions` 显示行在该任务行后追加 `(trackingStatus)`，JSON 载荷不变；
- Web Shell composer 任务分组合并同一 session/workspace 的重复发送时，除既有
  等待合并外，按 `"lost-contact"` 优先于 `"no-progress"` 优先于缺省合并跟踪
  状态；
- Web Shell 子会话机群行将其暴露为 `data-tracking-status`，既有状态桶不变。

### 兼容性与风险

- `first-turn` 仍走 `awaitFirstTurn`，自身超时仍返回 `stopReason: "timeout"`；
  但观察超时、事件流不完整或订阅失败会将任务结算为 `failed` 且
  `lostContact: true`，除非前台首回合等待已确认回合结果或派发失败。
- 不引入新的任务 `status` 值；最终结果未知沿用既有 `lostContact` 标志。
- daemon-link 启动流在首回合观察提前结束或 sent drain 失联时，于 `settled`
  事件增加可选 `lostContact` 字段，缺省时保持旧行为；链式目标仍靠既有
  keepalive 将流保持到 drain 结算。
- 真正卡死的回合由双窗口无进展出口兜底；持续有进展的长回合会无限重置预算，
  对应实测的误判场景。无进展与重连时间可通过 launcher 选项覆盖，用于短时钟测试。

## 验证

- 隔离短时钟复现脚本（进程内假 bridge、`sentModeDrainTimeoutMs: 30`、隔离
  `HOME`/`QWEN_HOME`）：基线臂在首个回合仍活跃时把任务标为 `failed` +
  `resultUnavailable` 并在 cap=1 下接受第二次派发；修复臂保持 `running` +
  `trackingStatus: "no-progress"`，拒绝第二次派发，随后收集迟到输出并带结果
  完成。证据位于 `.qwen/e2e-tests/ss-s1-evidence/`（`base-before-fix.log`、
  `after-fix.log`）。
- 新增单测 `packages/cli/src/serve/create-sub-session.sent-drain.test.ts`
  （10 例全过）覆盖：预算后仍跟踪并收集迟到结果；进展重置预算；有界无进展
  结算（`lostContact` 一次、释放名额）；等待交互跨多个预算暂停；带游标重放
  的有界重连；重连耗尽仅结算一次；执行 promise 拒绝与解决兜底；回合取消与
  stop 取消仅结算一次。
- 既有 launcher、linked-daemon、查询、core 查询工具、SDK 与 Web Shell
  composer/panel 套件覆盖兼容性与消费接线：8 个 `create-sub-session*.test.ts`
  文件合并运行时 274/275 通过；唯一失败是既有的本地 HTTP
  `linked-followup-task-id` 用例在并发负载下超过 1 秒 `waitFor` 后在关闭服务
  时出现 ECONNRESET，单独运行 2/2 通过。Core 查询测试 40/40 通过，Web Shell
  composer 测试 36/36 通过。全量 `npm run build` 与 `npm run typecheck` 通过；
  最终仅注释/测试改动后 CLI workspace build 与 SDK typecheck 也通过。

## 验收标准

- 监听/无进展超时本身绝不会把运行中的执行标为 `failed` 或释放其并发名额。
- 执行仍活跃时，迟到输出仍会被收集，正常完成（及适用时的单次通知）仍会投递。
- 无进展与失联路径有界，并以 `failed` + `lostContact: true` 结算一次。
- 等待交互期间预算暂停，且上报 `waitingForInput`。
- 取消与终态事件只结算一次任务。
- `first-turn`、既有状态，以及不发送 `trackingStatus` 的旧 daemon 仍正常工作。
