# Event Inbox：GitHub PR 调度器

[English](inbox-pr-scheduler.md) | [简体中文](inbox-pr-scheduler.zh-CN.md)

## 问题与范围

仅靠规范化事件无法防止重启后的重复执行或过期结果发布。在 `packages/serve/src/inbox` 下，`github-pr-scheduler.ts` 负责调度，`github-pr-store.ts` 管理单写者私有账本。不接入 daemon，不调用 GitHub、执行模型或发布结果。

## 调度与权限

- 跨仓库共享 1–16 个并发槽，复核中和退出中的任务也占槽。按规范化仓库、PR 编号和动作串行。在保留的历史范围内，按键去重 delivery，同一开放周期内去重 head。
- A 运行时依次收到 B、C，仅 C 等待。A 保留槽位且不被主动中止，但立即失去 `isCurrent`，不能再更新会话。发布方必须在发布前检查所有权。
- 关闭时取消排队任务并立即通知所有活跃动作中止。仅权威重开通知可解除关闭标记，不能解除合并标记。`reopen` 不派发任务，也不清除 delivery。新推送仍须 `recheck` 返回 `current` 才能执行，复核异常阻止派发。

## 持久化与恢复

以 `0700` 创建目录，通过刷盘的 `0600` 临时文件原子替换账本。仅保存 `PrTaskFailure` 白名单错误码，不保存异常文本。拒绝无效或超限状态，写失败即停止。上限为 8 MiB、512 个任务、1024 个关闭标记、2048 条 delivery；历史淘汰会限制去重范围，不能替代权威复核。

每个键仅恢复最新可执行任务。中断任务更换任务 ID，旧会话仅交给 `recheck`。重启保留取消决定。恢复不保证外部副作用恰好发生一次。

## 验收

在 `packages/serve` 运行 `npm run test -- src/inbox/github-pr-scheduler.test.ts`。利用临时文件和可控执行器验证并发限制、A/B/C 所有权、关闭与重开复核、重启去重、权限、错误脱敏及拒绝损坏或不可写状态。
