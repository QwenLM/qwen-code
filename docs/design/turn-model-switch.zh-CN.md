# 在轮次恢复时切换模型

[English](turn-model-switch.md) | [简体中文](turn-model-switch.zh-CN.md)

## 问题与范围

重试保留原输入，继续依赖 daemon 的中断状态。两者均不能就地选用其他模型。工具失败不能证明模型失败。Managed 待发送消息重投没有等价的轮次恢复能力，保留原控件。不自动容灾，不改默认值。

## 设计

App.tsx 在记录尾部为当前可重试的模型流或服务商错误展示 TurnModelSwitch。SessionRecoveryBanner.tsx 在 daemon 允许继续的中断场景展示该入口。保留两项原操作。使用会话可见模型目录，副作用未知时也必须明确确认。委托原处理器，保留取消确认、重试身份、附件与幂等性，不重建提示词。

调用 setSessionModel 时第四参为 `{ persistDefault: false }`。收到响应不代表生效：必须由同一归属的 sessionContext 确认目标选择器完全一致、sessionStatus 确认空闲，并且恢复资格未变。拒绝过期、忙、待生效、失败和重复操作。读回与准入不是跨客户端原子事务，最终以服务端准入为准。

## 验收与开放问题

检查桌面和窄屏布局、取消、切换竞态、错误选择器、工具错误和每次确认仅派发一次。在隔离 daemon 上验证。没有待定协议变更。
