# 技能激活诊断

[English](skill-activation-diagnostics.md) | [简体中文](skill-activation-diagnostics.zh-CN.md)

## 问题与范围

成功的技能结果混合了指令与提示。客户端不应解析正文或复制其中的路径、参数或错误。本改动止于 Core `ToolResult`，客户端桥接和展示另行处理。不改变提示词、请求或权限策略。

## 契约与决策

`tools.ts` 增加可选的 `skillActivation`。在 `skill.ts` 中，查询命中与未命中都用 `kind: query`，代理命令用 `command`，文件技能加载用 `loaded` 或 `reused`。仅文件技能包含已知的 `source`（`bundled`、`project`、`user`、`extension`）。失败时省略整个对象。

`skill-utils.ts` 在现有判断分支中为跳过的授权或钩子记录固定摘要。它反映注册尝试，不承诺后续授权。去重不算失败。复用已有 MCP 结果和可恢复的激活告警，不复制动态文本。省略空的 `warnings`，复用时重新计算。元数据绝不包含技能名、指令、路径、参数、服务器名、规则、钩子命令或异常文本。

## 验证与验收

对查询、命令、首次和重复加载、信任变化、管理器不可用、缺失 MCP 依赖及可恢复的激活错误核对完整对象。告警不得设置失败状态。前后对比隔离 CLI 的模型正文和查询行为。主要风险是元数据过时或过于详细，不从前置声明推断实际授权。Core 无待决问题。
