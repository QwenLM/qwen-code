# Web Shell 侧栏触屏调宽

[English](sidebar-touch-resize.md) | [简体中文](sidebar-touch-resize.zh-CN.md)

## 问题

侧栏裁剪了 6px 宽的分隔条。手指很难命中，也不能依靠悬停提示。

## 设计

在 `WebShellSidebar.tsx` 和 `WebShellSidebar.module.css` 中，将触摸目标放在被裁剪的侧栏旁。在匹配 `(any-pointer: coarse)` 的设备上，让 44 × 64px 热区跨过分隔线，居中显示 4 × 36px 手柄。拖动时高亮手柄。只在中部扩大热区，以便用户在列表其他位置滚动。在紧凑、抽屉和折叠布局中隐藏手柄。

复用分隔条的指针处理逻辑。只有发起拖动的指针可以移动、结束或取消拖动。保留鼠标行为、RTL 方向、宽度限制和存储逻辑。不改动 daemon 或设置。

## 验收

在触屏布局中检查手柄两侧。验证实时调宽、持久化、取消和第二指针隔离。检查鼠标调宽和抽屉隐藏行为。确认相邻操作仍可用。
