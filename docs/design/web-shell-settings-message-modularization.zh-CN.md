# Web Shell Settings：SettingsMessage 模块拆解

[English](web-shell-settings-message-modularization.md) | [简体中文](web-shell-settings-message-modularization.zh-CN.md)

状态：已在本地实现（2026-12-17）

## 问题与范围

`SettingsMessage.tsx` 在拆分起点已膨胀至 2,470 行，当前 `main` 上为 2,684 行（超过 `scripts/ts-file-size-ratchet.mjs` 的 2,000 行软上限），把纯格式化、输入基元、分类导航、工具栏与行渲染都混在一个文件里。每次设置改动都要触碰同一文件，评审成本高，并行切片也极易冲突。

相关的静态审计还指出 `settings.ts` 的 4 个 alias（`setting:code-mode-only`、`setting:unified-agent-loop`、`setting:event-bus-agent-loop`、`setting:streaming-tool-dispatch`）对应已下线的 schema key。但在当前基线上核查发现，这 4 个 key 仍定义在共享设置 schema 中（`TOOL_MODE_SETTINGS.mode`、`AGENT_LOOP_EXPERIMENTAL_SETTINGS.unifiedAgentLoop`、`eventBusAgentLoop`、`streamingToolDispatch`）且 `showInDialog: true`；daemon 会下发它们，Web Shell 也会渲染其本地化标签与选项。因此它们及其翻译都是活文案，本变更不删除任何 alias 或翻译词条；alias 继续作为公开 `WebShellSettingItemId` 兼容契约保留。#17045 的 K 块之后从 schema 中删除了 `unifiedAgentLoop` 和 `eventBusAgentLoop`，这两个 alias 及其翻译也随之删除。

### 目标

- 在保持行为完全一致的前提下，将 `SettingsMessage.tsx` 拆到 `packages/web-shell/client/components/messages/settings/` 下的聚焦模块中，并把主文件控制在 1,000 行以内。
- 保持既有公开导出（`SettingsMessage`、`SettingsMessageSettingsState`、`formatSettingLabel`）不变。

### 非目标

- 不改变设置作用域策略、工作区模型管理、移动端布局、搜索/筛选行为或 daemon 路由。
- 不移除仍然生效的设置 alias 或翻译词条。

## 设计

在 `packages/web-shell/client/components/messages/settings/` 下做行为等价抽取：

- `settings-formatting.ts`：设置/作用域类型、隐藏/实时/子对话框 key 集合、本地项 ID、分类展示辅助、标签/描述/选项/取值格式化、作用域辅助、全局告警解析，以及页面 item/category 类型。
- `settings-categories.ts`：分类构建、搜索/已修改筛选、已修改计数，以及当前分类行选择（`activeRows`、`auxiliaryRows`、`advancedRows` 与各卡片可见标志）。
- `SettingsRow.tsx`：`CategoryIcon` 与 `SettingsRow`。
- `SettingInput.tsx`：`SettingInput`、`PercentThresholdInput`（合并 main 时移植的自动压缩阈值百分比输入）与 `applyCommitResult`。
- `SettingsCategoryNav.tsx`：桌面/移动端分类导航、溢出测量（`ResizeObserver` + scroll 监听）与当前分类 `scrollIntoView`。
- `SettingsFilterToolbar.tsx`：作用域标签页、工作区选择器、重启提示、搜索框、「仅看已修改」开关与 Care Mode 快捷开关。
- `SettingsPageRowItem.tsx`：单行分发器（`SettingsPageRowItem`、`settingsPageItemKey`），覆盖本地行、卡片、设置行、设置控件分发与重置按钮。

`SettingsMessage.tsx` 只保留 props、状态/副作用、作用域切换与整体布局，重新导出 `formatSettingLabel`，行数从当前 `main` 合并基线的 2,684 降至 1,015。所有既有 `SettingsMessage*.test.tsx` 套件使用同一公开入口与未变导出；合并 main 带入的上游改动也完整保留在拆出的模块中：`context.autoCompactThreshold` 百分比控件及其默认值格式化（#18904），浏览器外观/主题预设、外观感知标签与搜索和 `localAppearance` 守卫（#21049），以及品牌名/Logo 校验、审批模式复选、推理强度占位文案与放开的 worktree/hide-tips 设置（#21043）。

上面记录的死设置文案核查（P2-2b）结论是 4 个 key 均有效，因此不删除任何 alias 或翻译。

## 约束与验证

- `SettingsMessage.tsx` 保持在 1,000 行左右（合并上游 #21043/#21049 后为 1,015 行），且 `App.tsx` 不增长。
- 通过既有 `SettingsMessage*.test.tsx` 套件、设置页 DOM、作用域策略、搜索/重置、移动端导航与 i18n 校验覆盖行为等价。
- CLI 中扫描 `SettingsMessage.tsx` 里 `HIDDEN_SETTING_KEYS` 的守卫测试改为指向 `settings-formatting.ts`（这些 key 集合的新归属模块）。
- 验证执行：web-shell typecheck、聚焦 vitest 套件、Prettier、Oxlint、TS 文件体积棘轮与 diff 范围测试体积检查。

## 验收标准

- `SettingsMessage.tsx` 低于 1,000 行，行为不变且既有导出保留。
- 既有设置相关测试全部通过；lint、typecheck 与文件体积门禁零错误。
