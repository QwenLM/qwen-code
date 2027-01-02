# 显示禁用 Hook 的配置来源

[English](hooks-list-disabled-scopes.md) | [简体中文](hooks-list-disabled-scopes.zh-CN.md)

## 问题

用户配置可以禁用项目中定义的 Hook。`qwen hooks list` 第一列标明定义来源，但 `disabled (hooks.disabled)` 没有说明哪些配置文件包含匹配项。用户需要在修改前知道应该检查哪些配置。

## 提案

在面向人的列表中显示类似 `disabled (hooks.disabled in user, workspace)` 的状态，保留定义来源的位置。在 `packages/cli/src` 下的 `commands/hooks/list.ts` 和 `common.ts` 中使用同一份配置快照，复用 `enable` 已有的 `scopesStillDisabling` 查询。每个匹配的来源只显示一次，区分 `systemDefaults` 与 `system`。仅在显示的原因是 `hooks.disabled` 时查询来源。

## 边界与验证

[原始需求](https://github.com/QwenLM/qwen-code/issues/21575#issuecomment-7881215889)涉及 `qwen hooks list` 的文本输出。根据[审阅建议](https://github.com/QwenLM/qwen-code/pull/21595#discussion_r4996605192)，`qwen hooks enable` 在提示哪些配置仍禁用该 Hook 时也使用相同的来源名称。当两个系统配置文件同时生效时，提示从 `system, system` 改为 `system, systemDefaults`。

全局禁用和工作区信任仍具有更高优先级。Hook 执行、配置写入、JSON、`hooks doctor` 和交互界面的行为保持不变。工作区配置不得禁用用户 Hook。在 `list.test.ts`、`toggle.test.ts` 和隔离的 CLI 测试中验证按键和名称匹配、多个来源同时生效，以及启用 Hook 后仍然生效的禁用来源。
