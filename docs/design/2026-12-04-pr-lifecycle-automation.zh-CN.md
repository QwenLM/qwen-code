# 经 Qwen Triage 路由 PR 生命周期自动化

[English](2026-12-04-pr-lifecycle-automation.md) | [简体中文](2026-12-04-pr-lifecycle-automation.zh-CN.md)

## 问题

仓库的 Actions 事件策略允许 Qwen Triage 接收 `pull_request_target`。其余订阅该事件的七个 workflow 在创建 job 前就会失败。Approval gate 仍可响应评审和手动重算，但 PR 有新提交时无法自动更新。 [Issue #19131](https://github.com/QwenLM/qwen-code/issues/19131)

## 设计

Qwen Triage 在默认分支接收 GitHub PR 事件，并调用同一提交中的复用 workflow。GitHub 将原始事件上下文传给被调用的 workflow，其中包括 PR 编号、head SHA、发送者及推送前后的 SHA。入口只向各 workflow 路由其需要的 PR 动作。

| PR 动作                                              | Workflow                  |
| ---------------------------------------------------- | ------------------------- |
| 打开、同步、重开、标记为可评审                       | Approval gate、owner 指派 |
| 打开、编辑、重开、同步                               | 自报标签                  |
| 同步                                                 | Force-push 提醒           |
| 打开、同步、重开、标记为可评审、请求评审机器人、关闭 | 自动评审及评审取消        |
| 关闭                                                 | 验证取消及历史素材清理    |

审批检查独立于 triage 和深度验证。来自生命周期、评审及手动入口的更新在同一 PR 的 job 并发组内串行执行。现有逻辑读取实时 head 和评审状态，再发布必需的 `Approval gate` 状态。评审调用保留独立的 PR 队列。请求评审机器人走自己的并发组，关闭 PR 会取消其生命周期评审。AutoFix 同时探测 Qwen Triage 中被调用的评审 job 和独立评审检查。

## 信任边界

Actions 事件策略和 main 分支规则集继续生效。特权 job 保留原有令牌权限，生命周期调用只接收所需的具名密钥。Approval gate 及其评审信号现改在维护者提供的 ECS 池上运行，受 `MAINTAINER_ECS_RUNNER_DISABLED` 开关控制（回落 hosted）。持有凭据的 gate 采用与其他池上持有凭据的 job 相同的工作区/git 重置和固定 `gh` 配置；信号则保持无权限的 echo 步骤、无 checkout，因此无需这些加固。入口直接传递 GitHub 的事件上下文，不接收 PR workflow 的制品或调度载荷。Approval gate 检出默认分支。评审沿用现有的 fork 预检、runner 路由和发布门控。清理使用原始关闭事件，验证取消流程会排除自身运行。

### Triage 授权

自动 triage 接受同仓 PR，或在 `opened` / `ready_for_review` 时通过预检的 fork PR。在 `synchronize` / `reopened` 时，fork 预检仅对非 draft、作者本人拥有的个人 `User` fork 且 `author_association` 为 `OWNER`/`MEMBER`/`COLLABORATOR` 的候选 PR 运行（且 `QWEN_VERIFY_ON_PUSH_DISABLED != 'true'`），并且 `authorize` 仅在 `precheck-pr` 通过 API 确认 `verified_write_permission == 'true'` 时放行这些事件；外部 fork 推送会同时跳过预检与授权。自动验证接受同仓 PR 以及写权限维护者本人拥有的个人 `User` fork PR（要求 PR 作者与事件发送者均具备写权限，在授权时记录 `verify_head_oid`，执行期复核实时 fork 归属，若排队期间 fork head 发生移动则降级为 `external` 控制集）。

`/triage` 评论按评论者权限判断。`/tmux` 评论和 `tmux_pr` 调度按 PR 作者权限判断，因为 job 会执行该作者的代码。`/verify` 评论同时检查申请计算资源的评论者和代码执行涉及的 PR 作者。普通 issue triage 和只传 triage 编号的手动调度无需经过 agent 授权 job。

授权 job 读取事件元数据，使用固定的 GitHub 主机和独立的 CLI 配置目录调用 API。它不会运行 agent 或仓库代码。同仓 PR、预检已确认作者有写权限的 fork PR，以及评论和手动调度事件使用 ECS。其他 fork PR 使用 GitHub 托管 runner。授权 job 在得到自身权限检查结果之前就已选定 runner，下游 triage、tmux 和 verify job 再根据结果选用对应的控制措施。

### 运行操作

生命周期 job 共用一次 Qwen Triage run。取消或重跑整个 run 会影响其中其他 job。PR 关闭时，清理流程仍会整次取消该 PR 上含有未完成验证 job 的 run。发布 job 使用各自的制品名称和 job 输出。共用 run ID 后，这些名称位于同一个 run 的制品命名空间。

## 验收

- 同仓和 fork PR 在打开或同步时都能在当前 head 获得 `Approval gate` 状态。当前 head 收到合格批准后检查通过，新 head 在获批前显示待审批。
- 手动重算、评审触发的重算和合并队列处理正常。
- 编辑 PR 会刷新自报标签，推送会触发 force-push 判断。评审请求及关闭路径保留原有动作筛选。关闭 PR 会取消尚未完成的评审和含有未完成验证的 run，并清理该 PR 的历史素材分支。其他 PR 的 run 继续运行。
- Hosted 验收需要迁移后的 workflow 定义进入默认分支。合并前的 CI 可以检查 workflow 契约，仓库事件策略能否按新定义路由需在合并后验证。
