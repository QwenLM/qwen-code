# 当前父会话的子会话总览

[English](parent-sub-session-overview.md) | [简体中文](parent-sub-session-overview.zh-CN.md)

## 问题与范围

输入框底部的子会话浮层能列出任务，却无法搜索 68 个子项。全局总览混合多个父会话且限制发现数量。B1 增加可选本地入口，不改变环境面板、managed host、daemon、问题确认或批量发送（B4）。

## 设计

`ComposerTaskChips` 请求 `App` 在保持会话挂载时打开对话框。返回或 Escape 恢复底部按钮焦点，不替换历史或草稿。归属变化时关闭。`SessionOverviewPanel` 为 `SubSessionsOverview` 提供已有目录、操作守卫和搜索框，不显示全局导航。

以连接工作区和父 ID 共同定位。使用已校验归属的任务快照，不用裸 ID 重新发现父会话。在搜索、计数和选择前限定行；目录只补充任务信息，不能加入无关任务。跨工作区及远端目标仍遵守工作区锁。通过现有任务钩子刷新。此视图有意不恢复任务快照中缺失的启动记录。

## 验收与开放问题

验证 68 个任务、搜索、状态过滤、操作、同 ID 隔离、手机布局、返回、全局总览以及 managed-host 无 daemon 导入。无开放问题。
