# Web Shell 回顾 S2：按内容复用

[English](recap-s2.md) | [简体中文](recap-s2.zh-CN.md)

## 问题与范围

重复返回每次都要发起旁路查询。消息计数无法识别编辑，也无法限制长文本。只改 Core 生成、ACP、Daemon 和 SDK/Web Shell 传输。UI 触发、默认关闭、Managed、摘要指令与历史保持不变。

## 设计

- Core 对过滤并裁剪后的可见对话求 SHA-256 得到 `contentVersion`，不依赖时间戳或工具。保留最近至多 30 条消息。含指令和语言的输入文本预算为 8192 个 UTF-8 字节，对字节型分词器是保守 token 上界，不含提供方协议开销。消息间分配空间，保留最近文本。不截断指令；指令耗尽预算则跳过。
- 状态弱绑定于各 runtime 内的 ACP 活会话对象。保留一份成功结果和至多四个不同的在途生成，超额返回 `generation_failed`。内部键包含模型、提供方和实际附加语言的提示。相同在途工作合并；只有 `trigger: 'automatic'` 读取已完成结果。手动刷新。错误不缓存。请求结束与会话回收时释放，不唤醒休眠会话。单次调用使用短于桥接超时的 55s 截止时间，共享在途生成与发起方的单次截止时间解耦（只要仍有活跃等待者就继续执行，直至所有等待者离开、达到 110s 共享上限或会话释放）；HTTP 断开不取消共享工作。
- `session_recap_cached` 与 `session_recap` 并列发布。保留 `sessionId`、可空 `recap`，可选 `contentVersion` 与 `outcome`（`success`、`insufficient_context`、`model_unavailable`、`generation_failed`、`cancelled`）兼容混用版本。仅新能力存在时扩大自动触发。

## 验收与限制

以定向测试和隔离 serve 流量核验请求数、隔离、长输入、重试、取消、旧载荷与能力。重启后有意失去复用。不计划持久化缓存或跨进程取消。无待决事项。
