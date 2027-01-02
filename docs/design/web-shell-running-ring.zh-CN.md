# Web Shell 运行环

[English](web-shell-running-ring.md) | [简体中文](web-shell-running-ring.zh-CN.md)

## 设计决策

Shell 命令折叠和展开时使用不同的加载图标。将侧栏的 `RunningRingIcon` 移至 `components/ui`，让 `SessionStatusIcon`、`SessionTreeControls`、`ChatEditor`、`ToolGroup` 和 `ShellToolOutput` 共用透明度 22% 的底环和圆头弧线，不再依赖侧栏代码。折叠树计数中运行态的角标保留原有 11px 尺寸和 2.2 描边覆盖。保留现有颜色、命令摘要对齐和无障碍标签。静态文档保留已记录的输出，不展示实时动画；HTML 导出构建不包含 Shell 详情的运行环。不改动状态判断、时钟、后台活动或通用加载图标。

组件与端到端测试通过 `data-running-ring` 识别装饰性和带标签的运行环，不依赖 SVG 底环属性；运行环组件测试负责固定 22% 底环和圆头弧线的绘制契约。带标签的运行环保留 `data-slot="spinner"` 和 `role="status"`。工作流调度节点的运行环保留 9px 宽高，文档模式下无论动画偏好如何都保持静止。

## 验收

检查浅色、深色主题的桌面和窄屏布局。侧栏运行会话与 Shell 运行环尺寸为 14px，描边为 1.7，周期为 1.15s。折叠树运行角标保留 11px 尺寸和 2.2 描边。停止按钮保留方块、1.5px 描边和 2.2s 周期，进入取消确认时隐藏外环。减弱动态时停止旋转。展开命令时保持环形，完成或取消后移除运行环。
