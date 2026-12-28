# 可选的 Bun AOT 安装包

[English](./bun-aot-preview.md) · [简体中文](./bun-aot-preview.zh-CN.md)

## 范围

[#21268](https://github.com/QwenLM/qwen-code/issues/21268) 中直接运行二进制文件的测试未覆盖安装、外部工作进程和升级。保留现有 npm、经典 Node 和 OpenTUI 包。在目标主机上构建，支持 Linux x64、Linux arm64（glibc）以及经 Apple 签名与公证的 macOS arm64。Windows 仍需实现 Bun PTY。

## 目录结构与启动

沿用已有打包产物，向独立打包脚本传入 `--runtime bun --bun-aot` 和通过 `npm pack @oven/bun-linux-x64@1.5.0`、`npm pack @oven/bun-linux-aarch64@1.5.0` 或 `npm pack @oven/bun-darwin-aarch64@1.5.0` 获取的对应压缩包。每次 AOT 编译都会显式固定 `--no-compile-autoload-dotenv` 与 `--no-compile-autoload-bunfig`，防止在工作目录自动加载 `.env` 或 `bunfig.toml`。在 Linux 目标（`linux-x64`、`linux-arm64`）上可传入 `--aot-pgo`（`.github/workflows/bun-aot-candidate.yml` 与 `.github/workflows/bun-aot-preview-release.yml` 默认开启），通过离线本地回环 OpenAI stub 执行 ACP 启动与无头 `-p` 的两阶段 `--aot-record-order` → `--aot-order` 编译，以优化代码与数据页局部性并降低约 18%–23% 启动 RSS，且无需将绑定内容哈希 chunk 路径的顺序文件提交进仓库（同时也支持 `--aot-order <file>` 传入自定义顺序文件；因 Bun 1.5.0 在 macOS 上不支持录制顺序文件，`darwin-arm64` 会拒绝 `--aot-pgo`）。独立文件名后缀为 `-bun-aot-preview`，清单字段为 `flavor: "bun-aot-preview"`。启动器将应用参数传给 `lib/qwen-aot`，渲染器可以独立选择。保留 `bun/bin/bun`、独立 JS 工作进程以及 `lib/execution-worker.js` 可达的 `lib/chunks/` 供离线 JS 子进程使用；在 `bun compile` 完成后裁剪仅 CLI 可达、外部工作进程不可达的 chunk，并将 `lib/cli.js` 替换为转发到 `lib/qwen-aot` 的薄入口。在 `lib/opentui-assets/` 完整时避免在 `lib/node_modules/` 中重复打包 OpenTUI 原生库，并在非 macOS 目标中跳过 macOS `.sb` 沙箱配置文件。完成上述精简后，`lib/qwen-aot`（约 287 MiB 未压缩 / 123 MiB gzip）与 `bun/bin/bun`（约 152 MiB 未压缩 / 76 MiB gzip）仍占 Linux x64 归档约 199 MiB（约 85%），因此在随包附带独立离线 Bun 1.5.0 解释器的前提下，压缩归档的结构性下限约为 225 MiB（解压约 538 MiB）。以安装后的可执行文件为基准定位外部工作进程、原生模块和内置工具。强制要求 V8 堆内存限制的用户继续使用 Node。

## 安装与更新

解压到独立目录，直接调用其 `bin/qwen`。自动更新检查与 `bin/qwen update` 仅查询隔离的 GitHub Releases 源，只筛选非草稿且同时包含对应 `qwen-code-<target>-bun-aot-preview.tar.gz` 与 `SHA256SUMS` 资产的 `bun-aot-preview-v<version>[-r<revision>]` 发布，不读取 npm dist-tag，也不访问阿里云 OSS（`sync-release-to-oss.yml` 继续与稳定版 `v*` 隔离）。若最高语义版本存在多个修订标签，发现逻辑选择最高的 `-r<revision>` 标签，并将其透传至 `qwen update`、`/update`、重启更新、后台自动更新及 `qwen serve` 守护进程自更新；在 AOT 安装上，显式 `--target-version` 同时支持具体版本号或完整的 `bun-aot-preview-v<version>[-r<revision>]` 标签。替换前检查平台、发行包类型、摘要、版本、解释器和可执行文件。保留上一版目录供回滚，保持默认入口、Shell 配置和 npm 安装不变。退出试用时调用原有 Node 版命令。

## 验收与待办

移动解压目录，在没有全局 Node 和 Bun 的其他工作目录下验证 JS 工作进程、PTY、Rust 扫描、ripgrep、守护进程会话与取消。验证两版间升级、错误摘要、错误发行包以及恢复旧版。与对应的 Node 安装包比较归档大小、RSS 和耗时。公开预览需通过[验收计划](https://github.com/QwenLM/qwen-code/issues/21268#issuecomment-7868827296)，包括冷分页、长会话和真实模型任务。手动构建候选包（`.github/workflows/bun-aot-candidate.yml`，在托管 `ubuntu-24.04` 上构建 `linux-x64`、在托管 `ubuntu-24.04-arm` 上构建 `linux-arm64`）不得发布或阻塞常规版本。通过 `.github/workflows/bun-aot-preview-release.yml` 发布可选预览版时，仅支持手动触发（默认 `dry_run: true`、`include_arm64: false`、`include_darwin_arm64: false`）并使用隔离的 `bun-aot-preview-v<version>` 标签（`--latest=false`），确保不会触发任何现有 `v*` 发布联动或阿里云 OSS 同步工作流；开启 `include_arm64: true` 时会在 GitHub 托管 `ubuntu-24.04-arm` 上构建并验收 `linux-arm64` 归档，开启 `include_darwin_arm64: true` 时会在 `macos-15` 上构建 `darwin-arm64` 归档，通过 `.github/scripts/sign-bun-aot-macos.sh` 为归档内所有 Mach-O 二进制签名并启用 Hardened Runtime（为 `lib/qwen-aot` 与 `bun/bin/bun` 附加最小化 JIT 与库校验权限），在非 `dry_run` 时强制执行 Apple Developer ID 签名与公证（`dry_run: true` 时仅做本地 ad-hoc Hardened Runtime 冒烟），完成安装/回滚/ACP 回放验收后在同一草稿预发布中合并校验 `SHA256SUMS`。该工作流始终以草稿创建 Release，因为它自带的检查只是构建冒烟；把这份确切的归档提升为公开预发布版仍是人工步骤，且必须先通过本验收计划。
