# 严格模式的监视与修复

[English](strict-watch-ui.md) | [简体中文](strict-watch-ui.zh-CN.md)

## 问题与范围

Ask/Auto 决定自主程度，不决定质量。普通启动可以回退到提示词，普通审计通过不能证明真实验证通过。本切片只修改 Web Shell 和 SDK 类型，不实现 daemon 强制执行，也不改变监视与修复之外的 GitHub 状态。

## 契约与决策

- 在 `components/autofixPr` 独立保存 Strict 偏好（默认关）。仅 `GET /autofix-pr/fleet` 声明 `strictSupported: true` 才允许严格启动。整批固定选择。工作区会话启动 POST 仅开启时发送 `strict: true`。缺会话、传输不支持或请求被拒时绝不下发旧提示词。旧服务端也允许用户关闭已保存的选项。
- `daemon/workspace/types.ts` 从监视列表（含批量克隆列表）读取 `watches[].strict` 和 `headSha`，不依赖嵌套调度或本地偏好。`autofix-fleet-types.ts` 描述 `auditStates` 条目的 `strict`、`realEnv` 和 `real_verification`。服务端须在审计出现前就投影监视状态。
- 保留批准、CI 通过、评论解决、非草稿和可合并门槛。严格模式还要求严格审计 clean、`auditedHeadSha` 匹配且 `passed` 或有理由的 `not_applicable` 证据非空白。HEAD 未知、结果过期或其他状态均不可就绪。以文本显示阶段、阻塞和证据。前端不能验证证据真伪，也无法发现 daemon 尚未观察到的推送。

## 验收

验证单个及批量请求、偏好持久化和不支持的服务端。以通过用例为对照验证缺失、过期和失败结果；检查本地化标签及模拟 daemon 响应下的浏览器渲染。真实验证待 daemon 集成。
