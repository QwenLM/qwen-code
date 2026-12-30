# 技能调用状态证据

[English](web-shell-skill-call-states.md) | [简体中文](web-shell-skill-call-states.zh-CN.md)

## 问题与范围

Skill 调用结束不代表任务完成。消息有参数、传输状态及取消标记，但无法可靠区分首次激活、复用与命令代理。不能根据自然语言、重复名称或通用工具种类推断。

## 决策

ToolGroup 行和单项摘要共用本地化标签。取消和失败优先，其次仅在没有 skill 且没有非空参数时识别非空 query。其余保留中性 Skill。保留紧凑卡和文档回退。不改协议，不增加提示或请求。

## 验收与后续

测试异常输入、失败、取消和误导性展示字符串。桌面和移动回放与父分支 `stack/skills/card` 对比。对 `skill`，实时 ACP 的两条结果路径和记录回放均在取消时为失败帧设置已有的 `_meta.wasCancelled` 标记。仅在标记为 true 时将失败识别为取消，不从输出推断。其他工具行为不变。等 skillActivation.kind（query、loaded、reused、command）抵达消息层后，可在后续改动中扩展标签选择。新激活应标为已加载而非任务完成，再验证四类历史和导出。
