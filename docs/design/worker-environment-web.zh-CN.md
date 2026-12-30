# 托管会话的 Worker 环境

[English](worker-environment-web.md) | [简体中文](worker-environment-web.zh-CN.md)

## 问题与范围

托管环境入口目前只能打开会话任务。浏览器和节点目录都无法确定当前会话的运行环境。Web Shell 通过现有会话详情接口展示只读信息，权限和人工 Terminal 控制保持不变。

## 契约与时效性

`POST /api/agent/web-shell/v1/sessions/get`（`{sessionId}`）复用现有 `WebShellSession.environment` 映射。仅将 `environment.workerEnvironment` 读入 `ManagedAgentSessionSummary.workerEnvironment`，忽略顶层同名值，不改生成字段。该可选对象包含非空白的 `platform` 和 `arch`，可选字符串 `osVersion`、`shell`、`executionEnvironment`，以及可选 `capabilities`，其中 `shell` 取 `enabled`、`approval_required`、`disabled`，`files` 和 `git` 为布尔值。能力字段为预留：控制面尚未下发，在有效权限得到证明前对应行保持隐藏。Java 客户端与 provider 仅将详情投影到 `ManagedAgentSessionSummary`。缺失或非法事实不显示，false 明确展示。不从 `environment.state`、其他权限或浏览器 OS 推断。

`use-managed-session` 不得在更新的读取或上下文版本之后恢复旧观测。只显示选中会话，不另设缓存。服务端须省略未知事实并返回当前绑定的原子快照。没有绑定 ID 时，客户端无法在下次详情读取前发现静默换绑。

初次加载和断流恢复时，消息项快照可能已覆盖会话级上下文变更，但事件列表中没有该变更。若带有 Worker 标签的详情序号落后于快照的 `coveredSequence`，隐藏旧标签并立即触发一次详情轮询。详情序号追上后才可再次显示标签。

## 交互与验收

`ManagedSessionsPage` 复用环境入口和独立页按钮。`ManagedTaskPanel` 在可滚动的侧面板或对话框中展示本地化、可换行的事实。模型 Shell 策略与 Shell 程序、人工 Terminal 相互独立。只有环境时不得启动任务读取。无数据时保留原任务交互。离线验证异常数据、替换、切换、键盘关闭、窄屏深色与桌面浅色布局。真实换绑和嵌套响应留给联合验收。
