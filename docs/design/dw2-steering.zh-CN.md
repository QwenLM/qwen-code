# Dynamic Workflow S13：选择编排方式

[English](dw2-steering.md) | [简体中文](dw2-steering.zh-CN.md)

## 问题与范围

关键词与模式共用的提醒对多步骤任务强推 Workflow，工具却指出并行本身并不足以成为理由。编写参考甚至鼓励快速检查也派多个代理。只改指导，不改路由：保留显式选择、opt-in、禁用、权限、仅限具名工作流、规模与 token 预算、工具契约、调度和 UI。

## 设计

在 `packages/core/src` 下，替换 `core/workflow-intent.ts` 的通用提醒，不新增注入。方式未指定时，简单修改直接做，少量独立检查用普通工具调用，多阶段扇出并验证、汇总时才考虑 Workflow。`tools/workflow/workflow.ts` 的选择建议仍在现有 opt-in 规则之后；适合不等于授权。`skills/bundled/workflow-authoring/SKILL.md` 指导仅传递各代理所需上下文，串行处理重叠写入。这是建议，不是锁。

## 验收与开放问题

用相邻 Vitest 用例和隔离的 CLI 回环抓包验证。带关键词的错字修改、两次查询和跨包审计都只收到一次相同指导，不进行任务分类。未 opt-in 的审计不收到关键词提醒；禁用工作流后即使带关键词也不投递。确认简短指针不含编写细节，对比文本长度而非计费 token。真实模型是否选得更好仍未测量。
