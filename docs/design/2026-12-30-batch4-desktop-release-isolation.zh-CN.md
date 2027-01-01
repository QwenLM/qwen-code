# Desktop 发布签名与发布凭证隔离（Batch 4 — Slice 4）

[English](2026-12-30-batch4-desktop-release-isolation.md) | [简体中文](2026-12-30-batch4-desktop-release-isolation.zh-CN.md)

状态：已实现（#19346 Batch 4 Slice 4；承接 #22242、#23312 与 #23315；跟踪 #20564）
日期：2026-12-30

## 问题陈述

此前 `.github/workflows/desktop-release.yml` 将 dry-run 打包、完整 `qwen-code` 运行时构建（`pnpm install` 与 CLI 编译打包）、Rust/JS 单测以及打包后冒烟测试全部放在持有 macOS Developer ID、Apple 公证、Windows Authenticode 与 Tauri 更新器签名密钥的同一个 `build` 作业中，且未受 `production-release` 环境门禁保护：

1. 签名证书与公证私钥（`.p12`、`.p8`、`.pfx`、已解锁的 macOS keychain、Windows `Cert:\CurrentUser\My`）在 `npm run build:runtime`、`npm test`、`npm run test:release`、`npm run smoke:runtime` 和 `npm run smoke:packaged` 执行**之前**即被导入，且之后从未清理。
2. dry-run 手动触发和每日定时 `desktop-packaging-check.yml` 复用同一个含密钥作业定义，仅依赖步骤级 `if:` 过滤。
3. `publish` 作业检出了完整候选代码树而非受信任工作流脚本，在发布资产前未校验各平台目标的 SHA-256 清单，且使用 `--target "$GITHUB_SHA"` 而非已解析的候选提交 SHA。
4. `sync-desktop-to-oss.yml` 使用了非稀疏检出，并在 artifact 镜像路径获取阿里云 OIDC 凭证前未校验摘要清单。

## 目标与范围边界

### 范围内

- **抽离只读 `build_runtime` 作业（`permissions: contents: read`，零签名密钥）**，覆盖 5 个独立运行时目标（`darwin-arm64`、`darwin-x64`、`win32-x64`、`linux-x64`、`linux-arm64`）：
  - 在无任何签名凭证的 runner 上执行 `pnpm install`、`npm run build:runtime`、`npm run test:release` 与 `npm run smoke:runtime`。
  - 校验 `manifest.json` 与 `checksums.json`，使用 `COPYFILE_DISABLE=1` 将 `runtime/qwen-code` 打包为 `.tar.gz`，并上传绑定摘要的 `qwen-desktop-runtime-<target>` 产物（`linux-x64` 由 Ubuntu x64、Fedora 44 RPM 与 RHEL 10 RPM 三个打包 leg 复用）。
- **扩展只读 `desktop_shell` 作业（`permissions: contents: read`，零签名密钥）** 至 `ubuntu-22.04`、`windows-2022` 与 `macos-latest`，确保 Rust crate 单测完全运行在签名 VM 之外。
- **拆分无签名 dry-run 打包（`build_dry_run`）与受保护签名打包（`build`）**：
  - `build_dry_run` 仅在 dry-run 时运行（`github.event_name != 'release' && inputs.dry_run != false`），不引用任何签名密钥、不进入任何 GitHub Environment，且始终传入 `--no-sign`。
  - `build` 仅在 `QwenLM/qwen-code` 正式发布（含 `verify_only` 签名验证）时运行于 `environment: { name: production-release, deployment: false }` 之后，等待 `desktop_shell` 与 `build_runtime` 通过；下载并 fail-closed 校验 `qwen-desktop-runtime-<target>`（同时校验归档 SHA-256 与解包后的 `manifest.json`/`checksums.json`）；不执行 `qwen-code` 检出/`pnpm`/CLI 编译或单测；以 `npm ci --ignore-scripts` 安装 `@tauri-apps/cli`；保留签名之前无凭证 RPM 编译（`--no-bundle --no-sign`）与 macOS DMG 公证；导入系统证书库后立即删除 `.p12`/`.pfx`；在签名与 DMG 公证校验完成之后、`Smoke packaged application` 执行**之前**通过 `if: always()` 彻底清除 macOS keychain/`.p8` 私钥与 Windows `Cert:\CurrentUser\My` 证书；并在非 `verify_only` 路径随 `desktop-<suffix>` 同步上传独立 `qwen-desktop-manifest-<suffix>` 清单产物。
- **加固 `publish` 与 `sync-desktop-to-oss.yml` 的 fail-closed 摘要校验**：
  - `publish` 移除候选代码树全量检出，改为从受信任 `github.workflow_sha` 稀疏检出 `/.github/scripts`（`persist-credentials: false`）；在生成更新清单和创建 GitHub Release 前按 `qwen_code_sha`、`version` 与 `tag` 严格校验全部 7 个 `qwen-desktop-manifest-*` 目标（拒绝篡改摘要、大小不符、缺失目标、符号链接与额外文件）；隔离 `GH_CONFIG_DIR` 并显式设置 `GH_REPO`，将 `gh release create` 锚定到 `--target "$RELEASE_SHA"`。
  - `sync-desktop-to-oss.yml` 改为从 `github.workflow_sha` 稀疏检出（`persist-credentials: false`），并在 `source == 'artifact'` 路径申请阿里云 OIDC 凭证前先 fail-closed 校验全部 7 个目标清单。
- 新增 `.github/scripts/desktop-artifact-manifest.mjs` 与 `scripts/tests/release-desktop-credential-isolation.test.js`，同步更新受影响测试（`desktop-isolation.test.js`、`desktop-oss-workflow.test.js`、`downstream-release-runners.test.js`）与 `.github/workflows/.size-baseline`。

### 范围外

- 将 Tauri 内部的 macOS 公证 / Windows NSIS Authenticode 签名从 `npm run tauri -- build` 中拆出：Tauri 在打包命令内直接驱动 `codesign`、`notarytool`、`signtool` 与更新器 `.sig` 生成。将 `qwen-code` 构建、单测、dry-run 与打包后冒烟测试移出签名窗口，可在不重写 Tauri 多平台打包管线的前提下收敛非受信任执行面。
- 仓库外创建独立 `preview-release` GitHub Environment、preview 独立密钥及 preview 阿里云 RAM OIDC 角色：已在 #23313（`status/ready-for-human`）单独跟踪，后续 `release.yml` 的 preview 环境接线亦依赖该单。

## 设计决策与权衡

1. **互不重叠的产物前缀（`qwen-desktop-runtime-*`、`qwen-desktop-manifest-*`）保持 `desktop-*` 下游契约不变**：`sync-desktop-to-oss.yml` 与 `verify_rpm_install` 直接消费 `desktop-*`。将运行时交接包和摘要清单放在 `qwen-desktop-*` 下，避免非安装包文件混入 OSS 镜像或 GitHub Release 资产。
2. **跨平台纯 Node.js 清单校验脚本（`.github/scripts/desktop-artifact-manifest.mjs`）**：仅使用 Node 内置模块（`node:crypto`、`node:fs`、`node:path`），消除 macOS `sha256sum`/`shasum` 差异、Windows CRLF/盘符转义陷阱与大文件内存峰值（64 KB 流式分块读取），并始终从受信任 `github.workflow_sha` 执行，确保发布历史 `qwen_code_ref` 时同样可用。
3. **相对路径 `tar` 打包/解包配合 `COPYFILE_DISABLE=1`**：在 macOS bsdtar、Ubuntu/Fedora/RHEL GNU tar 与 Windows Git Bash GNU tar 上行为一致，避免 Windows 盘符被当作远程主机或 macOS 注入 `._*` AppleDouble 扩展属性文件。

## 约束与残余风险

- `build` 在 macOS、Windows 与 Linux 签名阶段仍需在 `production-release` runner 上运行 `npm run tauri -- build`（Rust 编译与 Tauri 打包），因 Tauri 签名与公证内嵌于打包命令中；非受信任的 `qwen-code` 依赖安装、CLI 打包、Rust/JS 测试集、dry-run 与打包后冒烟测试均已完全脱离签名材料生命周期。
- 真实签名的 macOS 公证与 Windows Authenticode 路径无法在本地离线验证，将在下一次真实 Desktop 发布时验证。

## 验证与验收标准

- `scripts/tests/release-desktop-credential-isolation.test.js` 通过，覆盖全部结构性隔离约束及真实 `create` / `verify` / `verify-runtime` + `tar` 往返 fail-closed 测试（篡改内容、错误 SHA、缺失目标、额外文件、符号链接）。
- 受影响测试套件（`desktop-isolation.test.js`、`desktop-oss-workflow.test.js`、`downstream-release-runners.test.js`、`qwen-runner-checkout-workflow.test.js`、`release-workflow.test.js`、`workflow-size.test.js`）全部通过。
- `yamllint`、`.github/scripts/check-workflow-size.sh`、`.github/scripts/check-ci-budget.mjs` 与 `.github/scripts/check-reusable-workflow-permissions.test.mjs` 全部通过。
