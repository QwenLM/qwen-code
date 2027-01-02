# D2（P4b）：Managed 工作区补全

[English](managed-send-picker.md) | [简体中文](managed-send-picker.zh-CN.md)

## 问题与范围

[D1](managed-send-binding.zh-CN.md) 支持手填选择符，但 Local 用户必须知道 ID。仅扩展 Web Shell `/send --workspace`，限本地父会话在同实例新建一个子会话。不做续聊、批量、A4、Java 或 API 改动。

## 设计

- 在 `App.tsx` 和 `completions` 中以 `managedSendBinding()` 和未锁定的调用方控制发现。按需读取 `workspaceBinding.list`，包含默认项和游标分页，按工作区 ID 去重。中止过期请求，按调用方和 provider 对象身份隔离结果，不依赖展示名或存储键。
- 要求活跃、明确可创建且未阻止。个人工作区关联当前 Worker 目录，只允许在线且未排空的节点，隐藏撤销项、排除未知节点。普通工作区不依赖 Worker。按名称、ID 或节点筛选，在现有本地化键盘和触屏菜单显示来源及唯一 ID。Escape 关闭，选择只填 `managed:<id>`。
- 复用人工 POST 前复核所选目标。保留 D1 拒绝、草稿归属、单次在途及结果未知不自动重试的行为。Managed 选择符不走本地、linked 或模型输入。保持父会话，刷新任务而不写本地目录，点击 Managed 任务按工作区和子会话 ID 跳转。展示限父会话任务，不扩展全局概览。

## 风险与验收

发现后权限可能变化，以服务端最终判定为准。验证同名选择、一次 POST、任务刷新及打开；对无权限、过期、切换、旧端设置观察窗，覆盖窄屏触控和桌面键盘。区分模拟浏览器结果与真实集成。无待定协议变更。
