# 经 Qwen Triage 路由 PR 生命周期自动化

[English](2026-12-04-pr-lifecycle-automation.md) | [简体中文](2026-12-04-pr-lifecycle-automation.zh-CN.md)

## 问题

仓库的 Actions 事件策略允许 Qwen Triage 接收 `pull_request_target`。其余订阅该事件的七个 workflow 在创建 job 前就会失败。Approval gate 仍可响应评审和手动重算，但 PR 有新提交时无法自动更新。 [Issue #19131](https://github.com/QwenLM/qwen-code/issues/19131)

## 设计

Qwen Triage 在默认分支接收 GitHub PR 事件，并调用同一提交中的复用 workflow。GitHub 将原始事件上下文传给被调用的 workflow，其中包括 PR 编号、head SHA、发送者及推送前后的 SHA。入口只向各 workflow 路由其需要的 PR 动作。

| PR 动作 | Workflow |
| --- | --- |
| 打开、同步、重开、标记为可评审 | Approval gate、owner 指派 |
| 打开、编辑、重开、同步 | 自报标签 |
| 同步 | Force-push 提醒 |
| 打开、同步、重开、标记为可评审、请求评审机器人、关闭 | 自动评审及评审取消 |
| 关闭 | 验证取消及历史素材清理 |

审批检查独立于 triage 和深度验证。来自生命周期、评审及手动入口的更新在同一 PR 的 job 并发组内串行执行。现有逻辑读取实时 head 和评审状态，再发布必需的 `Approval gate` 状态。评审调用保留独立的 PR 队列。请求评审机器人走自己的并发组，关闭 PR 会取消其生命周期评审。AutoFix 同时探测 Qwen Triage 中被调用的评审 job 和独立评审检查。

## 信任边界

Actions 事件策略和 main 分支规则集继续生效。特权 job 沿用原有 runner 和令牌权限，生命周期调用只接收所需的具名密钥。入口直接传递 GitHub 的事件上下文，不接收 PR workflow 的制品或调度载荷。Approval gate 检出默认分支。评审沿用现有的 fork 预检、runner 路由和发布门控。清理使用原始关闭事件，验证取消流程会排除自身运行。

## 验收

- 同仓和 fork PR 在打开或同步时都能在当前 head 获得 `Approval gate` 状态。当前 head 收到合格批准后检查通过，新 head 在获批前显示待审批。
- 手动重算、评审触发的重算和合并队列处理正常。
- 编辑 PR 会刷新自报标签，推送会触发 force-push 判断。评审请求及关闭路径保留原有动作筛选。关闭 PR 只取消该 PR 尚未完成的评审和验证，并清理其历史素材分支。
- Hosted 验收需要迁移后的 workflow 定义进入默认分支。合并前的 CI 可以检查 workflow 契约，仓库事件策略能否按新定义路由需在合并后验证。
