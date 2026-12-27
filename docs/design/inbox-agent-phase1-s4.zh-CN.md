# Inbox Agent 第一阶段：会话生命周期（S4）

[English](inbox-agent-phase1-s4.md) | [简体中文](inbox-agent-phase1-s4.zh-CN.md)

## 边界

[第一阶段](inbox-agent-phase1.zh-CN.md) 需要唯一开发会话，而非仅发出通知的会话。`serve/inbox/runtime-adapter.ts` 给 `session-lifecycle.ts` 提供运行时证据。不改路由或执行器，不投递提示、不启动 daemon。推荐不代表授权。

## 解析

要求获授权、当前、可信、公开的运行时，且 origin 和 PR 编号匹配。合并当前项目活跃 PR sidecar 和在线绑定。归属不明确、看守未知、PR 或目标有 Watch/Autofix、在线状态不安全均拒绝。不回退主工作区、评审或验证会话。只有显式指定的活跃磁盘会话可恢复，之后复核在线归属。已有 Case 绑定优先于再次创建。`new_per_case` 不绕过忙碌的原会话。

## 接纳与恢复

S6 须持有共享锁，在接纳时复核批准、修订、提交、预算与权限。S3 须按工作区和 Case 原子预留唯一意图（含决策和指定 UUID），创建后持久化精确绑定。只有首次预留可创建。结果不确定时保留意图交人对账，绝不重试启动。派发须独立决策。

`POST /session` 处理 UUID 预留、独立线程、worktree 标记和 sidecar。不得直接改用 bridge 启动。`restoreSessionCore` 恢复历史但不能证明工具策略受限。worktree 隔离及 HTTP 成功均不证明授权或持久接纳。创建与恢复须注入有持久回执的受限操作，默认不安装。绑定前核验运行时、指定身份和隔离。归档资格要求持久 Agent 绑定、验收完成、空闲、冷却结束且所有引用均未被执行器撤销抑制。实际归档由 S6 持 Autopilot 共用锁执行。

## 验收

隔离测试须拒绝跨项目路由、重复或不确定创建、过期归属、证据缺失、提前归档及撤销反弹。自动化启用前由 V1 证明真实受限接纳、重启对账和锁共享。
