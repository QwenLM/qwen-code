# 紧凑会话顶栏

[English](mobile-session-watch-header.md) | [简体中文](mobile-session-watch-header.zh-CN.md)

## 问题与范围

紧凑 PR 按钮在 34×30px 内堆叠两个图标、圆点和 9px 文字。次要操作挤占会话标题。保持单行，不改变宽屏、自定义顶栏和 Watch and Fix 逻辑。

## 设计

在 `SessionPrHeaderStatus.module.css` 中横向排列 PR 与 Watch 图标，保留注意圆点、人工请求数、无障碍名称和点击查看详情。`ChatContextHeader` 复用紧凑操作菜单收纳环境、定时任务和移动访问，触发按钮保留活动圆点，菜单保留任务详情。顶栏过窄时产物也收入菜单。PR 仍可直接点击，会话顶栏不再放重复的新建会话按钮（新建会话走侧栏抽屉 44px 按钮），并将空的 `.location` 容器设为 `display: none`，避免单机场景白占横向边距，把空间留给会话标题。切换界面时保持二维码弹层的生命周期。

## 验收

检查 320、375、390 和 430px 触屏以及 1280px 桌面。验证主要触摸目标达到 44px、标题可读、不溢出、不新增行，以及 RTL、刷新失败、人工计数和收起操作的可达性。验证加宽后恢复直接操作。
