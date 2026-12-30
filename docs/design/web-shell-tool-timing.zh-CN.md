# Web Shell 普通工具计时（A1）

[English](web-shell-tool-timing.md) | [简体中文](web-shell-tool-timing.zh-CN.md)

## 问题与范围

SDK 归约器用 `createdAt` 和 `updatedAt` 记录客户端观察和修改时间。重开会话时，两者之差是加载而非执行耗时。SSE 游标不能证明实时送达。仅修正 `packages/web-shell/client/adapters/{transcriptToMessages,messageTypes}.ts` 中的普通工具，不改 SDK、UI，不做 A2。

## 决策

终态提供可选 `durationMs`：优先采用有限非负的服务端耗时（含零），否则用有序的服务端 `completedAt` 减去 `startedAt`。优先以起点定位区间，否则从完成时间倒推。没有锚点时仅保留耗时，不虚构日期。耗时未知时只保留已知完成时间：单独给起点会使耗时格式化一直算到当前。活跃调用保留实时起点回退，不给结束时间。

按调用 ID 整体合并普通终态时间，不把权限占位起点与服务端终点配对。保持消息顺序和时间戳、代理和后台生命周期以及回答时间不变。Todo 和工作流可用服务端端点或回退到消息时间。缺少可靠计时的旧终态调用不再给出误导性估算。

## 验收与开放问题

运行适配器与下游定向测试，覆盖不同接收时间的 SDK 归约、无效和缺失字段、零值、取消、权限合并和后台更新。重开后测得耗时应相同，状态和顺序不变。无开放问题。
