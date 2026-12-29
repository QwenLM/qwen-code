# Web Shell Watch and Fix 轮次阶段进度折叠条

[English](2026-12-18-web-shell-watch-fix-round-strip.md) | [简体中文](2026-12-18-web-shell-watch-fix-round-strip.zh-CN.md)

- **状态**：已实现（`feat/web-shell-watch-fix-round-strip`）
- **日期**：2026-12-18

## 问题陈述

PR #21015 已落地 `/autofix-pr` 命令单行摘要、`autofix_pr` 单个工具紧凑摘要，以及连续无变化巡检轮次的折叠行（`WatchFixCheckCollapseRow`）。但只要 Watch and Fix 轮次执行了实质动作（首轮启动、同步、修复、推送或回复），该轮就不属于“无变化巡检”，对话流中依然会直接铺开 10–50 行原始编排工具调用（`tool_search`、`autofix_pr`、`cron_*`、`.qwen/tmp/autofix-pr-*` 读写以及修复子代理调用），难以一眼看清当前阶段与关键产出。

## 目标与范围边界

- 将活跃及已完成的 Watch and Fix 轮次中的底层编排工具归并收折为一条紧凑清晰的 **4 阶段进度条**（`同步检查 -> 修复验证 -> 推送回复 -> 看守中`），直出结构化结果标签（PR 徽标、推送短 SHA、解决线程数、重跑 CI、需人工数、看守/结束状态、阻塞/错误状态）。
- 始终保留所有用户可见的 assistant 回复、任何待审批（`pendingApproval`）工具、失败报错工具以及运行中的修复子代理，绝不折叠隐藏。
- 支持一键点击（及键盘 Enter/Space）展开查看全部原始工具调用，并在搜索或定位命中折叠项时自动展开。
- 与 `WatchFixCheckCollapseRow` 严格互斥，不影响既有连续无变化检查的折叠逻辑。
- 严格控制 `MessageList.tsx` 净增行数（+17 行），保证 `dist-managed-host` 与 `dist/transcript.js` 零 daemon 运行时依赖。

## 方案设计

- **`watch-fix-round-progress.ts`**：纯数据投影模块，识别 `/autofix-pr`、`tick` 与 `after-fix` 轮次，归类底层编排工具（兼容旧 `tool_call` 包装与 `parallel_agents`），推导 4 阶段状态机，同时消费 `status`/`cron_create` 与 `round-finish` 字段（`watchActive`、`adopted`、`plan_data.needsHuman`），提取净化后的结果标签，并在混合 `tool_group` 含待审批或失败工具时安全拆分保留。
- **`WatchFixRoundCard.tsx` + `WatchFixRoundCard.module.css` + `watch-fix-round-messages.ts`**：支持五语（`en`、`zh-CN`、`zh-TW`、`ru`、`ar`）的紧凑进度条组件，采用 Web Shell 语义 token 与缩放字号 token（`0` 处 raw-px `font-size` 违规）。
- **`WatchFixCheckCollapseRow.tsx` + `WatchFixCheckCollapseRow.transcript-stub.ts` + `MessageList.tsx`**：统一协调检查折叠与轮次阶段折叠，通过 transcript stub 隔离确保静态导出产物不打包 `WatchFixRoundCard`。

## 验证计划与验收标准

- 单元与 DOM 集成测试（`watch-fix-round-progress.test.ts`、`WatchFixRoundCard.test.tsx`、`MessageList.watch-fix-check-collapse.dom.test.tsx`、`watch-fix-check-collapse.test.ts`、`WatchFixCheckCollapseRow.transcript-stub.test.ts`）全部通过。
- 构建产物与边界守卫（`build-artifact.test.ts`、`sidebar-core/boundary.test.ts`、`care-mode-build-artifact.test.ts`、`dist-managed-host` 零 daemon 检查、`dist/transcript.js` 隔离检查、`raw-px-font-size-ratchet.test.ts` 0 新增违规）全部通过。
- `npm run build --workspace=@qwen-code/web-shell`、`npm run build:managed-host --workspace=@qwen-code/web-shell` 与 `npm run typecheck --workspace=@qwen-code/web-shell` 退出码均为 0。
