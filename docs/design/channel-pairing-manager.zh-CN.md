# 频道配对管理

[English](channel-pairing-manager.md) | [简体中文](channel-pairing-manager.zh-CN.md)

## 问题与范围

管理员必须编辑频道才能处理配对。在已配置的卡片增加直达操作，不改变编辑器、卡片顺序、日志、后端或全局角标。

## 设计

`ChannelsManagerPage` 将有管理权限的工作区和现有 `pairing` 操作传给 `ChannelPairingManager`。按已保存的私聊或群组配对策略判断，忽略仅仓库和仅私聊平台不适用的策略，排除仅发送方式。宿主策略选项明确不支持配对时，忽略残留的配对值。新增 `channels.pairingManager.*` 本地化文案。

以工作区和实例为弹窗键：请求可能迟到，切换工作区时即使实例同名也必须卸载。显示完整路径与实例。仅在打开的弹窗内挂载 `ChannelPairingRequests`，复用授权对象识别、手动刷新、批准、撤销确认和只读静态用户列表。不轮询卡片，不保存配置。

## 验收与验证

在 `ChannelPairingManager.test.tsx` 测试入口条件、按需读取、批准对象和跨工作区迟到响应。在隔离的 Web Shell 检查桌面与手机的键盘和触控操作、长路径、重试和原编辑入口。无待决设计问题。
