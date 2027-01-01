# Web Shell 任务运行环

[English](web-shell-task-rings.md) | [简体中文](web-shell-task-rings.zh-CN.md)

## 问题与范围

CSS 边框和加载图标表示相同的运行状态，但转速和减弱动态行为不同。十处受影响的提示复用 `RunningRingIcon`，不改共享组件、会话模型或普通加载器。移动列表在 390px 窄屏保留 12px 弱色运行提示及状态标记，刷新 `Spinner` 不变。

## 决策

- 桌面和移动端概览共用行首状态提示。等待重试时，两端都显示琥珀色圆点和本地化重试标签。待审批或待回答时优先显示对应状态，恢复执行后再显示运行环。桌面状态列保留外层加载标记。`LiveMonitorCardItem` 保留运行徽标的 12px 图标尺寸。
- `ManagedFleetSection` 曾通过 `panelStyles.loading` 引用概览样式。运行时直接渲染 12px 弱色运行环，避免删除该样式后提示消失。保留状态文本，进入待审批状态时用盾牌图标替换运行环。
- `UserShellMessage` 将本地化状态标签传给 10px 警示色运行环。其余运行环仅作装饰，避免重复播报。
- `EnvironmentPanel` 和 `SubSessionFleetPanel` 沿用行内尺寸和颜色。`ComposerTaskChips` 只替换 Fleet 运行行及 moving 兜底图标。等待和单任务类型图标仍优先。
- 移除过时的边框动画和面板关键帧。保留独立的停止请求动画和现有控件。

## 风险与验收

在桌面和 390px 窄屏查看同一个等待重试的会话。两端的行首提示和状态标签应一致，按“运行中”筛选时仍能找到该会话。检查裁切、CSS 覆盖减弱动态设置及状态切换后残留的运行环。运行组件测试，用模拟 daemon 数据在 Chromium 检查明暗和窄屏布局。减弱动态时运行环须静止但仍可见。不改变导出预算，验证 build、typecheck 和 bundle。

## 待定问题

无。
