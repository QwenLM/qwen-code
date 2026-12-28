# Qwen Subscription 推理请求头

[English](subscription-request-headers.md) | [简体中文](subscription-request-headers.zh-CN.md)

## 目标和范围

网关需要按会话、提问轮次和提交端归集普通订阅推理请求。多个端共用 daemon 时，相邻两轮可能来自不同客户端。启动渠道和会话创建端都可能与当前提交端不一致。

本次覆盖 Core 聊天补全链路的普通提问。保持 RUM、会话存储、发给模型的请求体和其他 Provider 行为不变。独立续写和轮中追加接口、子 Agent 根轮次归属以及独立 Harness 链路暂不适配。内部调用沿用原有提示 ID，因此仅按 ID 去重无法准确统计用户提问次数。

## 设计

- Web Shell 在创建工作区客户端时设置宿主标识。每个 SDK 实例的默认端标识在创建后保持不变。浏览器使用 `web`，Tauri 使用 `desktop`，VS Code 在新建和恢复会话时均使用 `vscode`。CLI Attach 使用 `cli`。TypeScript Daemon SDK 的两种提问方法默认上报 `sdk`。单次请求的显式标识优先于客户端实例配置，实例配置优先于 SDK 默认值。Java Daemon SDK 在普通提问的元数据中传递 `sdk`。Web Shell 的普通提问、PR 批量任务和独立 Autofix 任务共用已配置的客户端。没有已知宿主的独立 Provider 使用 `unknown`。绕过 SDK 发送提问的外部适配器需自行转发 `createClient` 收到的端标识。Qwen Live 和消息渠道工作进程使用 `unknown`。
- 普通提问通过现有 daemon 和 Bridge 传递 `_meta['qwen.clientType']`。ACP Session 校验 daemon 请求的值，并将其与调用信息一起保存在本地异步上下文中。缺失或无法识别时使用 `unknown`。该字段由客户端自报，禁止用于鉴权。直连请求根据 CLI 入口或显式渠道识别。共享配置保持不变。
- 启用使用统计时，OpenAI Pipeline 从当前会话获取 `x-qwen-sub-session-id`，从模型调用的 `userPromptId` 获取 `x-qwen-sub-turn-id`，将解析后的端写入 `x-qwen-sub-client-type`。按请求设置参数，SDK 重试和订阅 Provider 的 401 重发均保留原值。订阅 Provider 已限定官方推理地址。跳过无法安全写入请求头的 ID，避免影响推理。

## 验收

检查流式、非流式、401 重发、并发多端、元数据缺失和关闭统计时最终发出的请求头。验证其他 Provider 不新增这些字段。检查 Java SDK 的 HTTP 请求体，在保留原有提问和超时时间的同时携带 `_meta['qwen.clientType'] = sdk`。验证 SDK 保留宿主标识，同一会话换端恢复后按当前端统计。本期无待决事项。
