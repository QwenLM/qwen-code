# Daemon 工具详情（E1）

[English](web-shell-tool-details-drawer.md) | [简体中文](web-shell-tool-details-drawer.zh-CN.md)

## 问题与范围

行内展开长内容会挤走对话。轨迹已有调用定位，但只为查看一次结果而切到轨迹会打断阅读。为 Daemon 交互式普通工具提供次级操作。不改摘要、adapter、Shell 输出、审批流程、Agent 或 Monitor 操作、Managed 加载或导出。

## 设计

`LiveTranscriptSections.tsx` 主对话通过独立上下文启用入口，与可能补取 Managed 缺失字段的 `ToolDetailsContext` 分离。`ToolGroup` 在轨迹入口旁提供同级按钮，不嵌入展开按钮。详情绑定已挂载的工具行和工作区、会话身份，跟随调用更新，导航后不保留旧内容。工具行卸载也关闭详情。

`ToolDetailsDrawer` 复用支持 Portal 的共享 Drawer，桌面为右侧栏，窄屏为底部 Sheet。复用已有展示组件呈现可用输入和结果，不序列化整个调用、不请求缺失字段。空结果仍显示调用元数据。使用相同调用和记录 ID 交给原轨迹回调定位；不可用时隐藏操作。

## 验收与风险

检查键盘打开、顶层 Escape、输入法合成、焦点归还与轨迹交接。测试同 ID 切换作用域、缺失数据、取消和专用行。检查桌面和手机长内容布局；打开详情不得切换行内状态或请求原始数据。无待决问题。
