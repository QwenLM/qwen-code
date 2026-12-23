# 输入框模型和思考强度快捷选择

[English](composer-quick-effort.md) | [简体中文](composer-quick-effort.zh-CN.md)

## 问题与设计

在桌面端拆分触发按钮或在模型列表底部常驻思考强度控件会增加工具栏割裂感并占用列表纵向空间，同时还会与宿主自带的模型行 hover 详情浮层发生冲突。本次将桌面端与移动端统一恢复为单一简洁触发按钮（`模型 · 思考强度`）。

桌面端点击模型行直接切换模型并收起面板。模型列表中开启思考的可选模型行会在模型名称右侧紧邻展示次要色思考强度文案（未悬停即见，例如「低 / 中 / 高 / 极高 / 最高」，仅开关模型开启时展示「深度思考」）；思考关闭时不展示行内强度文案，最近使用的组合也遵循这一规则。最近使用的组合会在无障碍名称中保留关闭状态，以便与普通模型行区分。鼠标悬停或键盘聚焦可选模型行时，在侧边弹出统一详情卡片（`ModelHoverCard`），内置安全三角指针意图判断（`isMovingTowardCard`），防止鼠标从模型行斜向移动至卡片底部档位时误触切换其他行。卡片下半区在存在上半区详情时以虚线分隔，平铺展示思考强度选项（支持关闭时最左一档为「关闭」，强制思考模型隐藏「关闭」，仅开关模型展示「关闭 / 开启」），并以圆点标示当前选中档位。在任意悬停模型（包括非当前模型）上直接点击档位，即可一步完成先切模型、校验能力、写入强度并收起面板。

移动端（`mobileSheet`）保留底部抽屉交互，点击模型行不收起抽屉以便连续调整，并将原先「思考开关 + 胶囊按钮」合并为单个离散步进滑块（可关闭模型最左一档即「关闭」，附带可点击刻度标签）与底部全宽「完成」按钮。所有 `44px` 触控最小尺寸均保持在 `@media (hover: none) and (pointer: coarse)` 媒体查询内，确保窄桌面鼠标窗口维持紧凑高度。不修改全局默认值，不新增设置。

## 宿主兼容（`modelPicker`）

为以最小改造成本兼容 `opencode` 等自定义模型列表宿主：

- `WebShellModelPickerOptions.mountItemDetails` 允许宿主通过 `WebShellModelPickerItemDetailsContext` 将自定义模型详情挂载到 WebShell 统一桌面 hover 卡片上半区（`hasReasoningControls` 告知下方是否存在思考强度区）。挂载返回 `null`/`undefined` 或同步抛错时回退至原生详情。
- 当桌面端配置了 `mountItemDetails` 时，`WebShellModelPickerItemContext.hoverCardManaged` 为 `true`，宿主据此跳过旧版桌面自建浮层，同时在移动端继续保留原有的长按详情行为（移动端不传 `hoverCardManaged`）。
- `WebShellModelPickerItemContext.reasoningLabel` 会为开启思考的可选模型行传入已本地化的当前思考强度文案，便于自定义模型行在未悬停状态下与原生行一致地展示强度标识；思考关闭时不传入该文案。
- 未修改的旧版宿主若仅传入 `displayContentByModelId` 并在 `overlayContainer` 挂载自有浮层，`ModelHoverCard` 会检测 `overlayRoot` 中可见的宿主浮层并自动翻转或错位避让，确保不会双浮层重叠。

## 状态与验收

在会话上下文更新与刷新过程中通过 `mergeModelMetadata` 保留并合并各模型的 `reasoningPreview` 与 `description`。按 daemon 和工作区展示最多三个最近组合，以完整模型 ID 和强度为标识，排除不可用模型与当前组合。`App` 与 `ChatPane` 恢复强度前确认模型并校验能力，失败或会话归属变化即停止，不回滚已成功的模型切换。草稿使用预览能力。验证单一触发按钮、桌面点选模型关闭、桌面 hover 卡片同模型/跨模型切换强度、安全三角斜向移动、`mountItemDetails` 与 `hoverCardManaged` 集成、旧宿主浮层避让以及移动端离散滑块与「完成」收起行为。
