# 内部 EXTERNAL 文本消费（A3）

[English](managed-external-text-hosted.md) | [简体中文](managed-external-text-hosted.zh-CN.md)

## 边界

[A2](managed-external-text-queue.zh-CN.md) 暂存快照，不产生可执行提示。本次只实现两个内部原语。不增加准入路由、不宣告能力、不改变普通附件、不读取 Worker。完成已认证写者交付及崩溃结算前禁止启用。

## 选择与顺序

`ExternalTextDispatch` 要求可信租户、操作者、会话、命令键、引用与目标。持会话锁核对 A2 精确回执、字节、当前私有作用域和上下文。只支持直接授权且冻结 ID 和版本匹配的模型，拒绝目录或隐式选择。仅允许尚未尝试提交、处于 ACCEPTED 且只含对应消息与请求摘要的无正文指针的 Turn。拒绝暂停、普通积压和竞争活动 Turn。其他暂存项不参与排序、不推进侧查询。会话锁串行选择，不创建 Turn。返回快照前提交消息与 Turn 栅栏。回复丢失后即使重启也拒绝再次领取。锁竞争或死锁失败整体回滚，不消费暂存项。

目标 wire 映射携带由 Turn 模型列通过普通 Turn 相同的 `selectionPayload` 编码生成的冻结 `modelSelection`，并要求 `hostCatalog`（直接授权）。null 字段和字面 `null` JSON 一律以 409 拒绝。锁定行读回的租户、会话、Turn、prompt 与模型 ID 也必须与请求 ID 做 Java 字符串精确相等比对（SQL 排序规则会忽略尾随空格）。领取后队列再次 `reconcile` 时可能置 `is_paused=TRUE`；普通 `resume` 拒绝，未选 `external_held` 行本身不变。

## Hosted 与恢复

`hosted-external-text` 消费可信单次交付，不接受提示标志。独立核对目标及封闭快照，用 `parseHostedModelSelection` 校验 `modelSelection`（匹配 `modelId`/`revision`），再将文件元数据与准确正文作为分开的输入块连同完整 `modelSelection` 交给 `runHostedHarnessTextTurn`，使 host-catalog 路由、冻结上下文与推理配置与普通 Turn 一致。仅允许全新纯文本调用，不带工具、钩子、历史或请求持久化。传输重试不变。普通输入解析与恢复提示均不接受该格式。普通 `turn.ts` 发布预备请求并可恢复，禁止将此操作接入该路径。Core 仍会在内部输入块前加标准系统提醒并做本次内存内的 turn-budget 记录。未来桥接必须绑定写者租约、复核即时授权、持久停驻结果未知的派发，并在启用准入前阻断接管、未启动、已保存请求和普通准入路径。

## 验证

隔离 MySQL 8.4 验证绑定、重放、并发单胜者与拒绝。离线捕获带唯一标记的 Hosted 客户端首次请求，与普通输入对照，拒绝恢复和损坏并统计调用数。本地跨进程检查使用真实 Java 进程、管道与 MySQL 配回环 HTTP 模型端点。这些不替代准入集成。
