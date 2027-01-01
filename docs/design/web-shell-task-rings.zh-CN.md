# Web Shell 任务运行环

[English](web-shell-task-rings.md) | [简体中文](web-shell-task-rings.zh-CN.md)

## 问题与范围

CSS 边框和加载图标表示相同的运行状态，但转速和减弱动态行为不同。在 `packages/web-shell/client/components` 下十处复用 `RunningRingIcon`，不改共享组件、状态判定或普通加载器。`OverviewMobileList` 在 390px 窄屏保留 12px 弱色运行提示及状态标记，刷新 `Spinner` 不变。

## 决策

- `OverviewProgressBadges` 保留两处弱色 12px 槽位、外层加载标记和重试优先级。`LiveMonitorCardItem` 保留运行徽标的 12px 图标尺寸。
- `ManagedFleetSection` 曾通过 `panelStyles.loading` 引用概览样式。运行时直接渲染 12px 弱色运行环，避免删除该样式后提示消失。保留状态文本，进入待审批状态时用盾牌图标替换运行环。
- `UserShellMessage` 将本地化状态标签传给 10px 警示色运行环。其余运行环仅作装饰，避免重复播报。
- `EnvironmentPanel` 和 `SubSessionFleetPanel` 沿用行内尺寸和颜色。`ComposerTaskChips` 只替换 Fleet 运行行及 moving 兜底图标。等待和单任务类型图标仍优先。
- 移除过时的边框动画和面板关键帧。保留独立的停止请求动画和现有控件。

## 风险与验收

重试优先仅适用于桌面概览（`OverviewProgressBadges`）。移动概览的重试标签和提示保持基线行为，留作后续处理。检查裁切、CSS 覆盖减弱动态设置及状态切换后残留的运行环。运行组件测试，用模拟 daemon 数据在 Chromium 检查明暗和窄屏布局。减弱动态时运行环须静止但仍可见。不改变导出预算，验证 build、typecheck 和 bundle。

## 待定问题

无。
