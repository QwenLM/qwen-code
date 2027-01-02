# 收件箱 PR 离线评审

[English](inbox-pr-review.md) | [简体中文](inbox-pr-review.zh-CN.md)

## 边界

调度器和 Docker 租约目前相互独立。`createGitHubPrExecutor` 只在新建私有会话中运行 `review`，不支持 `verify-pr`、宿主执行或发布。要求仓库映射唯一、工作区代次活跃且可信、来源匹配、头提交固定且 Flash 模型已确认。派发前记录会话，跨异步步骤复核策略。

重启期间推进策略版本可能替换代次包装对象。派发、回执归属与证据读取仍须复核实时授权，但应固定代次 ID、未关闭的 guard、运行时和桥接实例，不以包装对象引用判断换代。评审回合、失败生成的 teardown、取消等待和会话关闭均须有有限期限，避免卡死的代理长期占用租约。必须直接读取配置的 origin URL，防止 `url.<base>.insteadOf` 改写绕过来源校验。

## 证据与验收

输出绑定单个 prompt ID。`end_turn` 或不完整的事件流均不能证明成功。租约向 `verifyAction` 提供固定的基线、头提交、零上下文补丁及原始字节 `patchSha256`；调用方须在此使用 `checkReview` 并回显该固定补丁哈希。要求唯一的严格 JSON 报告、结论一致、问题位于变更后的行。保留原文和 SHA-256。使用本地夹具测试拒绝、取消、预算错误和释放。实时 PR 核对及接线由调用方负责；不改 daemon、路由或 UI。
