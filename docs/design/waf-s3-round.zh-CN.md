# Watch and Fix S3：首轮和待处理信号

[English](waf-s3-round.md) | [简体中文](waf-s3-round.zh-CN.md)

## 问题与范围

启动回执只证明提示已入队，不证明注册。十秒点击去重挡不住三小时修复。内置技能记录代际后先修复才创建 cron。中央观察是可选项，S3 不启用它。

## 设计

- `autofix-pr-session-start.ts` 通过 `server.ts` 与中央驱动共享 `autofix-concurrency-gate.ts`。在归档和运行时代际守卫内同步占位。相同启动返回在途回执；归属或参数冲突、满载或暂停则拒绝，不把可能过期的用户命令排入后台。即使并发名额超时，也保留 PR 互斥直到桥接回合结束。不打断人工回合。
- 键为规范化的 host/owner/repo#number，归属为 workspaceId/sessionId。在同步准入前读取 S1 持久归属。原生代际排除中央和旧调度投递。非原生看守通过可选的 `registeredOwner(prKey)` 查询限制中央投递，仅在调度器、归属与代际（`watch.task`，不是 cron id）均匹配时允许。唤醒前及 `pr-watch-deps.ts` 异步预取后复查，忙会话延后处理。缺 S1 时仅走原技能调度，不新增存储或宣称注册。持久化归 S1，恢复归 S2，SDK/UI 独立。
- 确认后，内置技能先调度并检查归属再首修，恢复同理。保留 Ask/Auto 与一次性规则。后台修复标记有效时 CLI 游标已冻结；`snapshot.ts` 首次定时采样对比准备时的 HEAD。
- `autofix-central-driver.ts` 忙时保留已有 pending，下次排空时按最新 HEAD 合并未处理键，只在回合成功结束后确认该批次。`session-prompt-admission.ts` 释放失败和取消的修复回执，以供重试。不增加计时器或第二个派发器。

## 验证和限制

保持提示跨越超时，跨路由重复启动，失败或取消后重试。注入多个变化与新 HEAD，要求只补一轮且不重放。检查首次探测和技能顺序。不操作真实 GitHub。运行时租约不跨重启；脱离回合的修复依赖已有尝试标记。S1 集成需提供权威归属并排除竞争调度路径。
