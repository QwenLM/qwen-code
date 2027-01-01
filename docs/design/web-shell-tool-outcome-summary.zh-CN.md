# Web Shell：已完成工具组的结果摘要（B1）

[English](web-shell-tool-outcome-summary.md) | [简体中文](web-shell-tool-outcome-summary.zh-CN.md)

## 问题与范围

`ToolGroup.tsx` 统计操作次数而非不同文件数。折叠时重复调用与未成功的尝试看起来一样。只改交互式 Daemon 中已完成多工具组的标题，排除托管详情加载器和文档导出，不改单工具、运行态、轮次计数、适配器、`toolFormatting` 和定位。

## 设计与约束

- 独立的 `tool-outcome-summary.ts` 聚合顶层调用。失败也计入尝试次数。内置读取与编辑/写入分开统计，仅对 `completed` 且未标记 `wasCancelled` 的调用按非空白字符串 `args.file_path` 或 `args.path` 去重。精确比较路径，别名可能仍分开计算。不从文件名、标题、输出或 MCP 推断身份。部分成功调用缺少路径时用 `≥` 表示下限；全部未知时省略文件数。
- 取消优先于失败。有 ShellHistory 时复用其计数，仅省略那里已经显示的结果。MCP 结果在组级只统计一次。混合组保留其他操作。摘要本地化，允许换行避免计数被截断。

## 验收与验证

组件测试与隔离桌面、窄屏 Chromium 回放：同路径两次读取显示两次调用、一个成功文件；失败与取消可见但不增加文件数。检查路径缺失、混合组、Shell 历史、MCP、键盘展开以及单工具和实时行为不变。无未决问题。
