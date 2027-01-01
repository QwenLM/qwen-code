# C1：Personal Worker 能力边界测试

[English](personal-worker-capability-boundaries.md) | [简体中文](personal-worker-capability-boundaries.zh-CN.md)

## 范围

本切片只用测试记录现状。Worker 注册声明的是提供给控制面的服务，不是模型工具清单。#23657 的执行保护并未激活[设计中的 grep 能力](external-workspace-grep-search.zh-CN.md)。测试不连接网关或 Java 控制面。

## 验收条件

- 通过回环连接检查真实 Agent 的 `hello` 和 `heartbeat`。两种模式都声明 `files/1`、`files/list-dir/1` 和 `workspace/git/1`。仅开启 `allowShell` 时增加 `fg-shell/1` 和 `terminal/1`。同时检查禁用 Shell 时的轮询请求体。将 ripgrep 探测固定为不可用，两种模式均不得声明 `files/grep/1`。唯一可选的新增项是 #23633 提议的回环预览服务 `workspace/files/1`，且必须在启动前已声明。发送的帧必须与该声明一致。非回环 HTTP 在连接前就不得声明预览能力。当前 Agent 尚无启动探测；mock 只是固定未来探测的输入，不是激活证据。
- 使用固定版本的定义且不加载技能，在创建、`auto-edit` 期间和重连后捕获模型工具声明。外部文件模式提供 `read_file`、`write_file`、`edit` 和 `glob`。外部 Shell 仅增加前台 `run_shell_command`，不提供终端或 Git 工具。本地 profile 的预期单独验证。
- 对两个外部 `/1` profile 及本地文件和 Shell `/4` profile，验证存在 `glob` 但没有 `grep_search`。模型即使用合法模式发起调用，也必须在 Broker 获取、准备或执行前被拒绝。能力协商上线时需重新评估这些负例。
