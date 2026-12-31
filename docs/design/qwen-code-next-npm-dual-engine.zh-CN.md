# `@qwen-code/qwen-code`（`@next` / `@beta` / `@rc`）双引擎 npm 分发与引擎切换设计

[English](qwen-code-next-npm-dual-engine.md) | [简体中文](qwen-code-next-npm-dual-engine.zh-CN.md)

- **状态**：已实现（待在 npm Trusted Publishers 绑定 `release-qwen-next-npm.yml`）
- **日期**：2026-12-31
- **关联 Issue**：[#23450](https://github.com/QwenLM/qwen-code/issues/23450)
- **关联 PR**：[#22480](https://github.com/QwenLM/qwen-code/pull/22480)

## 问题背景与现状

`packages/qwen` 基于 Harness 内核（`packages/harness/{core,cli,resource}`）与 `@qwen-code/serve` 构建了 1.x 版 Qwen Code CLI。虽然 PR `#22480` 引入了作为 GitHub Prerelease 发布的 Bun AOT 单文件可执行程序（通过 `install-qwen-next.sh` 安装到 `~/.qwen-next`），但 npm 包分发在该方案中明确列为非目标。

在实际的内部试用（dogfooding）与生产部署中，核心场景依赖标准 Node/npm 全局安装方式：

1. **GitHub Actions CI Headless 任务**（如自动分诊、PR 审查、偶发失败重跑等 `-p` / `--prompt` 工作流）通过全局安装在 root 所有的 `/usr/local/bin/qwen` 下运行，且安全校验会拒绝当前作业 UID 可写路径下的二进制文件。
2. **下游 `qwen serve` 与 Web Shell 部署**在验证 `1.x` 行为时，需要随时能够无重装回退到完整的 `0.x` 服务端能力（包括 `--channel`、`--managed`、ACP 热备池、扩展子命令与旧版工具名兼容）。
3. **本地源码联调**（`scripts/dev.js` 与 `scripts/daemon-dev.js`）此前硬编码仅启动 `packages/cli/index.ts`（`0.x`），开发者无法在不执行完整 bundle 打包的情况下直接联调 `1.x` `qwen serve` 与 Vite 热更新的 `packages/web-shell` 前端。

## 目标与非目标

### 目标

- 继续沿用现有 npm 包名 `@qwen-code/qwen-code` 发布双引擎 `1.x` 预发布版（挂在 `@next` / `@beta` / `@rc` dist-tag 下，如 `1.0.0-beta.1` 或 `1.0.0-rc.1`），在同一启动壳（`qwen` 与 `qwen-next`）后同时封装 `1.x`（`next`）与 `0.x`（`legacy`）两套 Node 运行时产物。
- 提供统一的 `--engine=next|legacy` 命令行参数（兼容 `--engine next|legacy`）与 `QWEN_ENGINE=next|legacy` 环境变量：
  - 在双引擎 `@qwen-code/qwen-code` 预发布安装中（通过同目录存在 `qwen-next.js` 判定）默认走 `next`。
  - 在单引擎 `0.x` `@qwen-code/qwen-code` 主包及未显式传参的 `scripts/dev.js` / `scripts/daemon-dev.js` 中保持默认 `legacy`，保证向后兼容。
- 将所有派生的子进程（`--acp` 会话子进程、`qwen daemon` 后台守护进程、渠道 worker 与托管运行时 worker）锁定在所选引擎上，且不向严格校验未知参数的下游解析器泄露 `--engine`。
- 直接复用仓库当前 `0.x` 版本已发布的 `@qwen-code/native-*` 与 `@qwen-code/audio-capture` 包，避免每次发布 `next` 预发布版都重发 6 个平台原生包。
- 不直接修改 `packages/harness/**` 源码，保持上游内核同步零冲突。

### 非目标

- 修改现有 `@qwen-code/qwen-code` `0.x` 主包发布流水线（`release.yml`）或放宽其 `172 MiB` 解压体积门禁。
- 替代 `#22480` 中的 Bun AOT 单文件可执行程序预发布链路。
- 在单个运行中的 `qwen serve` 守护进程内部混跑 `1.x` 与 `0.x` ACP 会话（引擎切换按 CLI / daemon 启动粒度生效，或通过不同端口并行启动两个 `qwen serve` 实例对比）。

## 方案与关键设计决策

### 1. 启动壳路由与子进程锁定（`scripts/cli-entry.js`）

在判定快速路径或动态加载任何业务 bundle 之前，`scripts/cli-entry.js` 执行以下步骤：

1. 扫描 `--` 之前的 `cliArgs`，提取 `--engine=<next|legacy>` 或 `--engine <next|legacy>`（多次出现取最后一个；缺失或非法取值以退出码 `1` 失败退出），并从 `cliArgs` 中剥离这些参数。`-p` 和 `--print` 后可直接指定引擎。要将选择器作为提示词传入，可使用 `--prompt=--engine=legacy`。
2. 未传命令行标志时回退读取 `process.env.QWEN_ENGINE`（同样校验 `'next' | 'legacy'`）；均未指定时，若同目录存在 `qwen-next.js` 则默认 `'next'`，否则默认 `'legacy'`。未显式选择引擎时，`worker start` 调用固定走 `'legacy'`：`next` 没有个人 worker 命令，而已发布的 `0.x` 保存的服务定义在 npm 升级后不会被重写。
3. 将 `cliPath` 指向 `dist/qwen-next.js`（`next`）或 `dist/cli.js`（`legacy`），在预览包的两种引擎下均跳过 `0.x` 后台自更新缓存查找，写入 `process.env.QWEN_ENGINE`，在双引擎安装切回 `legacy` 时通过 `stderr` 输出一次性废弃警告（跳过 `--version`、`--help`、`--acp`、内部 worker 及通过 `QWEN_LEGACY_ENGINE_WARNED` 去重的子进程），并在常规执行分支与 `isInProcessFastPath()`（`serve`、`mcp`、`memory`）分支中统一将 `[cliPath, ...cliArgs]` 写回 `process.argv`。

双引擎启动器将 `QWEN_CLI_ENTRY` 设为选中的脚本。ACP、daemon 和托管运行时 worker 优先读取它，再读取 `process.argv[1]`。通过 legacy 安装个人 worker 时，`QWEN_ENGINE=legacy` 会写入 launchd 的 `EnvironmentVariables` 与 systemd 的 `Environment`，使服务在全新环境中重启时仍使用同一引擎；保存的启动参数保持 `worker start` 不变，因为已发布的 `0.x` 启动器会拒绝未知参数，引擎选择不能出现在需要兼容降级的启动参数里。

### 2. `1.x` Node ESM 打包与共享 `dist/` 布局（`scripts/build-qwen-next-bundle.mjs`）

通过 `esbuild.config.js --with-next` 或 `QWEN_BUNDLE_NEXT=1` 启用后，在 `0.x` 的 `dist/cli.js` 旁额外产出三个 Node ESM 产物：

- `dist/qwen-next.js`（入口 `packages/qwen/src/main.ts`，`splitting: false`，定义 `__CODE_MODE_WORKER__: '"bundled"'` 与 `__PDF_PROCESS__: '"bundled"'`，且不定义 `__QWEN_VERSION__` 以确保 Node 环境下 `isSingleFile()` 保持 `false`）
- `dist/codemode-worker.mjs`（入口 `packages/harness/core/dist/src/codemode/worker.js`）
- `dist/pdf-process.mjs`（入口 `packages/harness/core/dist/src/utils/pdfProcessEntry.js`）

将 `dist/qwen-next.js` 置于 `dist/` 根目录使新旧两套引擎可直接共享 `dist/web-shell/` 与 `dist/vendor/`（避免重复打包约 15 MiB 的前端静态资源），同时 `1.x` 专属运行时资源（`dist/builtin/`、`dist/pdfium/pdfium.esm.wasm`、`dist/native-modifiers/prebuilds/`）与 `0.x` 的 `dist/bundled/`、`dist/chunks/` 天然隔离。打包期 `onLoad` 插件在不修改 `packages/harness/**` 的前提下完成 `CLI_VERSION` 注入、`pdfWasm` 启用、`native-modifiers` 路径改写，通过公开模块入口定位 PTY 辅助进程的依赖，并复用已有的原生 ripgrep 安装归属和版本校验。PDFium 随包附带再分发声明。

### 3. 本地源码模式引擎切换（`scripts/dev.js`、`scripts/daemon-dev.js`）

`scripts/dev.js` 与 `scripts/daemon-dev.js` 同步支持 `--engine=next|legacy` 与 `QWEN_ENGINE`。在 `next` 模式下，`scripts/dev.js` 使用 `packages/qwen/tsconfig.json` 启动 `packages/qwen/src/main.ts`，在动态生成的 ESM loader 中将 `@qwen-code/{core,cli,resource}` 映射到 `packages/harness/*/dist`，同时保留 `@qwen-code/serve/*`、`@qwen-code/settings/*`、`@qwen-code/acp-protocol/*` 与 `@qwen-code/acp-bridge` 直连当前仓库 `.ts` 源码，并将 `tsx/dist/esm/index.mjs` 注入 `NODE_OPTIONS`，使 `qwen serve` 派生的 `--acp` 子进程能够直接执行 `.ts` 入口。

### 4. 发布清单生成与 OIDC 发布流水线（`scripts/prepare-package.js`、`.github/workflows/release-qwen-next-npm.yml`）

`npm run prepare:package -- --next-package --package-version <version>` 保持 `dist/package.json` 的包名为 `@qwen-code/qwen-code`（含 `bin: { qwen, "qwen-next" }`），将 `@qwen-code/native-*` 与 `@qwen-code/audio-capture` 固定为 `rootPackageJson.version`，在 `optionalDependencies` 中精确固定 `@silvia-odwyer/photon-node` 与 `@crosscopy/clipboard`，并采用独立的 `220 MiB` 解压体积上限（单引擎 `0.x` `@qwen-code/qwen-code` 主包维持 `172 MiB` 不变）。`.github/workflows/release-qwen-next-npm.yml` 强制限定版本号为 `X.Y.Z-(beta|next|rc).N` 且 `npm_tag` 仅允许 `next` / `beta` / `rc`（严禁 `latest`、`preview`、`nightly`，确保后续 `0.x` 发布与 `get-release-version.js` 通道完全隔离），负责构建双引擎 tarball、在隔离前缀下全局安装并对 `next` 与 `legacy` 双模式执行冒烟校验，随后通过 `production-release` 环境 OIDC provenance 发布。

发布流程从与包内 0.x 依赖版本匹配的 Release 固定 Managed JAR 和 SHA-256，并使用预发布版本号构建 Web Shell。重复发布需要同时匹配 tarball 和目标 npm 标签。legacy 通过检查 `cli.js` 同目录是否存在 `qwen-next.js` 识别双引擎安装，继续从当前安装包加载 OpenTUI；由于托管更新器仅安装单引擎 0.x 包，双引擎安装提供手动 npm 升级指引。

## 约束、风险与验收标准

- **约束与风险**：
  - 沿用 `@qwen-code/qwen-code` 可避免两个全局包争抢 `qwen` 二进制且无需在 npmjs 初始化占位包；首次执行 `dry_run=false` 正式发包前，具备 `@qwen-code` npm 组织权限的维护者只需在 `@qwen-code/qwen-code` 的 npm Trusted Publishers 列表中新增绑定 `.github/workflows/release-qwen-next-npm.yml`（`production-release` 环境）。
  - 双引擎合包会使预发布版的解压体积增加 `1.x` JS 与 PDFium WASM 载荷（约 25–30 MiB）；单引擎 `0.x` `@qwen-code/qwen-code` 正式包不受影响。
- **验证与验收标准**：
  - 单测与契约测试覆盖 `cli-entry.js` 路由与参数剥离、`dev.js` / `daemon-dev.js` 引擎切换、`prepare-package.js --next-package` 清单不变量，以及 `release-qwen-next-npm.yml` 安全与冒烟测试契约。
  - 全局安装打包产物后同时提供 `qwen` 与 `qwen-next` 命令，默认运行 `1.x` 引擎，传入 `--engine=legacy` 或设置 `QWEN_ENGINE=legacy` 时无严格参数报错地完整切回 `0.x` 引擎，传入未知引擎值时以退出码 `1` 报错拦截。
