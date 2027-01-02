# 桌面版 RPM 签名

[English](19303-desktop-rpm-signing.md) | [简体中文](19303-desktop-rpm-signing.zh-CN.md)

## 目标

Fedora 和 RHEL 用户需要在安装前验证下载的 RPM。Tauri 更新器通过独立签名验证文件，RPM 则读取包内的 OpenPGP 签名。

## 发布流程

官方仓库的 RPM 构建在 `dry_run=false` 时使用 `production-release` 环境，不创建部署记录。编译应用时不传签名凭据，避免 Cargo 构建脚本继承密钥。打包时将 `TAURI_SIGNING_RPM_KEY` 和 `TAURI_SIGNING_RPM_KEY_PASSPHRASE` 传给 Tauri。Tauri 先签署 RPM，再生成更新器签名。此后修改 RPM 会使更新器签名失效。

普通演练和其他平台均不接收这两个密钥参数。若任一密钥参数缺失、签名失败，或任一 RPM 未通过仓库公钥验签，则阻止正式发布。随已签名的安装包发布公钥，并将公钥纳入发布校验和。干净环境安装检查以仓库中的公钥为信任依据。用户仍需核对公钥指纹，并将公钥导入自己的 RPM 密钥环。

## 只验证签名，不发布

在 `QwenLM/qwen-code` 仓库的 `main` 上手动运行 `Desktop Release`。要求 `qwen_code_ref=main`，实际构建固定使用触发时的 `github.sha`。选用独立的预发布版本号，例如 `0.29.10-verify.1`，并设置 `verify_only=true`、`dry_run=false`、`draft=true`、`prerelease=true`、`clobber=false`、`electron_bridge=false`。

验证使用真实签名凭据和 Apple 公证服务。两项 RPM 密钥参数均为必填项。Windows 缺少证书时仍会发出警告。每台构建机都用生成的文件验证对应的 Tauri 更新签名。Fedora 和 RHEL 的构建机分别在干净容器里验签并安装 RPM。仅将同名空文件和已验证签名的 SHA-256 摘要保留一天。正式发布使用的清单生成器利用这些摘要核对全部九个更新目标的结构。验证清单无法用于安装更新。

验证使用独立队列，不上传安装包，不创建 Release 或标签，不更新稳定版清单，不写入 OSS，也不发布 npm 包。这个模式无法验证真实的发布上传或 OSS 分发。普通 `dry_run` 跳过签名。以 `dry_run=false` 触发、又未启用 `verify_only` 的草稿与 clobber、正式发布共用同一队列，仍会将安装包上传到 GitHub Releases 和 Actions，因此只设 `draft=true` 并不保密。

## 验收

发布前，两个目标发行版都应接受项目密钥签署的包，拒绝未签名或签名不匹配的包。更新清单仍须为两个 RPM 分别指定对应的更新器签名。使用不带发布凭据的演练验证原有流程。保持 Apple 签名、Windows 签名和应用标识不变。
