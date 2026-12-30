# 本地 Worker 管理

[English](local-workers-page.md) | [简体中文](local-workers-page.zh-CN.md)

## 设计

状态卡只显示八条记录。保留卡片，在两种本地 Web Shell 模式的侧栏增加独立页面。仅当启动响应声明 `localOpsAvailable` 时，ManagedStandaloneApp 才提供已鉴权的请求函数。双轨使用主界面自定义页，纯托管使用侧栏对应的内容区。LocalWorkersPage 按需读取现有运维快照，按 PID 分组存活记录，分开展示历史记录并提示截断。记录不等于 Workspace 名称或槽位数。不写入生命周期状态，不改协议。

Worker 入口位于主导航内。纯托管模式下，查看 Worker 时隐藏会话区并暂停其交互，保留已挂载的组件，使新任务的草稿、工作目录和计划模式保持不变。侧栏操作仍可使用。

## 验收

检查两种模式、无能力时隐藏入口、刷新、错误、空数据、共享 PID、超过八条记录和移动端导航。刷新后按 Esc 或 Ctrl+Y 不得取消或重试后台任务。返回新任务后，提交的文本、工作目录和计划模式应与离开前一致。无待决问题。
