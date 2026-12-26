# 侧栏会话智能队列

[English](sidebar-action-view.md) | [简体中文](sidebar-action-view.zh-CN.md)

## 问题与范围

工作区树折叠时会隐藏分散的待办。daemon 侧栏组合[目录](sidebar-action-catalog.zh-CN.md)和[规则](sidebar-action-rules.zh-CN.md)，不增加 GitHub 请求。排除 Managed、归档、多选、搜索、渠道和 Live 界面。

## 接口约定

- 在 `WebShellSidebar` 的 `SidebarSessionSurface` 内仅包裹普通 daemon 会话树，保留搜索、动态与外部导航。向 `useSessionActionView` 传入 `workspaceOrderScope`。按 daemon 只保存经过校验的筛选值，默认全部；存储不可用不影响切换。
- 用 `enabled` 和界面可见性控制 `useSessionActionCatalog` 与 `buildSessionActionQueue`。全部且菜单关闭时不扫描。宿主提供当前 daemon 去重后的快照，选中行时携带工作区身份调用 `handleLoadSession`。
- `SessionActionQueue` 仅在全部时渲染子树。状态筛选匹配三种互斥状态之一。原因筛选只匹配**待我处理**中的任意原因，避免把处理中或等待中的会话误报为待办。每行在每类只计一次。按主原因优先级升序，同级保留输入顺序。主原因在前，同时展示其他所有原因、关联 PR（如有）、工作区和会话。
- 只有完整结果可显示确切计数或空态。加载中、部分覆盖或失败时保留已知行，在菜单和列表说明结果不完整。使用共享下拉菜单和原生按钮，在 `client/i18n` 提供六种语言。

## 接线

使用 daemon 支持工作区限定的目录，遵守信任与锁定边界，不套用显示筛选。仅在支持且可跳转时包含独立会话；其收件箱身份与路由使用空归属，绝不使用私有工作目录。扫描不完整时保留已知行并提供重试。切回全部或离开界面会取消扫描。

按归属与会话聚合，待我处理优先于处理中，处理中优先于等待外部。只展示最终状态对应的原因和 PR。**合并同 head 评论后**再按归属会话读取已有 PR 确认水位；缺失基线不把历史当新增。订阅收件箱和 PR 确认变化，只使用范围内已就绪的 watch，不为查询用户身份或额外 head 信息访问 GitHub。

## 验收与后续

覆盖视图切换、作用域切换、不完整快照、多原因交集、键盘与窄屏触控。确认切回全部恢复原树。集成时须验证目录取消、覆盖状态映射与真实跨工作区跳转；独立测试不能证明这些链路。
