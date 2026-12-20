# 运行中的 Shell 命令行

[English](running-shell-row.md) | [简体中文](running-shell-row.zh-CN.md)

## 问题与范围

`cd packages/cli && npx vitest run …` 占两行却只显示 `cd`。只改 Web Shell 折叠的前台 Shell 摘要，不改执行、展开详情、字面量 sleep 倒计时和终态。

## 设计与验收

- `LiveCommandSummary` 最多扫描前缀 256 个字符，识别简单准备步骤和已知包装命令。包装命令后只展示已知任务，不显示任意参数或路径。准备步骤不明确时回退到描述或 `Shell`。识别简单的两条 Git 操作，不推断子进程进度。
- `ToolGroup` 在实时行使用共享转圈组件替代终端图标和文字扫光。为辅助技术保留本地化运行文字，尊重减少动态效果设置。
- 按可用宽度同行展示描述、`vitest run` 和等宽数字耗时（`9s`、`1m 23s`），或将命令移至下一行。检查两种宽度、展开、敏感信息隐藏和计时器清理。
