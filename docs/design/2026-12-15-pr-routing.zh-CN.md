# 按模块分配 PR

[English](2026-12-15-pr-routing.md) | [简体中文](2026-12-15-pr-routing.zh-CN.md)

## 范围

PR #20705 同时修改了 Serve、Managed Runtime 和 Managed Agent Server，却只命中通用 Core 池。新增 29 条模块路由，保留 Issue 标签分配、Goals、Agents、Harness 和通用 Core 兜底。PR 只按路径分配，版本线和 needs-info 规则仍由 Issue 流程处理。

## 选择规则

在全部变更路径中选取最长的匹配字面前缀，等长时按配置顺序选择。末尾的 `*` 表示文件名前缀，例如 `packages/core/src/tools/mcp*`。因此，单个文件的精确匹配可能优先于其他目录的大量文件。

排除作者和无法确认有写权限的候选人。Web Shell 的两名负责人都符合条件时一起指派。没有合格主负责人时，按顺序尝试候补，再考虑下一个匹配区域。Core 和 Harness 公共池保留按未关闭 Issue 数量反向加权的逻辑。已有配置内的负责人获派或提交了未撤销的评审时，仍跳过后续写入，部分指派成功后也适用。

## 验收

模拟 GitHub 响应重放 #20705，预期首选 doudouOUC，不可用时依次选择 wenshao、yiliang114。检查 Web Shell 是否一次请求完成共派、排除作者并报告部分成功。运行 PR 和 Issue 分配测试，确认路径和标签互不干扰。
