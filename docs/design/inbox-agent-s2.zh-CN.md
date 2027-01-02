# Inbox Agent S2：受限会话

[English](inbox-agent-s2.md) | [简体中文](inbox-agent-s2.zh-CN.md)

## 缺口与范围

工作区代理携带的指令和能力不应由 daemon 级收件箱继承。`packages/cli/src/serve/inbox/conversation*.ts` 提供独立文本引擎，不涉及 HTTP 路由、事件采集、分诊指令、执行动作或 UI。

## 契约

HTTP 适配器每轮创建 `createInboxConversation`，传入已校验的内存 `messages`，不传 `stateDir`，因此不读写对话文件。独立可恢复模式则使用已存在的私有 `stateDir`，每个 daemon 一个实例，其文件生命周期见下文。两者均传入可信 `getConfig`（仅 daemon 模型提供方、协议映射和环境）及 `getContextKey`。不得合并工作区设置。`listModels()` 只返回 ID 与标签。仅显式 `run({modelServiceId,prompt,signal})` 发送数据。使用注册表 ACP ID 与核心凭证解析，仅支持指定专用 envKey 和显式 HTTPS 或回环 HTTP 地址的 OpenAI 聊天渠道。不接受任意 URL、重定向、提供方附加参数、默认选择、工具、hooks 或系统消息。其他协议需独立适配。

## 隔离与限制

调用方必须审核提示词权限，提供稳定非空的数据与授权版本，在过期或撤权时变更版本（跨重启也适用），失效时立即调用 `clearContext()`。该方法取消在途请求并删除快照。版本不可用时拒绝使用。提交前复核绑定；已发送数据无法撤回。绑定渠道、凭证和版本；从首个请求起 30 分钟整链过期，避免摘要续期。单个原子私有 0600 明文快照保留 6 对成功轮次，每段文本 UTF-8 最多 32 KiB。仅支持单写者，无跨进程锁或后台清理。

## 验收

用回环假提供方检查静默枚举、精确请求内容、恢复、隔离、历史上限、取消、60 秒超时、并发拒绝和安全失败。版本生成和 daemon 生命周期由集成方负责；不会自动调用。
