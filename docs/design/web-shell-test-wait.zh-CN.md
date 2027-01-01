# Web Shell 等待行的测试进度

[English](web-shell-test-wait.md) | [简体中文](web-shell-test-wait.zh-CN.md)

## 问题与范围

[等待上下文](web-shell-wait-context.zh-CN.md)已展示构建包数，但测试仅有计时条。支持明确的 Vitest 单次运行和 Playwright 测试命令，不推断不透明的 npm 脚本、监听会话或链式命令。不改变 daemon、运行器参数或轮询频率。

## 设计

`LiveCommandSummary` 在现有构建解析器之外选择测试解析器。`test-run-progress.ts` 读取同样有界的 64 KiB 尾部。取最新 Vitest Tests 汇总（包括跳过和待办结果），收集期间总数可以增长。非交互 Vitest 可能只有最终汇总。Playwright list 在单个运行标题下统计不同的结果行，不取最大的并发序号。仅以明确的失败汇总显示 Playwright 失败数，因为预期失败也会打印 ✘。重试或输出有歧义时撤下。line 报告器的序号表示当前位置而非完成数，展示序号并保留计时条。只有明确关联任务才允许以结果比例替代计时条。通过 `live-command-messages.ts` 本地化计数，不展示测试名称和日志。用户输出可能模仿报告器，计数仅供展示。

## 验收与验证

覆盖真实通过、失败与跳过的测试、重复采样、乱序结果、缺失总数、重试、截断和过期目标。在组件测试检查关联和未关联的进度条。证据不足时必须保留计时条。无待决项。
