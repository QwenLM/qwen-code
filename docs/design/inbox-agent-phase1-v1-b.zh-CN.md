# Inbox Agent 第一阶段：受限接纳（V1-B）

[English](inbox-agent-phase1-v1-b.md) | [简体中文](inbox-agent-phase1-v1-b.zh-CN.md)

## 边界

[S6](inbox-agent-phase1-s6.zh-CN.md) 预留决策，不预留会话。用项目外 daemon 私有持久目录接线 `restricted: createInboxRestrictedAdmission({ registry, stateDir })`。无公开路由或设置开关。现有运行时不支持这三个动作。归档仍由 S6 负责。

## 能力

`restricted-admission.ts` 只接受可信内部能力 `createThread`，用于继承模型的新普通线程。它须按 `POST /session` 全局预留指定 UUID，强制禁止 hooks、MCP、工具和提示，持久化有归属的转录，延迟提交前须立即再次调用 `assertCurrent`。不能安装普通 `spawnOrAttach`：ACP 启动初始化项目代码，包括 SessionStart。worktree 和模型覆盖需要独立保障。派发缺逐轮权限约束，仅恢复不启动轮次。两者均不能用提示 id 当轮次回执。在子进程落实限制并返回关联的真实轮次之前保持禁用。

## 持久化与验证

单本地 daemon。调用能力前排他占用 S6 UUID。交接点复查运行时和授权。要求唯一在线归属、普通隔离和落盘项目归属，再以回执原子替换占位。从指定转录回读 `session_source`（`inbox-agent` 和新生成的 `sourceId`），用该持久 id 作回执 id。绑定项目存储和准确请求，不存自由文本。永久保留占位。投递不明（包括发布前崩溃）交人工对账，绝不重放。禁止单独回滚或修改本地状态。

使用临时目录测试：拒绝普通桥、过期和跨项目目标，并发只提交一次，重启读取准确回执，拒绝不完整或损坏状态。夹具不证明 ACP 支持。
