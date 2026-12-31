# 本地 Managed GitHub 仓库身份探测 Worker

[English](2026-12-27-managed-github-identity-worker.md) | [简体中文](2026-12-27-managed-github-identity-worker.zh-CN.md)

## 目的与范围

工作区路径不变时，选中的仓库仍可能改变。未来的 PR 列表缓存需要在不访问 GitHub 的情况下识别本地远端变化，仅为解析 Git 就启动完整 CLI 成本较高。本增量只提供内部本地工作区操作。现有列表读取不调用该探测，不向 Web Shell 声明缓存能力，不改变 CI、会话、SSH 或 Channel 的行为。

## 协议与生命周期

打包 CLI 在已有 GitHub 能力之外声明 `workspaceGitHubListIdentity: 1`。Java 只在 `LOCAL` 存储的工作区读者路径接受 `listIdentity`。保留执行前后的工作区校验，新操作共用现有执行名额。确认能力后，在 CLI 真实路径旁解析同级文件 `managed-workspace-github-identity.mjs`；文件不存在或为符号链接时拒绝。npm 和独立发行包均须包含该文件。

每次探测使用一个 Node 进程，双向各限 65,536 字节，进程限时 5 秒，能力探测单独计时。本地工作区请求包含目录锚点和 `github: {protocolVersion: 1, operation: 'listIdentity'}`，不带凭据。仅继承 `PATH`、`HOME` 与 `SystemRoot`：Git 必须应用与工作区令牌列表路径相同的全局 `url.*.insteadOf` 规则。不传递 GitHub 令牌变量。超时时终止后代进程，最多留出 250 毫秒供父进程回收，再强制退出。

与现有 Worker 共享目录及 Git 解析逻辑。要求目标是无歧义的 `github.com` 仓库，复核根目录、目录身份和选中远端。成功返回 `result.github`，含 `protocolVersion: 1`、`kind: ok` 和 64 位小写十六进制不透明 `key`。拒绝畸形请求或响应，不回退到远程查询。该键只是本地观测，不能证明仓库可见性、远端不可变 ID、授权或期间未发生变化。

## 验收和后续

验证断网下重复结果、远端变更、全局 URL 重写、歧义远端、错误根目录身份、能力或辅助文件缺失、畸形输出、超时清理和发行归档。保留普通列表行为。接入缓存前测量端到端延迟，独立校验读者与凭据版本，并在写入时确认远端身份及可见性。不从子进程基准推断 Web Shell 延迟。
