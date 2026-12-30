# Web Shell Auto 审批设置

[English](auto-approval-settings.md) | [简体中文](auto-approval-settings.zh-CN.md)

## 缺口与决策

设置未展示隐藏的 `permissions.autoMode` 配置。仅通过现有 serve 工作区设置路由开放 `classifier.stage1Model`、`classifier.stage2Model`、`classifier.timeouts.stage1Ms`、`classifier.timeouts.stage2Ms` 和 `hints.{allow,softDeny,hardDeny}`。基于最新作用域快照逐项写入和删除，不替换父对象。两条路由均遵循信任、工作区可用性及 System 锁定；次工作区只写工作区层。不开放通用数组写入，不改审批或统计。

## 交互与验收

在 Web Shell 设置中集中展示可搜索的设置项。接受模型 ID 或 `authType:modelId`，超时为 1000 至 2147483647（计时器上限）的整数毫秒。提示跨层合并，因此只编辑本层条目，保留旧 `deny`。偏好不是权限硬规则。重置恢复继承。重启并新建会话，已有会话不热更新。验证校验与持久化错误、锁定、重载、无关字段保留和窄屏 Chromium 键盘操作。无待决问题。
