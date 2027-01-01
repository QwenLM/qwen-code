# 网页预览视口

[English](web-preview-viewport.md) | [简体中文](web-preview-viewport.zh-CN.md)

## 问题与范围

桌面模式填满面板，手机模式只设 390 px 宽。窄面板无法一眼查看桌面断点。保留两个快捷按钮和工具栏顺序。仅模拟 CSS 布局，不模拟 UA、DPR 或触控。不改变标签复用、导航或桥接权限。

## 设计

- `web-preview.ts` 保留 `desktop`、`mobile`，同一标签字段增加经校验的 `{width,height,zoom}`。`App.tsx` 校验恢复值，沿用现有写入路径。拒绝错误尺寸（仅限 240–3840 CSS px 整数）和未知缩放值。
- `WebPreviewViewport.tsx` 为 `WebPreviewPanel.tsx` 提供本地化弹层和尺寸容器。自适应使用可用空间。固定宽度 375/390/430/768/1280/1440 配代表性高度；自定义宽度沿用当前固定高度或默认高度。旋转交换固定宽高。适应窗口按两轴缩小且不放大；50/75/100% 可在局部滚动。
- 独立于内容测量面板。先设置 iframe 真实布局尺寸，从左上角变换，在缩放后的占位框内裁掉未缩放的溢出。显示布局尺寸与有效比例。保持 iframe 键和来源稳定，让浏览器映射指针坐标并保留网页状态。
- 已启用的 Inspect 注册为 drawer 频段的 overlay-stack 层，使 Escape 在外部浮动抽屉或 App 的 Escape 意图之前取消 Inspect；更近的弹层/提示和更高频段的 overlay-stack 层先消费，IME 组字延后。可编辑或键盘作用域目标获得一个宏任务先消费 Escape；视口弹层关闭即卸载，避免退出层吞掉下一次 Escape；隐藏的预览标签不生效。宿主取消时调用 preventDefault，避免 App 意图双触发。

## 风险与验收

检查旧状态恢复与非法输入，在 Chromium 验证媒体查询、输入保留、旋转、窄面板边界及缩放后点选目标。覆盖直连和桥接两种 iframe，不重复补偿坐标。无待决问题。
