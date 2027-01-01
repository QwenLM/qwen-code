# TypeScript SDK 的 Inbox 知识预览

[English](inbox-knowledge-client.md) | [简体中文](inbox-knowledge-client.zh-CN.md)

## 动机与范围

现有管理接口可能调用模型或提出变更，不能安全替代只读预览。在管理方法旁增加 `inboxLearning.previewInboxKnowledge(request, signal?)`。学习、调度、持久化、serve 和 UI 均不变。

## 契约

先严格校验请求字段，再发送一次 REST `POST /daemon/inbox/agent/manage/knowledge/preview`。必须指定工作区、事件、明确的用户来源及 1–4096 个字符的非空白文本；仅 `pr_attention` 可带 PR 信号。原文只放在请求体，不记录、不保存。授权仍由 daemon 负责。

逐条核对草稿与提交时的工作区、事件、信号和来源。仅接受供审阅、无证据且不授予权限的结果。拒绝未知字段，避免透传原文或新增权限，因此契约扩展时需要同步更新客户端。透传取消信号；路由不受支持时返回错误，不改走通用管理接口。

## 验收

在 SDK 测试中注入 fetch。验证有效及空预览、非法输入零请求、拒绝不匹配或带权限的草稿、取消，以及 404 仅请求一次。无需真实 daemon 或模型。
