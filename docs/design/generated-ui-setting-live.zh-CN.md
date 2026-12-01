# 运行中会话里的 Generated UI 设置

[English](generated-ui-setting-live.md) | [简体中文](generated-ui-setting-live.zh-CN.md)

状态：由加入本文档的 PR 实现。

## 问题

#14019 要求关闭此功能时“停止 generated UI 的执行和之后的 UI 能力注入，而不只是隐藏一个可见元素”。`experimental.generatedUi` 是 `requiresRestart: true`：会话只在构建配置时读取一次，用户必须重新创建所属的 CLI 或 daemon 会话。在此之前，屏幕上的卡片继续运行，模型也继续拿到 `generated_ui_show` 和 `generated-ui` skill。

## 决定

- 名字保留 `experimental.generatedUi`。改成 issue 里的 `experimental.intelligentUi` 需要一次设置迁移，行为却没有任何变化，而所有面向用户的地方都已经叫 Generated UI。
- 关闭设置立即作用于运行中的会话。
- 重新打开时，对开着此功能启动的会话立即生效。关着启动的会话没有准备服务端和 skill，只有重新创建后才能获得此功能，Web Shell 会说明这一点。

## 已经跟随实时状态的部分

对启动时此功能处于活动状态的会话，core 每次读取都会重新计算状态，并且有三处使用方读取的是这个状态，而不是启动时的值：

- 状态为禁用时，MCP 服务器列表不包含内置服务器；
- 状态为禁用时，内置工具拒绝执行；
- 状态为禁用时，内置 skill 不启用。

Web Shell 在会话状态变为禁用时，已经会拆掉卡片：收到与策略相关的 `settings_changed` 后，它会读取会话上下文（这会向 agent 询问当前状态），并释放活动和停放的 activation。缺的是设置本身（启动时被冻结在配置里），以及把它送到运行中会话的推送。

## 设计

### Core

内置 Generated UI 配置保留已准备好的服务端和 skills 目录；设置变成一个实时标志。应用一个新值时：

- 有效状态不变时，什么也不做；
- 对启动时此功能处于活动状态的会话，状态变为 `setting-disabled`（关闭）或 `enabled`（打开），然后协调 MCP 服务器，让内置服务器断开或重新连接；
- 对启动时状态为 `setting-disabled` 的会话，什么也不改变，并报告打开它需要新会话。

### ACP agent

工作区设置重新加载时，把这个设置应用到每个运行中的会话，做法与现在应用 `tools.workflowsEnabled` 相同，读取的是每个会话所属工作区的设置。忙碌的会话也包括在内：正在进行的轮次保留它的工具声明，但它之后发起的 `generated_ui_show` 调用会被现有的执行检查拒绝，结果是一个工具错误。某个会话的状态改变时，agent 刷新模型的工具声明，发送更新后的 skills 和命令，并发出 `mcp-changed` 通知，与 MCP 重新加载相同。

重新加载新增标志 `generatedUiOnly`，把这次重新加载限定在这个设置上，沿用 `modelPreferencesOnly` 的先例。完整的重新加载也会应用它，所以手工编辑的设置文件可以通过 `/reload` 到达运行中的会话。

### Daemon

通过工作区设置路由写入 `experimental.generatedUi` 时，先持久化，然后把 `generatedUiOnly` 重新加载发给该工作区的运行时；用户级写入还会发给每个同级工作区运行时；最后广播 `settings_changed`。推送到某个同级运行时失败只记录日志，不会让这次写入失败。只有当某个运行中的会话报告它需要重新创建才能打开此功能时，路由才回答 `requiresRestart: true`。

### Web Shell

`experimental.generatedUi` 加入那些会让 Web Shell 重新读取会话上下文的 `settings_changed` 键。读取之后，现有路径会释放活动和停放的卡片，历史显示摘要后备，已保存的视图状态保留。设置页只在路由要求时显示需要重启的提示。

## 非目标

- 给设置改名。
- 在关着此功能启动的会话里准备内置服务端和 skill。
- TUI 和 headless 客户端：它们不渲染卡片，所以状态无论如何都是 `unsupported-client`。

## 风险

- 忙碌的会话在当前轮次结束前保留该轮的工具声明。它的调用会被拒绝，所以不会出现卡片，但模型可能会尝试一次。
- 重新打开时，重新连接内置服务器可能像任何 MCP 服务器启动一样失败。此时状态跟随服务器的状态，与启动时相同。

## 验收标准

- 在一个运行中的 Web Shell 会话里有一张活动卡片和一张停放的卡片时，关闭设置会释放两者（不留 Worker），历史显示摘要，下一轮既不提供工具也不提供 skill，并且不显示需要重启的提示。
- 切换之后的 `generated_ui_show` 调用以工具错误失败。
- 在同一会话里重新打开：下一张卡片能渲染并运行。
- 关着此功能启动的会话在打开设置后仍然没有此功能，设置页说明需要重新创建会话。
- 已保存的视图状态在关闭再打开后仍然保留。
- 用户级写入能到达同级工作区运行时；推送到其中一个失败不会让写入失败。
