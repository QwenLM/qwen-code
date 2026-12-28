# Inbox Agent S4：Web Shell 只读分诊

[English](inbox-agent-s4.md) | [简体中文](inbox-agent-s4.zh-CN.md)

## 问题与范围

事件收件箱根据会话卡片和 daemon 问题生成本地队列。逐个阅读会话难以应对大量事件。在原工作台内按需打开助手，不增加页面或会话头部入口。保留队列筛选、选择和原有侧栏会话。服务端接线、策略、执行及确认不属于 S4。

## 设计

- `packages/sdk-typescript` 复用鉴权 daemon REST，不依赖当前会话。收件箱挂载时 GET `/daemon/inbox/agent` 获取 `models[{id,label}]` 和 `messages[{role,text}]`。响应不可用或无模型时保持原界面。发现能力不轮询、不调用模型。
- `packages/web-shell` 在提交前告知：仅手动分析或提问才将**所有授权工作区**的事件摘要发送至所选模型，不受筛选限制。同路径 POST `modelServiceId` 和可选的 `question`。请求中禁止重复提交，失败保留草稿。关闭取消客户端等待，不保证服务端停止。响应带 `reset`（服务端开启全新上下文）时替换本地消息，否则追加已校验轮次；切换模型或追问失败后保留先前历史，直到下次分析成功。
- 以纯文本显示 `answer`、历史及最新的 `groups[{title,reason,disposition,eventIds}]`，按 `human`、`watch`、`info` 排序。仅从同次响应的 `events[{id,version,kind,workspaceId?,sessionId?,summary,occurredAt}]`（时间为纪元毫秒）解析引用。不解释指令或传入聊天框。
- 服务端 ID 不等于队列 ID。要求可信工作区 ID 和会话 ID，缺少定位信息时禁用。侧栏预览使用 `workspaceById().getSessionTranscriptPage()` 和只读模式的 `WebShellTranscript`（最近 250 条事件），不连接活会话，不回退主工作区。窄屏返回先回到分析，再回队列。

## 验收与集成

SDK 测试验证鉴权与载荷；Chromium 验证发现失败、主动选模、追问、纯文本、原会话定位、队列保留和窄屏返回。集成方 daemon 负责授权、保留历史及保证单次响应内事件 ID 唯一。历史不含分组，只有新分析提供来源链接。
