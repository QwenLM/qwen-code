# Web Shell S1：可阅读的自动回顾

[English](web-shell-recap-s1.md) | [简体中文](web-shell-recap-s1.zh-CN.md)

## 问题与范围

`AutoRecapHint` 只显示一行，剩余内容依赖悬停。触屏和键盘用户需要在输入区直接阅读和复制。自动回顾仍默认关闭。不改触发、设置、历史、API、手动消息渲染或 Managed 接入。

## 设计

在 `packages/web-shell/client/components/composer` 保留可空包装和 DOM 标记。提取 `RecapCard`，接收纯文本 `recap`、`onDismiss` 和可选的 `onRegenerate`。组件不访问存储或传输层，Managed 可传自己的回调。文本更换时重置展示状态。原生按钮支持展开收起，预览最多两行，展开后限高滚动。操作按钮分离，使用共享剪贴板工具复制原文，不切换展开状态或发起生成。所有语言目录提供操作名称。`App.tsx` 直接传入 `runVisibleRecap`，仅在用户主动请求时以原有本地手动结果替代提示。

## 验收与风险

测试空值、文本替换、复制成功和失败、关闭以及手动路径委托。浏览器验证 Enter、空格、触摸、44 px 触摸目标、无断点长文本、深色和放大字号。展开不能遮挡编辑器或将控件挤出屏幕。自动文本不进入消息记录。无开放问题。
