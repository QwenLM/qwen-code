# Web Shell 终端触摸辅助键（T8）

[English](ws-term-t8-mobile.md) | [简体中文](ws-term-t8-mobile.zh-CN.md)

## 问题与范围

软键盘缺少终端控制键，右栏抽屉可能超出可视区域。仅面向粗指针且无悬停设备上的 daemon 终端。不改桌面、Managed、传输、聊天、链接或标签所有权。

## 设计

- 在 `TerminalToolbar` 挂载 `TerminalMobileKeys`。横向按钮栏提供独立 Ctrl+C 和一次性 Ctrl 字母选择，不改写键盘或 IME 输入。遵循应用光标模式。通过 xterm `input` 发送并保留选区，不另建套接字路径。不截获终端触摸手势。
- 保留唯一的粘贴操作，复用剪贴板代次、多行预览与确认。组合输入、搜索、预览及不可写时禁止辅助输入。停用、断线或替换终端时丢弃待选 Ctrl。绝不排队补发。
- 在 `TerminalPanel` 上通过 `useVisualViewportInset` 实测遮挡，避免已缩小的抽屉重复扣高。由现有容器观察器适配 xterm。点键保持焦点，视口变化不抢焦点。

## 验收与风险

通过组件测试和隔离窄屏 Chromium 检查精确字节、选区、焦点、组合输入、确认和恢复。检查桌面和 Managed 回归。模拟遮挡不能证明原生键盘、输入法或滚动行为，需另在 iOS 和 Android 真机验证。无待定协议决策。
