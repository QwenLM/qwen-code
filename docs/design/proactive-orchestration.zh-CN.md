# 主动委派

[English](proactive-orchestration.md) | [简体中文](proactive-orchestration.zh-CN.md)

## 问题与范围

此前延迟工具目录仅列出 `create_sub_session` 名称、没有说明适用时机，`agent` 摘要也偏重用户显式请求。即便补充了泛化的并行提示，真实模型对照也显示模型常退回并行写文件或手动 `git worktree add`，而不主动使用持久子会话。目标是在运行时确实支持的前提下，让模型无需关键词就主动使用持久子会话和堆叠 worktree，同时不改变权限或工具默认值、不引入新调度器、也不授予发布权限。

## 决策

- **按能力门控的系统提示（`core/prompts.ts`、`core/client.ts`、`config/config.ts`、`cli/.../Session.ts`）**：
  - 在会话提示表面追踪 `localSubSessionReachable`：仅当绑定了本地 Daemon 子会话 spawner，且 `create_sub_session` 已直接声明或在 Direct 模式下经延迟工具桥可达时才为 `true`（Code Mode 由独立引导分支提前返回、保持不变）。由于 `registerCreateSubSessionTool` 运行在 `startChat` 之后，会在 `setTools()` 之后（含 `deferSetTools: true` 时在 `acpAgent.ts` 合并 `setTools()` 之后）依次刷新启动提醒和系统指令，确保首条模型请求即生效。
  - 在本地工具可达的主会话中，Daemon 在新建、加载或恢复子会话时，用所属工作区的嵌套规则检查父会话链。达到上限或无法确认层级时，通过 ACP 私有元数据停用进一步的持久委派建议。如果仍可使用临时智能体，则保留通用并行提示。派发时仍独立检查嵌套深度。
  - 允许继续委派时，独立功能、修复和 PR 优先使用 `create_sub_session`，小任务、紧耦合或明确要求独自完成的工作留在本地。Git 项目优先使用 `isolation: "worktree"`，有依赖的改动先验证上游提交再使用 `baseSessionId` 或 `baseRef`。独立会话（standalone）仅推荐普通本地委派，省去 worktree 和堆叠参数。
  - 开启聊天记录时，独立异步工作使用 `completion: "sent"` 与 `notifyOnCompletion: true`。关闭聊天记录时，推荐 `completion: "first-turn"` 直接接收结果。
  - 当 `localSubSessionReachable` 为 `false`（普通 CLI、Managed Hosted 跨 Workspace 会话、工具被禁用或未桥接）时，仅在存在其他可达委派能力时回退为精简通用单行提示，绝不提及 Daemon 专属参数（`isolation: "worktree"`、`notifyOnCompletion`、`baseSessionId`、`baseRef`）。非主会话两段均不注入。
- **工具描述（`tools/agent/agent.ts`、`tools/create-sub-session.ts`）**：
  - 更新 `agent` 首行，覆盖边界清晰的独立任务、并行检查与评审。
  - 为 `create_sub_session` 开启 `alwaysListsWhenToUse`，目录首行不超过 160 个字符。首行和完整描述遵守与系统提示相同的限制。保留一 PR 一负责人、基于已验证提交堆叠及未授权不得发布等适用约束。
- **非目标**：不改动 Managed Hosted 工具声明（`hosted-session-delegation.ts`）、Code Mode、权限模型、工具参数默认值、PR 绑定，也不涉及 `packages/qwen/src/acp/daemon-sub-sessions.ts`（暂不支持 `notifyOnCompletion` 的平行 harness 入口）。

## 验证

- 对比默认深度、两层嵌套、独立会话和关闭聊天记录时的首条系统提示、延迟目录与完整工具描述。确认允许的委派能返回结果，强制发出的不支持请求仍会被拒绝。
- 单元测试覆盖系统提示能力门控（Daemon、Hosted/普通 CLI、禁用与非主会话，且原样保留既有提示长度回归断言）、`LlmClient` 的 spawner/桥接判断与刷新、`registerCreateSubSessionTool` 的系统指令刷新以及 `create_sub_session` 目录字数预算。
- 隔离打包探针校验首条模型请求：Headless 仅收到通用单行策略与 `agent` 目录行；Daemon（`qwen serve`）收到显式 Daemon 编排规则与 `create_sub_session` 目录行。
- 在一次性隔离 Git 夹具上开展真实模型 A/D 对照（输入不含并行/子会话关键词），比较原始基线（A）与显式优先级（D），并运行真实 `qwen serve` 全链路端到端验证，核实实际 worktree 创建、上游提交祖先链、独立测试、本地提交、完成通知和父会话收敛。
