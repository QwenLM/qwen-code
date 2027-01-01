# Web Shell 定时等待全生命周期展示

[English](web-shell-timed-wait-lifecycle.md) | [简体中文](web-shell-timed-wait-lifecycle.zh-CN.md)

## 范围与设计

此前的定时等待优化（`web-shell-timed-wait.zh-CN.md`、`web-shell-live-wait-reason.zh-CN.md` 与 `web-shell-wait-context.zh-CN.md`）仅覆盖 `LiveCommandSummary` 的运行中折叠态。展开定时等待时会退化为沉重的普通 Shell 卡片（带有无意义的空输出框、默认超时行以及原样暴露的 `# intentional-sleep:` 注释）；完成后会变回终端图标、隐藏实测等待耗时、混入工具与轮次摘要的「运行命令」计数，并且因 `ShellHistory` 正则不兼容 `# intentional-sleep:` 尾部注释而无法折叠真实会话中的合法等待。

本次改动在不修改执行逻辑或通信协议的前提下，统一 Web Shell 中定时等待的全生命周期展示：

- **共享严格解析器（`toolFormatting.ts`）**：抽出 `parseTimedWaitCommand`、`getTimedWait`、`formatTimedWaitDuration` 和 `formatTimedWaitElapsed`，让 `LiveCommandSummary`、`ShellHistory`、`ToolGroup`、`ShellToolOutput` 以及侧栏任务活动检测共用同一套单条字面量 `sleep` 语法（兼容可选时间单位、尾部 `# ...` 注释和单个换行符，同时拒绝复合/多行/超限/后台命令）。解析结果按工具 `args` 对象缓存，避免 `MessageList` 重复渲染时反复读取原始命令参数。顺带修复 `ShellHistory` 无法识别真实 `sleep N # intentional-sleep: ...` 等待的问题。
- **已完成折叠态与展开行（`ToolGroup.tsx`、`TurnExecution.tsx`）**：单条已完成等待、纯等待工具组以及展开列表中的等待行保持静态时钟图标；优先展示经控制字符清洗的 `getWaitReason` 且绝不泄露原始 `# intentional-sleep:` 注释；有记录耗时时展示实际等待时长（无时间戳时不改变文案）；并在工具组和轮次摘要中用独立的 `waited` 分类统计，不再计入 `ranCommands`。
- **轻量展开等待卡片（`ShellToolOutput.tsx`、`ToolChrome.module.css`）**：对于无输出、无失败、无提示/错误/信号且无非零运行中输出指标的干净定时等待，展示紧凑的定时等待标题与主体——包含等待原因、运行中进度条与剩余时间（仅交互模式且有记录 `startTime` 时显示）或已完成/取消态的计划与实际时长；原始命令默认折叠在 `<details>` 中（HTML 文档导出中默认展开）；卡片标题栏不再重复进度条或计划/实际详情中已有的耗时；隐藏无意义的空输出框与默认超时行。一旦等待产生输出、失败或超时，则自动回退到完整 Shell 卡片以确保诊断信息立即可见。

## 验收

- 覆盖 `ShellToolOutput` 在运行中、已完成、提前取消、待执行、缺少开始时间、零/非零运行中指标、带诊断输出回退以及 HTML 文档导出等状态下的渲染表现。
- 验证 `ShellHistory` 可正确折叠带 `# intentional-sleep:` 注释的重复等待，并继续拒绝多行和含运算符的命令。
- 验证 `ToolGroup` 与 `TurnExecution` 将定时等待与命令计数剥离、保持时钟图标、展示实测等待耗时、绝不把携带 `sleep` 参数的非 Shell 工具误判为定时等待，且不会在折叠标题中泄露 `# intentional-sleep:` 原文。
- 验证 Web Shell 全部 6 种语言包（`en`、`zh-CN`、`zh-TW`、`ja`、`ru`、`ar`）、CSS 作用域与构建产物门禁，以及 `web-templates` 文档导出运行时体积预算。
