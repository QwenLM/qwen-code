# Web Shell 数据资产引用

[English](web-shell-analysis-asset-reference.md) | [简体中文](web-shell-analysis-asset-reference.zh-CN.md)

## 问题与范围

通用 @ 项允许任意元数据和编辑器行内文本，都不适合作为目录标识的安全约定。主输入框支持一个可选宿主目录，不增加工具栏入口、后端、schema 读取、取样或 SQL。标识不代表权限；搜索和后续访问须由宿主分别鉴权。

## 设计

`customization.tsx` 和 `index.tsx` 公开 `assetProvider`。提供含 `provider`、本地化 `label` 和 `search({ query, signal, ... })` 的稳定对象，身份变化时替换。`App.tsx` 用于普通工作区聊天。`ManagedAgentWebShell.tsx` 和 `ManagedSessionsPage.tsx` 要求宿主显式开启 `managedText`，仅适用于支持且可写的工作区对话；外部运行时宿主必须关闭。独立 ACP 无入口，不声明结构化能力。

适配 `WebShellAtProvider`，不抢占文件查询。复用取消机制和菜单。选择后移除查询并显示可移除的顶部 composer 标签，不写入编辑器撤销栈、持久化草稿或输入历史。仅保留一个选择（后选替换前选）。提供方、工作区、会话、shell 或禁用状态变化时失效，忽略过期结果。仅显式普通提交在提示前附一行非可信 JSON，不作为注解传递，不在重试时重建。已提交文本可能保留在会话日志中。

只接受 `type`（table、column、dataset、metric）、`provider`、`assetId`、`displayName`、可选 `qualifiedName` 和 `revision`。拒绝空白、控制字符或超长字符串（每项最多 256 个 UTF-16 单元）；序列化前逐字段投影，转义提及和标记分隔符。最多检查 50 个结果。文本边界不能强制模型行为。

## 验收与开放问题

检查畸形结果、取消、替换、移除、显式发送、历史、普通文件和无提供方。验证 Chromium 桌面与触屏亮暗主题、daemon 和 Managed/ACP 夹具。无待定协议问题；结构化传输不在范围内。
