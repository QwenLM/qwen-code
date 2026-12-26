# 敏感改动的团队审批

[English](2026-12-13-review-teams.md) | [简体中文](2026-12-13-review-teams.zh-CN.md)

## 信任边界与启用方式

现有必需检查 `Approval gate` 排除作者和已知机器人后允许有写权限的用户审批。
机器账号也可能使用类似真人的登录名。维护者需要先整理两个仅含真人的组织团队，
包括所有嵌套团队，排除服务账号。PR 分支和作者都不能指定策略或团队名单。
受信工作流检出默认分支，读取仓库变量，现有 `CI_BOT_PAT` 只用于读取协作者权限
与团队成员。工作流令牌仍负责读取 PR 与发布提交状态。

不设置 `APPROVAL_GATE_TEAMS` 时沿用现有规则。启用前，确认令牌有权列出仓库
所属组织内两个团队的活跃成员，可能需要组织的 Members 读取权限。先与维护者核对名单，
再将此仓库变量设置为包含两个不同团队 slug 的 JSON 对象
`{"reviewers":"<reviewer-team>","maintainers":"<maintainer-team>"}`，替换两个占位符。
不根据登录名、仓库角色或 PR 提供的数据推测团队。

## 规则与失败处理

普通改动允许任一团队中拥有当前写权限的人审批。满足以下任意条件时，必须由维护者团队
中拥有写权限的人审批：

- 重命名前后、增删或编辑涉及 `.github/workflows/`（含发布和安全检查）、
  `.github/scripts/`、`.github/actions/`、`.github/CODEOWNERS` 或 `packages/core/src/`。
- 生产代码增删合计超过 500 行。排除文档、测试、生成文件和模式文件。
  重命名只要一端是生产代码就计入。缺少可靠行数时按敏感改动处理。
- 未解决的评审讨论中，首条评论来自指定机器人且标明 Critical，包括锚点已过期的讨论。
  检查可见的 `**[Critical]**` 前缀，或关闭归因时位于末尾的
  `<!-- qwen-review critical -->` 标记。贡献者引用同一标记不能升级审批。
  机器人由 `REVIEW_BOT_LOGIN` 指定，默认为 `qwen-code-review-bot`。
- 机器人在当前提交上最新发布的结构化评审记录列出仅存在于正文的 Critical，
  包括因 GitHub 返回 422 而移至正文的问题，以及缺少路径的 `(unknown)`。
  与占位符同名的真实文件带有 `k: 1`，按讨论串的解决状态判断。
  撤销评审不会删除其记录。当前提交尚无记录时，无论是新批准还是保留的批准，
  都检查先前差异相同的提交。若无法比较含有 Critical 的旧提交，需维护者审批。
  当前提交的新记录可以清除这些问题。
  记录被截断、无法解析，或缺少严重级别与路径字段时需维护者审批。
  普通评审文本不作为判断依据。

两档均需一次批准。现有作者排除、机器人排除、撤销、写权限、信号工作流保护、
文件列表完整性和无改动同步检查均保留。共享同一提交的每个未关闭 PR 分别检查。
读取策略前先发布待定状态。配置无效、团队不可读或评审证据不完整时不会放行。
合并组仍要求各 PR 已通过合入前检查。

启用策略后，指定机器人仅以评论形式提交评审也会触发重算。
若 GitHub 暂扣 fork 的信号，定时任务会补查。无权限的信号工作流只传递 PR 编号。
修改信号工作流本身仍需管理员合并。

仅修改团队、配置或讨论解决状态不会产生评审信号。完成这些变更后，
从默认分支手动触发现有 `Approval gate` 工作流，重算受影响的未关闭 PR。
回滚时移除变量并重新评估未关闭的 PR。本次启用流程不修改权限和规则集。

## 审计与验收

请在私密环境中执行以下只读审计。第一条命令统计有推送权限的直接协作者，
第二条列出近期更新的已合并 PR 样本中的合入者。分别核对直接与继承授权。
考虑调整角色前，请和负责人复核服务职责与发布权限。短期样本中没有合入记录
不能证明写权限多余。

```bash
gh api 'repos/QwenLM/qwen-code/collaborators?affiliation=direct&per_page=100' --paginate --slurp |
  jq 'add | map(select(.permissions.push)) | group_by(.role_name) | map({role: .[0].role_name, count: length})'
gh api graphql -f query='query { repository(owner:"QwenLM",name:"qwen-code") { pullRequests(states:MERGED,first:100,orderBy:{field:UPDATED_AT,direction:DESC}) { nodes { mergedBy { login } } } } }' \
  --jq '[.data.repository.pullRequests.nodes[].mergedBy.login | select(. != null)] | unique'
```

启用前用审批夹具覆盖 500/501 行边界、敏感路径重命名、机器人问题的解决与未解决状态、
保留的批准、团队名单缺失与接口失败。启用时对普通和敏感改动分别手动触发校验，
确认普通团队成员的一次批准只能放行前者，维护者团队成员的一次批准可以放行两者。
