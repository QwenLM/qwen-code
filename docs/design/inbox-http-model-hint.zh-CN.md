# Event Inbox 模型连接提示（#22553）

[English](inbox-http-model-hint.md) | [简体中文](inbox-http-model-hint.zh-CN.md)

## 问题与范围

调度设置列出可用的决策模型和新会话模型，不提供其他模型缺失的原因。不能根据空列表或部分列表诊断连接问题。

## 设计

在 `InboxSchedulerSettings` 的两个选择器下方共用一个默认收起的原生折叠提示，列表为空时也保留。六种语言均使用 `inbox-settings-messages.ts` 的静态文案。默认优先使用 HTTPS；仅 `127.0.0.1` 和 `[::1]` 例外，其他 HTTP 基础 URL（包括 `localhost`）必须在用户级 `serve.inboxHttpModelBaseUrls` 列表中获得精确授权。HTTP 会以明文暴露凭证和事件内容。

授权由后端执行。`inbox-http:` 路由仅供决策选择，从新会话选项中排除，并阻止提交失效的会话选项。提示不插入端点或密钥，不更改设置，不启用 HTTP，也不扩展 SDK。

决策模型选择器以调度设置返回的 ID 为准。对于 HTTP 路由，按完整 ID 匹配 Inbox 模型列表中的标签，方便用户区分渠道。即使模型列表顺序发生变化，保存时仍提交原始 ID。

## 验收

使用合成的空列表和非空列表，验证键盘展开与收起、窄屏换行，确认不触发编辑、预览或保存回调。检查六种译文，确保不显示 URL，也不对具体模型作出诊断。
