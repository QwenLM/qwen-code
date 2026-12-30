# Event Inbox 设置分区导航

[English](inbox-settings-navigation.md) | [简体中文](inbox-settings-navigation.zh-CN.md)

## 范围

调度设置长表单使项目授权和策略难以查找。只拆分 Web Shell 展示层，不改变授权、调度、API 载荷和修订检查。

## 设计

`InboxSchedulerSettings` 持有统一草稿和吸底操作栏。`InboxSettingsNavigation` 使用共享页签和可换行标签。非活动面板隐藏但保持挂载，保留折叠状态，让首错操作能按文档顺序选中所属面板、展开折叠项并聚焦字段。仅切区不使预览结果失效。

## 验收

默认显示模型（含模型池），当前修订的策略预填则展示对应策略。验证项目授权与指令、会话与限额（含学习）、知识和策略共享校验、预览、放弃和保存操作。检查键盘、触屏、窄屏及六语言，包括从右到左布局。
