# Web Shell：实时 Shell 命令为何等待

[English](web-shell-live-wait-reason.md) | [简体中文](web-shell-live-wait-reason.zh-CN.md)

## 问题

倒计时告诉用户 `sleep` 要等多久，却不能解释为什么等。`getShellToolSemanticDescription` 能读取显式描述，但也接受命令回显，可能把私密注释重复显示在标签中。

## 决策与边界

调用方识别出等待后，可用 `toolFormatting.ts` 中的 `getWaitReason(tool)` 替代通用等待标签，不重复显示描述，也不新增数据字段。保留读屏状态；原因是 `undefined` 时，状态标签也在屏幕上显示。仅在这类固定时长的等待中，将 `等待中` 改为 `定时等待`（zh-CN）和 `定時等待`（zh-TW），以区别于无明确时长的等待。其他语言沿用原有标签。

仅读取同一次 Shell 调用的 `args.description`。归一化空白后，在截断前与去掉注释的命令比较。仅当整条描述是命令回显时才过滤，包括带工具名前缀、行内反引号、Shell 目录、后台或超时标记以及尾部注释的形式。匹配调用提供的目录或带路径特征的目录标记，保留 `sleep 30 [let CI finish]` 这类方括号说明。若原因仅含空白或默认可忽略的 Unicode 字符，则显示通用标签。保留提到命令的说明文字，例如 `sleep 30` 对应的“Briefly sleep 30s for DNS propagation”。沿用实时标签的 120 字符截断和控制字符转义。这项检查仅用于命令去重。

描述表达的是调用意图，不是已核实的进度。不从命令注释、标题、输出或相邻活动推断。调用 ID 和父调用 ID 都不能标识等待目标。没有明确目标 ID 时，不附加后台任务、子 Agent 或 CI 状态。不新增协议、轮询或等待识别规则。

## 验收

`toolFormatting.test.ts` 检查描述格式化、Shell 别名、命令回显、描述缺失或无效以及非 Shell 调用。渲染和浏览器验证由集成步骤负责。
