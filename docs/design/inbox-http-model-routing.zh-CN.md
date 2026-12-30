# Event Inbox HTTP 模型路由（#22553）

[English](inbox-http-model-routing.md) | [简体中文](inbox-http-model-routing.zh-CN.md)

## 边界

Inbox 与 Supervisor 共用的模型发现接受 HTTPS 和数字回环 HTTP。只有 Inbox 问答与决策可以额外使用显式选择的已配置 HTTP 渠道。明文传输会向网络观察者暴露提示词与密钥，优先使用 HTTPS。

## 设计

仅在用户设置中配置 `{"serve":{"inboxHttpModelBaseUrls":["http://models.example:8080/team/v1beta"]}}`。Settings 剔除仓库授权。Serve 在启动和实时读取时均取已完成环境变量展开的用户层列表，不取合并列表。逐字匹配完整配置地址，包括端口和路径。禁止通配、用户信息、查询、片段和重定向。

Inbox 发现将不透明的 `inbox-http:` ID 绑定到协议、模型、渠道与端点，标签中体现主机与授权路径。将返回的 ID 用作 `modelServiceId`，不通过裸名、快速模型或列表顺序推断。拒绝重复声明及过期的写入选择；读取时清除已失效的模型 ID，使撤销授权后设置编辑器仍可使用。解析默认模型前先排除 HTTP 路由。HTTP ID 不可用作会话执行模型。Supervisor 和受限执行保持现有策略。不新增通信字段。

## 验收

用合成同名双渠道 Gemini 和模拟 fetch 验证只有选中端点收到自己的密钥，撤权或歧义时不发送，失败不改投其他渠道。检查受信任仓库隔离、默认值、Supervisor、HTTPS 与回环。不使用真实 Daemon 或凭证。
