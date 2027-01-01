# 嵌入式 Web Shell 的渠道新增入口

[English](channel-setup-types.md) | [简体中文](channel-setup-types.zh-CN.md)

## 宿主配置

宿主应用可能只提供工作区支持的部分连接方式。例如，产品可以只提供新增钉钉 Webhook 连接的入口，同时允许运营人员管理已有的钉钉 Stream 连接。[Issue #19141](https://github.com/QwenLM/qwen-code/issues/19141)

可选的顶层属性 `WebShellProps.channelSetupTypes` 接收类型为 `readonly string[]` 的渠道类型 ID 列表。使用 `WebShellWithProviders` 的宿主可以传入 `channelSetupTypes={['dingtalk-webhook']}`，只提供钉钉 Webhook 这一种新增方式。省略该属性时，页面展示所有可用的新增入口。传入 `[]` 时，页面隐藏整个「可用平台」区域。

## 筛选与分组

Channels 页从工作区目录中取出 daemon 标记为可管理且 Web Shell 支持的类型。页面先按完整的类型 ID 匹配，再将保留的连接方式按平台分组。平台按 **通信与邮件**、**代码仓库** 和 **Webhook 集成** 三个固定分区展示，并隐藏空分区，分区内沿用目录顺序。`isRepositoryOnlyChannelType(type)` 归入代码仓库，`generic-webhook` 归入 Webhook 集成，其余受支持类型归入通信与邮件。共享分类规则见 [查找频道平台](../channel-platform-picker.zh-CN.md)。未知 ID 会被忽略，同一个 ID 出现多次也只生成一个选项。平台仅剩一种连接方式时，点击平台卡片直接打开相应表单。有多种方式时，先打开连接方式选择器。

已配置连接沿用已有的实例列表，编辑表单从所有可管理且受支持的类型中查找类型描述。即使宿主从新增入口中省略了某个类型，有编辑权限的用户仍可打开该类型已有连接的表单。渠道注册、启动选择和授权继续由 daemon 管理。

## 验证

- 在两种钉钉连接方式均可用时省略该属性，检查钉钉卡片是否提供两种方式。
- 传入 `['dingtalk-webhook', 'dingtalk-webhook', 'unknown']`。点击钉钉应直接打开 Webhook 表单。编辑已有的钉钉 Stream 连接时，应能看到 Stream 配置字段。
- 传入 `[]` 或仅含未知 ID 的列表。检查新增区域是否隐藏，已有的可管理连接是否仍可访问。
