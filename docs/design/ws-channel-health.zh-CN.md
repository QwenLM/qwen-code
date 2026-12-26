# Daemon 渠道健康卡片（S1）

[English](ws-channel-health.md) | [简体中文](ws-channel-health.zh-CN.md)

## 问题与范围

操作者要逐卡查找异常，打开日志才能确认活动，启动偏好独占一行。只改 Daemon 设置视图，不改配对、日志、会话、Managed 或协议。

## 设计

- 在 `ChannelsManagerPage.tsx` 按运行快照而非事件统计支持的实例。提供全部及 connected、starting、partial、error、stopped 独立筛选。切换工作区时重置，最后一个匹配项变更状态后仍可返回全部。
- 有卡片的可信工作区共享一次 `useChannelEvents` 查询（上限 200）。该 hook 在隐藏时暂停并屏蔽其他工作区数据；中心页卸载非活动标签。按实例和平台展示观测到的活动时间，使用本地格式。有限日志可能漏记；缺记录和读取失败均不代表故障，也不据此计算比率。
- 保留可见的启动、停止与重试。用已有更多菜单提供带版本校验的随服务启动复选项。在 `ChannelsManagerPage.module.css` 让操作换行，新增文案使用 `channels.health.*`。

## 验收与开放问题

组件与 hook 测试覆盖筛选、工作区变化、事件缺失及菜单操作。桌面与手机 Chromium 检查键盘可达性、对比度及换行。无开放问题。
