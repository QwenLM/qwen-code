# 按发布 runner 的架构选择 ossutil

[English](2026-12-21-ossutil-runner-architecture.md) | [简体中文](2026-12-21-ossutil-runner-architecture.zh-CN.md)

## 范围

[#20375](https://github.com/QwenLM/qwen-code/pull/20375) 为 CLI、Desktop、Live Host 的 OSS 镜像及 Managed Runtime 发布任务增加了可选的 x64 路由。这四个任务仍依赖 x64，因为安装的是 amd64 版 ossutil 归档。Managed Runtime 的 Maven 构建仍使用托管 runner，不在本次范围内。

## 设计

仅当官方仓库的 `ECS_RELEASE_HOST_RUNNER_ENABLED` 为 `true` 时，这四个任务才匹配现有的 Linux 发布标签，不再限制架构；其他情况下仍回退到托管 runner。本次不修改开关、runner 注册、发布环境或阿里云 OIDC 配置。

四个任务都在申请阿里云 STS 凭据前，从 `github.com` 上的 `github.workflow_sha` 提交获取共享安装脚本。这样手动重跑旧发布标签时，不会从标签的 checkout 中读取缺失或不同版本的脚本。安装脚本通过 `uname -m` 选择固定的 ossutil v1.7.19 归档，遇到不支持的架构或摘要不匹配时终止；通过二进制冒烟检查后，才把临时安装目录加入 `GITHUB_PATH`。amd64 摘要不变；ARM64 SHA-256 来自对阿里云 CDN 对应版本下载内容的独立计算，不是厂商签名校验值。三个镜像在原有的 x64 路径上继续支持 `OSSUTIL_URL` 和 `OSSUTIL_SHA256` 覆盖配置。ARM64 使用内置固定值，避免现有的 x64 覆盖配置选错二进制。Managed Runtime 在两种架构上均只使用内置固定值。

## 验证与启用

验证四个任务仍可回退到托管 runner，安装脚本能选择两种归档并拒绝校验失败的内容，且仅在冒烟检查通过后设置任务内的可执行路径。启用开关前，使用获准执行发布的 runner 安装 ossutil，并用测试凭据执行 `ossutil config`，不上传任何内容。确认发布池现有的信任要求，以及其他共用此开关的任务仍有合适的 runner 容量。如果不满足这些要求，就保持开关关闭。
