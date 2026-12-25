# 在工具调用之间保留 Claude thinking

[English](2026-09-24-anthropic-thinking-binding.md) | [简体中文](2026-09-24-anthropic-thinking-binding.zh-CN.md)

## 问题

Claude Opus 5.5 在工具调用续接时返回了 400 `Invalid signature in thinking block`。成功响应中的带签名 thinking 以两个换行结尾，但历史合并删掉了换行，同时保留了签名。后台 MCP 发现还在两次请求之间改变了工具声明，导致 thinking block 所绑定的对话前缀发生变化。

## 改动

合并历史时逐字节保留 thinking 文本，包括文本为空但带签名的块。`trim()` 仅用于丢弃没有签名的空文本。

在 Claude 5.x 系列中，Opus、Sonnet 和 Haiku 5.5+ 以及 Fable 5.1+ 的 adaptive 请求从首轮起同时发送 `thinking.block_binding.prefix_mismatch_behavior: "drop_block"` 和 `thinking-binding-controls-2026-08-01` beta header。Mythos 是否支持该控制项尚未得到确认，因此不在此范围内。当前缀变化时，服务端可以丢弃不匹配的块，各轮请求的设置保持一致。若 Anthropic 兼容代理明确拒绝 `block_binding`，则不带该字段重试一次，并在该生成器后续请求中省略它。

冷压缩会替换系统提示、移除工具并关闭 thinking，因此无法发送绑定控制项。上述模型使用原生 Anthropic API 时，仅从冷压缩请求的历史副本中移除带签名的 thinking 块，保留可见回答和原始历史。

## 验证与限制

单元测试覆盖末尾空白、空文本签名块、无签名纯空白块、工具声明变化、四个受支持的模型系列、Mythos 的排除规则，以及普通和流式请求中的代理拒绝。冷压缩测试验证原生请求会在保持 thinking 关闭的同时移除已绑定的 thinking 块，也覆盖了单独指定压缩模型的情况。

全新 Opus 5.5 交互会话原样回放了带签名 thinking 的末尾换行，并完成了工具调用续接。交互测试期间工具声明保持不变，工具声明变化由请求构造测试覆盖。拒绝绑定控制项的代理仍无法从真正的前缀不匹配中恢复。若持久化的 thinking 文本已被改动，请开启新会话。
