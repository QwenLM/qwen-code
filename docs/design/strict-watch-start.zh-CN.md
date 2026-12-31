# Watch and Fix 严格模式启动

[English](strict-watch-start.md) | [简体中文](strict-watch-start.zh-CN.md)

## 问题与范围

监视可请求自主执行或启动审计，但两者都不要求真实环境证据。验证策略应独立于 Ask/Auto 持久化。不改变权限、唤醒、中央驱动、其他路由、Web Shell 或 SDK。

## 契约

- `autofix-pr-session-start.ts` 中两个会话启动 POST 路由接受 `strict?: boolean`，仅 `true` 在指令分隔符前追加 `--strict`。受理只表示技能提示入队，不代表 prepare 已完成。
- 内置技能把标志交给 `autofix_pr` 的 prepare。CLI `prepare` 将 `AutofixPrState.strict` 与自主执行位并列保存于顶层，而非可替换的调度项内。恢复、接管和重建工作树时省略参数会保留原值。新普通监视省略该字段，无需迁移或新增授权。
- `prepare`、同步和异步 status 的监视条目、`round-begin` 的监视摘要返回已启用的标志。`schedule` 与 `--again` 将其带入 tick 提示。缺失代表普通验证，不代表允许跳过确认。
- 严格修复轮处理可信评论、失败 CI 与冲突，对整个 PR 反复盲审和对抗审计，再运行真实边界验证。修复后重新循环；缺少证据不得标记已验证。适用时执行 A/B 和变异检查。

## 限制与验收

独立后置审计需要具备相应能力的 daemon 开启 `serve.autofixPr.centralDriver` 和 `serve.autofixPr.audit.enabled`，并由独立驱动切片接入。本切片不启用该能力，也不认证任何 head。验证 POST 的真、假、非法值，CLI 与工具透传、旧状态、两种检出方式、恢复后的 tick 及授权门不变。启动部分无待决问题。
