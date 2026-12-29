# 将 Vendored 原生二进制拆分为按平台分发的 Optional Packages

[English](2026-12-06-platform-native-optional-packages.md) | [简体中文](2026-12-06-platform-native-optional-packages.zh-CN.md)

状态：提议 / 实施中（2026-12-06）

## 问题背景

当前发布的 `@qwen-code/qwen-code` npm tarball 将 `packages/core/vendor/` 下所有受支持平台的原生可执行文件全部打包进同一个压缩包：

- `vendor/ripgrep/`（覆盖 5 个平台：`x64-linux`、`arm64-linux`、`arm64-darwin`、`x64-darwin`、`x64-win32`，合计约 24.0 MiB）
- `vendor/session-scan/`（拆包时覆盖 3 个平台：`x64-linux`、`arm64-linux`、`arm64-darwin`，合计约 1.91 MiB；后续随 `riscv64-linux` 包扩展至 4 个平台、合计约 2.56 MiB）
- `vendor/landlock-run/`（覆盖 2 个 Linux 平台：`x64-linux`、`arm64-linux`，约 77 KiB，外加 `src/` 下约 14 KiB 的 C 源码）

每个用户下载安装的二进制中有 75%–80% 属于异平台文件，永远不会执行；同时 `@qwen-code/qwen-code` 的解包总大小已经突破 `scripts/prepare-package.js` 中的 `160 MiB`（`167,772,160` 字节）发版硬上限（Release run `47546941740` 为 `167,995,783` 字节，`dce687714a5` 为 `167,996,084` 字节）。即便在 PR #19206 排除了 `vendor/session-scan/src` 之后，#19163 合入前的余量也仅剩约 `14.7 KiB`。

## 目标

1. 将平台相关的 vendored 原生可执行文件（`ripgrep`、`session-scan`、`landlock-run`）从通用 `@qwen-code/qwen-code` npm tarball 中拆出，改为按平台分发的 npm `optionalDependencies` 子包，使每位用户仅下载自己操作系统与 CPU 架构对应的二进制。
2. 将 `@qwen-code/qwen-code` 主包解包体积直接缩减约 `26 MiB`，在不放宽 `160 MiB` 棘轮上限的前提下恢复充裕余量。
3. 保持 `--ignore-scripts` 兼容、复用用户的 npm registry/国内镜像/离线缓存、保持 POSIX `0755` 可执行权限位（#12668），并在跳过可选依赖（`--omit=optional`）时干净降级。
4. 保持本地开发（`npm run dev`、`node dist/cli.js`）、`--host-runtime` 构建（Desktop 与 VS Code 扩展）、Standalone 归档以及 Docker 沙箱镜像正常工作，且不在 Git 中复制二进制文件。

## 非目标

- 拆分 `opentui-assets/@opentui/core-*`（约 22 MiB）：OpenTUI 0.5.10 强制要求通过单一 `OTUI_ASSET_ROOT` 解析所有资产键（见 `docs/design/2026-10-21-opentui-npm-distribution.md`），留作独立后续演进。
- 运行时通过 HTTP 从 GitHub Releases 或 CDN 下载二进制：在企业内网/国内网络环境下脆弱，且需要自建完整性校验、镜像源与原子写入机制。
- 迁移 Git 仓库内二进制的唯一事实源路径 `packages/core/vendor/`：既有构建脚本（`scripts/build_session_scan.mjs`、`scripts/build_landlock_run.mjs`）及校验 workflow 保持原路径不变。

## 方案设计

### 1. 六个统一的按平台分发包

在 `scripts/prepare-package.js` 执行期间，于 `dist-native/<id>/` 下生成六个轻量级分发包（与 `dist/` 生成 `@qwen-code/qwen-code` 的方式一致，不新增 workspace，不改动 `pnpm-lock.yaml`）：

| 包名                              | `os`         | `cpu`         | Vendor 目录     | 包含二进制                                                                                                           |
| --------------------------------- | ------------ | ------------- | --------------- | -------------------------------------------------------------------------------------------------------------------- |
| `@qwen-code/native-linux-x64`     | `["linux"]`  | `["x64"]`     | `x64-linux`     | `ripgrep/x64-linux/rg`、`session-scan/x64-linux/qwen-session-scan`、`landlock-run/x64-linux/qwen-landlock-run`       |
| `@qwen-code/native-linux-arm64`   | `["linux"]`  | `["arm64"]`   | `arm64-linux`   | `ripgrep/arm64-linux/rg`、`session-scan/arm64-linux/qwen-session-scan`、`landlock-run/arm64-linux/qwen-landlock-run` |
| `@qwen-code/native-linux-riscv64` | `["linux"]`  | `["riscv64"]` | `riscv64-linux` | `session-scan/riscv64-linux/qwen-session-scan`（经 `rust-lld` 静态链接的 `riscv64gc-unknown-linux-musl` 二进制）     |
| `@qwen-code/native-darwin-arm64`  | `["darwin"]` | `["arm64"]`   | `arm64-darwin`  | `ripgrep/arm64-darwin/rg`、`session-scan/arm64-darwin/qwen-session-scan`                                             |
| `@qwen-code/native-darwin-x64`    | `["darwin"]` | `["x64"]`     | `x64-darwin`    | `ripgrep/x64-darwin/rg`（后续补齐 `session-scan` 后自动纳入）                                                        |
| `@qwen-code/native-win32-x64`     | `["win32"]`  | `["x64"]`     | `x64-win32`     | `ripgrep/x64-win32/rg.exe`（后续补齐 `session-scan` 后自动纳入）                                                     |

每个生成的平台包：

- 版本号与根 `package.json`（`rootPackageJson.version`）严格一致。
- 包含 `"files": ["vendor", "LICENSE", "README.md"]`、`"os"`、`"cpu"`、`"license"`、`"repository"` 和 `"engines"`，并在 `rg` 同级附带 `vendor/ripgrep/COPYING`。
- 在暂存阶段对所有非 Windows 可执行文件显式设置 `0755` 权限位。
- 平台包元数据统一定义在 `scripts/release-packages.mjs`（`NATIVE_PLATFORM_SPECS` 与 `NATIVE_PLATFORM_PACKAGES`），供 `prepare-package.js`、`assert-release-version.mjs`、`check-release-tarball-exec-bits.mjs` 与 `run-release-step.sh` 共用，无需修改 `.github/workflows/release.yml` 的 sparse-checkout 清单。

### 2. 主 npm 包（`dist/`）与 `--host-runtime` 隔离

- `scripts/copy_bundle_assets.js` 将跳过规则泛化为排除 `packages/core/vendor/<helper>/src`（同时覆盖 `session-scan/src` 与 `landlock-run/src`），但在 `npm run bundle` 阶段仍照常将二进制复制到 `dist/vendor/`，保障本地运行与 `--host-runtime` 消费方不受影响。
- `scripts/prepare-package.js`：
  - 当 `npmDistribution: true`（默认发布 / Docker 打包模式）：
    - 从 `packages/core/vendor/`（若合成测试夹具中不存在则回退至 `dist/vendor/`）向 `<root>/dist-native/<id>/` 暂存六个平台包，确保重复执行 `prepare:package` 幂等。
    - 从 `dist/` 中移除 `dist/vendor/ripgrep`、`dist/vendor/session-scan` 和 `dist/vendor/landlock-run`，仅保留跨平台的 `dist/vendor/tree-sitter/`。
    - 向 `dist/package.json` 的 `optionalDependencies` 写入全部六个 `@qwen-code/native-<id>: rootPackageJson.version`。
    - 保持 `dist/` 干净无残留文件，满足 `integration-tests/installed/npm-opentui.test.ts` 对 `preparedMap` 与 `tarMap` 的严格一致性断言。
  - 当 `npmDistribution: false`（`--host-runtime`，供 Desktop 与 VS Code 扩展使用）：
    - 保留 `dist/vendor/` 原样，且不在 `optionalDependencies` 中声明 `@qwen-code/native-*`。
- `scripts/create-standalone-package.js`：
  - 仅拷贝目标平台对应的 `vendor/{ripgrep,session-scan,landlock-run}` 到 `lib/vendor/`（优先取 `dist-native/<platform>/vendor/`，缺失时回退取 `packages/core/vendor/`），并裁剪 `lib/vendor/` 中任何异平台目录，使 standalone 归档在 `prepare:package` 之后构建仍完全自包含且每个归档减重约 20 MiB。
- `packages/desktop/scripts/prepare-runtime.js` 与 `packages/vscode-ide-companion/scripts/copy-bundled-cli.js`：
  - 当 `QWEN_DESKTOP_SKIP_BUILD=1` 复用 npm 准备好的 `dist/` 时，Desktop 从 `dist-native/<target>/vendor/`（缺失时回退至 `packages/core/vendor/`）补回所选目标平台的原生工具、裁剪异平台目录、写入 `checksums.json`，并在缺少必需工具时直接报错。
  - `copy-bundled-cli.js` 在复用的 `dist/` 已被 `prepare:package` 裁剪时同样从 `packages/core/vendor/`（跳过 `*/src`）补回拆出的原生工具。
- `packages/sdk-typescript/scripts/bundle-cli.js`、`packages/sdk-typescript/scripts/bundle-cli-from-npm.js`、`.github/workflows/release-sdk.yml` 与 `.github/scripts/sdk-release-package.mjs`：
  - `bundle-cli.js`（`build_from_source`）即使在 `build:sandbox`/`prepare:package` 裁剪 `dist/vendor/` 后，也从 `dist-native/<id>/vendor/` 或 `packages/core/vendor/` 补齐全部六个平台的必需原生工具。
  - `release-sdk.yml`（`npm_latest`）按 CLI tarball 声明的 `@qwen-code/native-*` 可选依赖下载并解压至 `${CLI_TMP_DIR}/native/<id>/package`，`bundle-cli-from-npm.js` 将其（或同级 `dist-native/<id>/`）按精确版本校验合并进 `packages/sdk-typescript/dist/cli/vendor/`，缺失时 fail-closed（既向后兼容早于 `@qwen-code/native-linux-riscv64` 的 5 包拆包 CLI 清单，也通过 `{ strict: false }` 向前兼容旧 SDK 提交打包包含更新平台包且已由工作流预合并的新版 CLI）。
  - `validateSdkTarball` 校验最终 `sdk.tgz` 包含全部必需的多平台原生二进制并保留 POSIX 可执行位。

### 3. 运行时安全解析

新增 `packages/core/src/utils/native-platform-package.ts`：

- 解析 `@qwen-code/native-<platform>-<arch>` 时**严格锚定在当前运行的 CLI 安装目录**（`createRequire(realpathSync(join(bundleDir, 'package.json')))`），绝不从 `process.cwd()` 解析。
- 复用 `packages/cli/src/utils/npm-runtime.ts` 的归属与版本锁校验逻辑：
  1. 读取 `<bundleDir>/package.json`，要求 `optionalDependencies[packageName]` 存在精确版本号锁定。
  2. 通过 `createRequire` 解析 `${packageName}/package.json`，校验 `installed.name === packageName` 且 `installed.version === expectedVersion`。
  3. 校验安装归属：允许 `<bundleDir>/node_modules/<packageName>` 以及同一 npm 安装树内合法提升的外层 `node_modules/<packageName>`（仅沿外层 `node_modules` 中的真实包层级向上回溯，例如 `app/node_modules/<tool>/node_modules/@qwen-code/qwen-code` -> `app/node_modules`，遇首个非 `node_modules` 祖先即停止，保持对无关外层 `node_modules` 与跨安装树目录的拒绝）。
  4. 校验目标二进制存在、为普通文件，且 `realpathSync` 落在包根目录以内（阻止符号链接越界）。
- 三个运行时消费方在打包模式下优先调用 `resolveNativePlatformBinary(...)`，未命中时无缝回退至既有的本地 `vendor/` 路径：
  - `packages/core/src/utils/ripgrepUtils.ts`（`getBuiltinRipgrep`）
  - `packages/core/src/services/session-scanner.ts`（`sessionScannerPath`）
  - `packages/core/src/sandbox/landlock-runner-path.ts`（`landlockRunnerPath`）
- 更新 `packages/cli/src/utils/managed-npm-update.ts`（`restoreVendoredRipgrepExecBits`），同步自愈已安装的 `@qwen-code/native-<platform>-<arch>/vendor/{ripgrep,session-scan,landlock-run}` 可执行位。

### 4. 发布流水线、权限位门禁与 Docker 镜像

- **`.github/scripts/run-release-step.sh`**：
  - `pack-build`：当 `dist-native` 目录存在时将其打入 `release-build.tar.xz`，确保 `Publish Release` 完整收到所有暂存平台包及 POSIX 权限位。
  - `publish-packages`：通过共享选择器 `scripts/release-packages.mjs --native-ids dist/package.json` 从待发布 `dist/package.json` 推导本次应发布的平台包列表（拆包发布始终要求五个核心含 `ripgrep` 平台，并按 `dist/package.json` 是否声明决定是否纳入 `linux-riscv64` 等增量平台），在执行任何发布前先预检每个选中 `dist-native/<id>/package.json` 均存在，随后在 `publish_package 'dist'` **之前**依次通过 `publish_package`（执行 `npm publish --provenance`，规避 `pnpm publish` 将非 `bin` 文件改成 `0644` 的 #12668 缺陷，且重试时自动跳过已发布版本）发布。这样既保留从旧 5 包提交手动发版的能力，又在 6 包产物缺失 `dist-native/linux-riscv64` 时提前拒绝。
- **`scripts/assert-release-version.mjs`**：将 `NATIVE_PLATFORM_PACKAGES` 纳入 `PUBLISHED_PACKAGES`，让 `--assert-unreleased` 与 `--assert-channel-resumable` 同时保护六个平台包。
- **`scripts/check-release-tarball-exec-bits.mjs`**：与发布脚本共用同一 `selectNativePlatformSpecsForManifest` 选择规则，校验 `dist-native/` 下每个选中平台包在 `npm pack` 后所有预期可执行文件均保留 `0111` 权限位，拒绝空转通过、未知 `@qwen-code/native-*` 键或核心五包缺失，并在 `dist` 声明了 `@qwen-code/native-*` 可选依赖时拒绝主包内残留 `vendor/{ripgrep,landlock-run,session-scan}`。
- **`Dockerfile` 与 Kubernetes harness `Dockerfile`**：在 builder 阶段同时打包 `dist` 与当前 Linux 架构对应的 `dist-native/linux-${arch}` tarball 到 `dist/*.tgz`，使 runtime 阶段的 `npm install -g /tmp/*.tgz` 直接从本地安装两者，避免向 npm registry 请求尚未发布的版本。

## 约束与运维前置条件

1. **npm OIDC Trusted Publishing 首次初始化（发版前必需）**：
   `release.yml` 全程使用 npm OIDC Trusted Publishing（`id-token: write`，无 `NPM_TOKEN`）。由于 npm 要求包先存在后才能配置 Trusted Publishing，具有 `@qwen-code` npm 组织权限的维护者需在下一次发版执行 `publish-packages` 之前，对六个新包名（`@qwen-code/native-linux-x64`、`@qwen-code/native-linux-arm64`、`@qwen-code/native-linux-riscv64`、`@qwen-code/native-darwin-arm64`、`@qwen-code/native-darwin-x64`、`@qwen-code/native-win32-x64`）完成**一次性手动 bootstrap 发布**，并在 npmjs.com 上将每个包绑定至 `QwenLM/qwen-code` / `.github/workflows/release.yml` / `production-release` 环境。
2. **Musl Linux**：
   本次不新增独立 `-musl` 包；`os: ["linux"]` 包按需提供静态 musl 二进制（`rg`、`landlock-run` 以及 `riscv64-linux` 的 `session-scan`），`x64-linux`/`arm64-linux` 的 `session-scan` 保持现有 glibc 构建及不兼容时的 JS 降级路径。
3. **`--omit=optional`**：
   若用户安装时显式传 `--omit=optional` 跳过平台可选包，`ripgrepUtils` 会回退到系统 `rg` 或 JS grep，`session-scanner` 会回退到 JS 扫描，`landlock-runner-path` 会干净上报不可用。

## 风险与缓解

| 风险                                                           | 缓解措施                                                                                                                                                   |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| npmjs.com 尚未配置 Trusted Publishing 前发版报 404/403         | 明确列为发版前一次性前置条件；`publish_package` 在重试时自动跳过已发布包，支持部分发布断点续跑                                                             |
| `pnpm publish` 剥离 `0755` 可执行位（#12668）                  | 平台包不在 `RELEASE_WORKSPACES` 中，全程通过 `publish_package`（`npm publish --provenance`）发布，并由 `check-release-tarball-exec-bits.mjs` 强门禁校验    |
| 恶意项目目录 `node_modules/@qwen-code/native-*` 劫持二进制执行 | `resolveNativePlatformBinary` 将 `createRequire` 锚定到 `bundleDir/package.json`，强制精确版本匹配、`realpathSync` 安装归属检查及包根目录边界检查          |
| 影响 VS Code / Desktop / Standalone / Docker 构建              | `--host-runtime` 保持 `dist/vendor/` 不变；`create-standalone-package.js` 按目标平台拷贝至 `lib/vendor/`；`Dockerfile` 本地同装主包与对应 Linux 架构平台包 |

## 验证计划与验收标准

1. 单元测试全部通过：
   - `packages/core/src/utils/native-platform-package.test.ts`（覆盖提升布局、嵌套布局、真实 `npm install` 嵌套 CLI 提升、pnpm 符号链接归属、版本/包名不匹配与范围拒绝、非归属外层/`cwd`/隐藏点目录拒绝、符号链接越界拒绝、缺失回退）
   - `packages/core/src/utils/ripgrepUtils.test.ts`、`packages/core/src/services/session-scanner.test.ts`、`packages/core/src/sandbox/landlock-execution.test.ts`
   - `packages/cli/src/utils/managed-npm-update.test.ts`
   - `packages/desktop/scripts/test-release.js`
   - `scripts/tests/package-assets.test.js`、`scripts/tests/package-scripts.test.js`、`scripts/tests/release-workflow.test.js`、`scripts/tests/release-handoff.test.js`、`scripts/tests/get-release-version.test.js`、`scripts/tests/install-script.test.js`、`scripts/tests/sdk-release-package.test.js`、`scripts/tests/release-sdk-workflow.test.js`
2. 本地全量运行 `npm run build && npm run bundle && npm run prepare:package` 通过，`dist/` 解包体积显著低于 `160 MiB`（预期 `< 145 MiB`，缩减约 `26 MiB`），且六个 `dist-native/<id>/` 平台包均正确产出。
3. 在真实构建产物上运行 `node scripts/check-release-tarball-exec-bits.mjs dist` 通过，确认全部 Unix 平台包保留 `0111` 权限位且主包不含已拆出的原生可执行文件。
4. 真实 `npm pack` + `npm install --prefix <tmp> --ignore-scripts <main.tgz> <native-linux-x64.tgz>` 端到端验证通过：安装后的 CLI 从 `node_modules/@qwen-code/native-linux-x64/vendor/...` 解析并真实执行 `rg`、`qwen-session-scan`、`qwen-landlock-run`。
5. `npm run typecheck` 与 `npm run lint` 零错误通过。
