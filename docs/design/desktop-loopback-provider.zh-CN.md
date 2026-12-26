# 在 Desktop 中使用本机 OpenAI 兼容模型

[English](desktop-loopback-provider.md) | [简体中文](desktop-loopback-provider.zh-CN.md)

## 问题与范围

[问题 #18717](https://github.com/QwenLM/qwen-code/issues/18717) 反馈，Desktop 的自定义提供方支持本地服务，但保存时会拒绝本机地址。守护进程在安装提供方之前校验 URL。若每次启动 Desktop 都启用 `--allow-private-auth-base-url`，其他监听器也能接受私网目的地址。

## 设计决策

`POST /workspace/auth/provider` 继续使用已有的主工作区写入流程和严格鉴权。以启动时保存的环境为准，客户端声明或工作区设置无法启用该例外。必须同时满足 `QWEN_CODE_DESKTOP=1`、监听回环地址、强制 Bearer 认证、非托管模式以及请求来自主监听器。即便共享同一个应用，Local Control 和 Remote Access 也使用独立监听器。

对于 `custom-openai-compatible` 的 OpenAI 协议（包括默认选择），允许解析后的 HTTP(S) 主机为 `localhost`、`127.0.0.1` 或 `[::1]`。仍然拒绝 URL 内嵌的凭据。操作者可以将模型请求发到本机服务，因此需要信任该服务。此例外不适用于语音、图像、辅助模型和视频用途、预置提供方或其他协议。已有的私网 URL 开关保持独立，提供方持久化及运行时同步流程保持不变。

## 验证

使用 Desktop 启动参数和隔离的用户目录。用每个允许的主机地址保存本机模型，并检查持久化的 URL。缺少认证凭据时应鉴权失败，URL 内嵌凭据时应校验失败。确认其他私网地址、普通守护进程和次级监听器仍受原有限制，显式启用私网 URL 的选项仍然生效。
