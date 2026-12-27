# Daemon Status 每日用量

[English](usage-day-history.md) | [简体中文](usage-day-history.zh-CN.md)

## 问题与范围

周期图和悬停提示不方便触屏连续对比。显示最近 7 或 30 天并支持单日查询。不做周期翻页、热力图导航和环比。

## 设计

给 `/usage/dashboard` 与 TypeScript SDK 增加可选 `date`（daemon 本地 `YYYY-MM-DD`，今天至 365 天前，与账本范围一致）。按 daemon 时钟解析 `date=yesterday`，回显实际日期并拒绝非法日期。若 daemon 忽略日期，SDK 会拒绝该历史查询结果。`usage-dashboard-service.ts` 同步过滤总量、模型、技能与每日点；热力图及新增的 `recentDaily`（30 天）始终截至今天。复用数据源缓存，分隔结果键，避免第二次历史请求。

`UsageDashboardTab` 以近期序列末日为今天。每日行、昨天、日期框和前后日箭头切换同一份概览与模型明细。保留零用量日，区分缺值，避免错标过期响应。旧 daemon 无近期序列时保留周期视图。

## 验收

检查日期边界、结果缓存隔离和原周期查询。宽窄屏均无需悬停即可查看倒序列表、切换七天和三十天并验证单日总量、模型和技能变化。无待决事项。
