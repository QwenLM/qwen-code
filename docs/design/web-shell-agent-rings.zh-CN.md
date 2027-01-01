# Web Shell 智能体运行环

[English](web-shell-agent-rings.md) | [简体中文](web-shell-agent-rings.zh-CN.md)

## 问题与范围

三处智能体指示器旋转 Lucide 加载图标，工作流调度节点则旋转 CSS 边框。仅在执行中复用现有 `RunningRingIcon`。不改共享组件、请求加载器、状态推导、图连线或导出预算。

## 设计

在 `packages/web-shell/client/components/` 下更新以下视图及其 CSS 模块。仅删除被替换的图标动画。运行环继承颜色并自行处理减弱动态偏好。

- `messages/agent-message-details.tsx`：仅未结束的运行中步骤显示带标签的 12px 环。已停止步骤和导出回复保持静态。
- `artifacts/AgentWorkflow.tsx`：在状态文字旁原有的 12px 槽位显示装饰性环。
- `workspace-agents/session-agent-live-runs.tsx`：保留工作中成员的弱化色 12px 图片及无障碍名称，不嵌套新的实时播报区。
- `messages/WorkflowExecutionView.tsx`：用 18px 格内的装饰性 9px 环替代伪元素。审批仍优先于调度状态，其他图标不变。

## 风险与验收

关注尺寸覆盖、重复播报和导出体积增长。用定向测试验证状态切换、名称和数据钩子；不提高限制，运行生产构建及导出检查。以模拟 daemon 数据对比 Chromium 明暗主题及窄屏截图。减弱动态时环应可见但不旋转；终态不得旋转。

## 未决问题

无。
