# Inbox Agent 第一阶段：daemon 集成（V1-D）

[English](inbox-agent-phase1-v1-d.md) | [简体中文](inbox-agent-phase1-v1-d.zh-CN.md)

## 缺口与范围

[V1-A](inbox-agent-phase1-v1-a.zh-CN.md) 启动调度器时没有生产适配器。在 `daemon-agent.ts` 打开任务存储后，用 [V1-C](inbox-agent-phase1-v1-c.zh-CN.md) 实现 PR 归属、本地预览、刷新、快照、结果和目标校验。在私有审计文件旁使用 [V1-B](inbox-agent-phase1-v1-b.zh-CN.md)。显式测试适配器整组替换。不改 Web Shell、旧 API 或 autopilot。

## 时序与授权

先摄取再刷新；仅有当前阶段快照才调度。规划防抖 5 秒后才消耗读取额度：扫描在通知后仍可能补写旁路文件，导致样本失效并需等待 5 分钟限流窗口结束。每次唤醒先复查设置，再等待已有读取。修订变化、授权范围不可用、关闭模式或停机均使证据失效。采集通知和 5 秒定时检查覆盖撤权与移除。本地预览仅在评论观测足够新时接受省略的零线程数；远端规划仍要求完整分页。沿用默认看守检查和指定的无工具规划模型。不回退到主工作区。

## 限制与验收

普通 ACP 无法禁止 SessionStart 或强制逐轮约束。绝不提供创建、恢复或派发动作。`prompt-ledger.ts` 保留显式终态 `turnId`；`pr-evidence-runtime.ts` 不得从 `promptId` 推导。真实受限轮次的生产端仍待实现。测试两个 ID 不同及拒绝仅有提示 ID 的情形。过期决策在核验可见性与任务修订号后仍可重试、拒绝、延后、重定向或取消；可见的非终态任务可凭任务修订号取消（存在提案时还须匹配决策 ID）；只有批准要求当前配置修订。通过隔离 daemon HTTP、回环模型、夹具 `gh`、暂停及重启验证默认接线、取消和人工处置。无远端写入。
