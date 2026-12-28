# Web Shell 子会话提醒

[English](sub-session-attention.md) | [简体中文](sub-session-attention.zh-CN.md)

## 问题与范围

历史失败会让输入框标签一直显示，中断也算作失败。确认只消除提醒，不改守护进程记录。不包含重试、推断恢复或跨设备同步。

## 设计

- `sub-session-fleet-model.ts` 分离执行标签与提醒，区分失败、中断、失联和取消。等待输入优先；取消无需确认。
- `ComposerTaskChips.tsx` 支持逐条或批量确认当前异常，保留活动任务。只在本地保存带作用域的任务标识与执行版本，不保存提示词。查看或打开不等于确认。
- `SubSessionFleetPanel.tsx` 将已确认异常折叠到历史中，原始记录仍可打开。控件文案放在 `monitor-messages.ts`。

## 验收

验证重新挂载、父会话隔离、后续失败、等待与运行混合、历史跳转。存储不可用时刷新可能丢失确认，但不能隐藏新异常。无待定协议问题。
