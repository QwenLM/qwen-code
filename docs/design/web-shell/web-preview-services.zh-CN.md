# 网页预览服务（S1）

[English](web-preview-services.md) | [简体中文](web-preview-services.zh-CN.md)

## 问题与范围

即使当前会话已报告地址，空白网页预览仍需手填。Shell 任务摘要只有命令和可选输出文件，没有内联日志。不猜端口、不读文件、不查聊天、不扫描、探测、转发或改变轮询。

## 设计

`App.tsx` 通过 `ArtifactPanel` 传递归属当前会话的任务，并沿用已有会话产物。只有活动的空白 `WebPreviewPanel` 展示 `WebPreviewServices`，不缓存候选。`web-preview-services.ts` 先从运行中的会话 monitor 启动行（排除 MCP 和代理任务）选取带明确端口的 localhost、127.0.0.1 或 0.0.0.0（规范化为 localhost）根地址，再选取 Artifact 发布的可用 HTML/link 结果，排除快照。不使用标题，拒绝包含用户信息、查询串或片段的候选。复用 `parseWebPreviewUrl` 校验协议及受保护源。按规范化后的完整地址去重，最多显示五个目标。同源发布页按列表顺序编号，便于分别选择，同时隐藏路径和标题。其他候选仅标明来源和源地址。

按钮仅在用户激活时调用现有变更回调。说明 localhost 指浏览器设备而非远程工作区。地址可能失效。标签打开、导航、视口及沙箱均不变。

## 验收与开放问题

单测覆盖来源、去重、上限与不安全输入。Chromium 验证选择前无目标请求、点击载入所选页面、仍可手输。检查窄屏、深色及会话隔离。无阻塞问题；更多 shell 输出需要单独的数据契约。
