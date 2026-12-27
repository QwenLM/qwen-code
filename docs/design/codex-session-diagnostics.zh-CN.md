# Qwen 会话中的 Codex 诊断

[English](codex-session-diagnostics.md) | [简体中文](codex-session-diagnostics.zh-CN.md)

## 问题与范围

现有主机探测缓存的是程序可用性，不能证明 Codex 可以连接，原始输出也可能包含私密数据。Qwen 仍为主 Agent。不改变协作、提及、执行或主机可用性语义。

## 设计

- Serve 在 capabilities 中为符合条件的工作区声明 `codexDiagnostics`，不启动程序。Web Shell 设置 → Daemon 使用所选工作区 ID，切换工作区时重置结果。
- 仅显式测试发送 `POST /workspaces/:workspace/codex/diagnostics`。要求本机主监听器上的严格操作员权限、可信且活跃的本地 runtime 和 `first-responder` 策略。排除沙箱及托管部署。启动第二个进程前重新检查资格。浏览器不能指定程序或环境。
- 在所选环境中复用 `program-probe.ts` 的 `QWEN_AGENT_CODEX_PATH`、PATH 和最低版本判断。仅探测 Codex，重试时刷新。版本无法识别仍允许握手。只返回固定状态和规范化数字版本。
- 限时执行 `codex app-server --listen stdio://`，依次发送 `initialize`、`initialized` 和 `refreshToken: false` 的 `account/read`。仅明确无账号且需要认证时判为未登录。未知账号数据不能证明已登录。不查看凭证、记录输出、安装、登录、创建线程或发送模型请求。检查后终止进程树。

## 验收与风险

覆盖缺失、过旧、异常版本、握手失败、超时、账号未知与未登录、脱敏、路由和重试。打开设置不能启动程序。确认协作关闭时仍保持关闭。本地连接成功不代表具备模型访问权限。无待定事项。
