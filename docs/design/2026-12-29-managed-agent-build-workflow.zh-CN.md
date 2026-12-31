# Managed Agent 开发者构建工作流

[English](2026-12-29-managed-agent-build-workflow.md) | [简体中文](2026-12-29-managed-agent-build-workflow.zh-CN.md)

状态：已实现

## 问题陈述

默认的 `npm run build` 面向全仓库 40 余个 JS/TS workspace，在 Managed Agent 开发场景下存在五处明显缺口：

1. **JS/TS 与 Java 控制面构建割裂**：`scripts/build.js` 不会构建 `packages/sdk-java/qwencode`，也不会打包 `packages/managed-agent-server`（`server` 与 `server-local` 可执行 JAR）。开发者在迭代 Managed Agent 集成测试或端到端联调时必须手动串联多条 npm 与 Maven 命令。
2. **`npm run build` 不会刷新 `dist/cli.js`**：Java 集成测试（`packages/managed-agent-server/verification/src/test/**`）、`scripts/run-managed-agent-server-e2e.ts` 与 `npm run dev:managed-local` 全部运行 `dist/cli.js`。修改 `packages/core/src/managed-runtime/**` 或 `packages/serve/src/**` 后仅执行 `npm run build` 会导致 `dist/cli.js` 陈旧。
3. **全量构建与 `--cli-only` 过重且缺少增量构建**：`npm run build -- --cli-only` 仍会经 `packages/cli -> @qwen-code/web-templates -> @qwen-code/web-shell` 拉入重型前端包；更关键的是，`scripts/generate-git-commit-info.js` 每次无条件覆写 `git-commit.ts`，且 `scripts/build_package.js` 每次删除 `dist/` 与 `tsconfig.tsbuildinfo`，导致使用它的 `core`、`settings`、`acp-bridge`、`acp-protocol`、`serve`、`cli`、`qwen` 任意单行改动都要从零重编，而 `sdk-typescript`、`web-shell`、`web-templates` 每次构建也会清空输出——直接拖慢独立构建与 `npm run dev:managed-local`。
4. **OpenAPI 客户端同步与 `build:managed-host` 游离于构建之外**：修改 `packages/managed-agent-server/contracts/src/main/resources/openapi/managed-agent-public-api.openapi.json` 不会在构建时自动同步到 `packages/web-shell/client/components/managed/generated/managed-agent-api.ts`；构建嵌入式 `managed-host` 入口也需要手动执行多步依赖链（`core -> acp-bridge -> sdk-protocol -> sdk -> web-shell:build:managed-host`）。
5. **`npm run dev -- serve --managed` 延迟报晦涩子进程错误**：源码直跑模式下 `process.argv[1]` 指向 `packages/cli/index.ts`，`managed-local-serve` 会将其交给裸 `node` 拉起子进程导致失败。

## 目标与范围边界

### 目标

- 在不改变默认 `npm run build`、`--cli-only` 与 `--preflight` 行为的前提下，为 `scripts/build.js` 增加显式 Managed Agent 构建模式（`--managed`、`--managed-host` 及 `--no-java`、`--no-web`、`--no-bundle`、`--verify-java`、`--force`）与简洁根脚本（`build:managed`、`build:managed:runtime`、`build:managed:host`）。
- 在 `scripts/build_package.js` 中支持 opt-in 的真增量 `tsc --build`（`QWEN_INCREMENTAL_BUILD=1`），并在 `scripts/generate-git-commit-info.js` 中改为仅在内容变更时写入，配合 `.qwen/cache/managed-build-stamps.json` 的复合上游输入摘要缓存。
- 让 `scripts/managed-local-dev.mjs`（`npm run dev:managed-local`）将 JS/TS/Web Shell 重建委托给 `npm run build -- --managed --no-java`，自动获得增量编译与重型包跳过提速。
- 在 `resolveManagedLocalRuntime` 中尽早拦截 TypeScript 源码入口（`index.ts`）并给出清晰指引。

### 非目标

- 不要求默认 `npm run build`、`--cli-only` 或纯 JS CI 车道依赖 JDK 21 或 Maven 3.8.9+。
- 不重复实现 `npm run dev:managed-local` 已具备的 Java 21 自动发现、`-Pmanaged-local-aot` 构建与本地 runtime staging。
- 不引入新的构建编排框架（Turborepo、Nx、Bazel），不向 `dist/` 写入开发缓存元数据。

## 方案设计

### 1. TypeScript 真增量编译基础能力

- **`scripts/generate-git-commit-info.js`**：仅当内容变化时才覆写 `packages/cli/src/generated/git-commit.ts`，确保同一提交上的重复构建不会刷新 mtime 破坏 `tsc --build` 缓存。
- **`scripts/build_package.js`**：默认路径保持原样（清空重建）；当显式传入 `QWEN_INCREMENTAL_BUILD=1`、存在 `tsconfig.tsbuildinfo`（包根目录或 `dist/tsconfig.tsbuildinfo`）与空完成标记 `dist/.last_build`、`.qwen/cache/build-package/<package>.json` 具有可读清单且其中记录的输出文件全部仍在磁盘上、清单记录的包/根 `tsconfig*.json` 摘要与当前配置一致、同时 `tsconfig.tsbuildinfo` 记录的本包源文件均存在时（遇缺失输出、配置变更、删除/重命名源文件或损坏清单自动回退全量清理构建），先在发射前移除 `dist/.last_build`，再以流式转发输出的方式执行增量 `tsc --build`（无固定大小输出缓冲）并用滚动窗口检测 `TS5055`/`TS6305` 以自动回退全量重编；仅在 `copy_files.js` 成功后重写 `.qwen/cache/build-package/` 下的输出清单，并最后写入 `dist/.last_build` 完成标记。
- **`scripts/copy_files.js`**：剪枝 `dist/` 中源文件已消失的过期复制资产（`.md`/`.json`/`.sb`），并全量同步 `cli` 示例目录与 `serve` locales 目录，防止增量构建残留已删除的非 TS 产物。
- **`scripts/copy_bundle_assets.js` / `scripts/prepare-package.js`**：在源目录存在分支内先清空再复制 `dist/examples` 与 `dist/locales`，避免打包期与发布期重同步残留过期示例/locale 文件，同时在源目录缺失时仍只告警跳过而不清空已有目标目录。

### 2. Managed 构建编排（`scripts/managed-build.js` + `scripts/build.js`）

`scripts/build.js` 对默认构建、`--cli-only` 与 `--preflight` 保持单文件自包含，仅在检测到 Managed 参数时动态导入 `./managed-build.js`；Managed 运行在 `runManagedBuild` 完成**之后**执行 `scripts/generate-settings-schema.ts`（`QWEN_CI_TEST_TREE=1` 时跳过），与默认构建顺序一致，确保缺少 `packages/core/dist` 的全新工作树能顺利完成构建且修改 core 常量后产出最新 schema：

- **`npm run build:managed`（`node scripts/build.js --managed`）**：
  1. **OpenAPI 自动同步**：对 `packages/managed-agent-server/contracts/src/main/resources/openapi/managed-agent-public-api.openapi.json`、OpenAPI 生成脚本 `packages/web-shell/scripts/generate-managed-agent-api.mjs` 及全局构建输入摘要计算复合摘要，仅在输入变化或目标文件 `packages/web-shell/client/components/managed/generated/managed-agent-api.ts` 缺失/被外部改动时执行 `npm run generate:managed-agent-api --workspace=packages/web-shell`。
  2. **带复合上游摘要缓存的最小 TS 依赖闭包**：
     - 全局构建输入闭包：根 `package.json`、`pnpm-lock.yaml`、`pnpm-workspace.yaml`、`tsconfig.json`、`.npmrc`、`.pnpmfile.mjs` 以及共享构建配方（`scripts/build.js`、`scripts/managed-build.js`、`scripts/managed-maven.js`、`scripts/build_package.js`、`scripts/copy_files.js`、`patches/**`、`esbuild.config.js`）混入每个阶段缓存键与 bundle 复合摘要，并以 `MANAGED_BUILD_STAMPS_VERSION` 在格式或配方变更时失效旧 stamps。
     - 缓存重型前置包：`@qwen-code/browser-use` 以及（未传 `--no-bundle` 时）`@qwen-code/generated-ui`。
     - 快速增量 TS workspace：`@qwen-code/network-policy`、`@qwen-code/acp-protocol`、`@qwen-code/audio-capture`、`@qwen-code/worker-gateway` 及 12 个内置 channel 包（保持 `scripts/vitest-global-setup.js` 对 `packages/cli` 和 `packages/serve` 的单测前置完整）。
     - 复合上游摘要缓存 + 增量编译（非 `--force` 且输出完整性未破坏时传 `QWEN_INCREMENTAL_BUILD=1`）：`@qwen-code/qwen-code-core`、`@qwen-code/settings`、`@qwen-code/acp-bridge`、`@qwen-code/sdk-protocol`（纳入共享 `packages/sdk-typescript/src/daemon/types.ts`）、`@qwen-code/sdk`、`@qwen-code/web-shell`（`--no-web` 时跳过，设置 `QWEN_SKIP_NOTICE_GENERATION=1` 避免污染受跟踪的 `NOTICES.txt`）、`@qwen-code/web-templates`（统一按 `packages/web-templates` 与 `packages/web-shell/dist/transcript.js` 缓存；`--no-web` 下仅在缺少 `dist/transcript.js` 或 `--force` 时跑轻量 `vite --mode transcript`，`dist/transcript.js` 已存在时跳过 `web-shell`，但只要 `packages/web-templates` 或 `dist/transcript.js` 变更仍会刷新 `web-templates`）、`@qwen-code/serve` 与 `@qwen-code/qwen-code`（`packages/cli`）。
     - `sdk-protocol`、`sdk` 与 `web-shell` 使用 TypeScript 编译器 AST（`ts.createSourceFile`，避免注释/字符串/正则字面量伪造导入）解析生产源码对 `@qwen-code/qwen-code-core` 的导入并经 `packages/core/package.json` `exports`（含通配符模式，结果仅限 `packages/core/dist/` 下以排除 `/src/*` 路由）映射对应 dist 文件，同时沿直接 `.js` 种子的运行时导入做传递闭包遍历（不展开 `.d.ts` 类型图），确保修改传递运行时模块（如 `auth-type.ts`、`runtimeModelPrefix.ts`）时准确失效下游产物，而修改 `packages/core/src/` 中无关文件仍可跳过前端重建。`sdk` 与 `web-shell` 摘要还纳入被内联的 workspace 输出（`packages/acp-protocol/dist`、`packages/network-policy/dist`，`sdk` 另含 `packages/browser-use/dist` 与 `LICENSE`），Web Shell 缓存键还纳入 `packages/channels`，编辑上游映射键即可触发对应 bundle 重建。SDK 和 Web Shell 还将 `sdkProtocol` 的输入摘要纳入缓存键。这样即使协议包编译后保留相同的 import 语句，也能在其引用的 core 实现变化时重新打包。
     - 每个缓存阶段在执行前主动清除旧 stamp 并在完成后记录输出目录的轻量 stat 签名（忽略 `*.tsbuildinfo`/`.last_build`）；遇到失败导致部分产出、构建中断或外部修改 `dist/` 时，下次运行自动执行干净重建。`--managed-host` 独立模式与 `--managed --managed-host` 组合路径都会在构建后校验 `packages/web-shell/dist-managed-host/index.js` 存在。
  3. **按需刷新 Bundle**（未传 `--no-bundle` 时）：仅当上游摘要、bundle 脚本、`external-context`、`worker-gateway`、`packages/channels` 或 `docs/users` 变更、真实的 `packages/web-shell/dist` 载荷摘要（在 web 与 `--no-web` 两种模式下均计算）变化、`dist/cli.js` 缺失/被外部改动、或非 `--no-web` 下缺少 `dist/web-shell/index.html` 时运行 `npm run bundle`；纯 Java 修改或无改动重跑直接跳过。
  4. **Java 控制面构建**（未传 `--no-java` 时）：
     - 校验 Java 21（`JAVA_HOME` 包含可执行 `java` 时优先使用，否则回退 `PATH`）、Maven `>= 3.8.9` 及 Maven 自身运行在 Java 21 上；`--verify-java` 与 `--no-java` 互斥不可同时传入。
     - 无论 Managed 构建还是本地启动器，安装 `packages/sdk-java/qwencode` 和打包服务时，`QWEN_MANAGED_MAVEN_REPO_LOCAL` 显式指定的路径（支持开头 `~` 展开）都优先。否则二者共用仓库解析逻辑，依次检查 `MAVEN_ARGS`、`MAVEN_OPTS` 中的 `-Dmaven.repo.local`、Maven 设置中的 `localRepository`（剥离注释、展开 `${user.home}` 与 `${env.VAR}`、支持自定义 `-s`/`--settings`）和默认目录 `~/.m2/repository`；`MAVEN_ARGS`/`MAVEN_OPTS` 中的歧义引号会 fail-closed 并提示改用 `QWEN_MANAGED_MAVEN_REPO_LOCAL`。两条路径的 Maven 调用都会通过 `-Dmaven.repo.local` 显式传入实际采用的路径，确保解析逻辑未覆盖的配置（全局 settings、`.mvn/maven.config`、未解析属性表达式）不会让校验的 JAR 路径与实际安装位置分叉。SDK 生产源码（不含 `src/test`）、全局输入或仓库路径变化，以及所选仓库的 JAR 缺失或 SHA-256 不匹配，都会触发重新安装。
     - 在单次 Maven reactor 调用中同时打包 `server` 与 `server-local` 可执行 JAR（`mvn ... -pl server,server-local -am -DskipTests -Dcheckstyle.skip=true -Dspotbugs.skip=true clean package`），执行前剥离宿主机 `SPRING_*` / `QWEN_MANAGED_AGENT_*` / `JAVA_TOOL_OPTIONS` 等环境变量，并将共享契约目录 `packages/core/src/managed-runtime/contracts` 纳入 Java 源码摘要；SDK 安装与服务打包/校验均先执行 Maven `clean` 以清除陈旧类文件。`--verify-java` 对 SDK 执行 `clean install`，对上述服务模块及其上游依赖执行 `clean verify`。独立的下游 `verification` 模块及其中的服务端测试不在本次构建范围内。
- **`npm run build:managed:runtime`（`--managed --no-java --no-web`）**：面向 Managed TS（`core` / `serve` / `cli`）与 `dist/cli.js` 的极速高频内循环。
- **`npm run build:managed:host`（`--managed-host`）**：执行 OpenAPI 同步、`npm run generate`，并按最小依赖链构建嵌入式 Managed Host（`browser-use`、`network-policy`、`acp-protocol`、`core`、`acp-bridge`、`sdk-protocol`、`sdk`，最后执行 `web-shell:build:managed-host`）。

### 3. `dev:managed-local` 联动与源码入口早期护栏

- **`scripts/managed-local-dev.mjs`**：将原有的 `npm run build -- --cli-only` + `npm run bundle` 替换为单条 `npm run build -- --managed --no-java`，在本地 Managed serve 开发中直接复用增量编译与前端/SDK 缓存；其监听路径闭包移除 `--managed` 不构建的 `--cli-only` 额外项（`packages/node-repl` 与 `packages/channels/plugin-example`），避免编辑它们时启动器陷入重复重建循环，同时直接复用 `scripts/managed-build.js` 导出的 `GLOBAL_BUILD_INPUT_PATHS` 与 `OPENAPI_SPEC_RELATIVE_PATH` 以及 Runner 输入 `CLI_RUNNER_INPUT_PATHS`（`scripts/ci/ephemeral-runner/` 下的 `fleet.mjs` 和 `manager.mjs`）、bundle 额外输入（`scripts/esbuild-shims.js`、`scripts/copy_bundle_assets.js`、`integrations/external-context/src`、`docs/users`）。委托前采样监听源文件 mtime（钳制到构建开始时间）并在委托构建成功后写入 `.qwen/managed-local-dev/js-build-stamp.json`，后续判定以该基线替代 `dist/cli.js` mtime，使内容未变的 touch 即使跳过 bundle 也能收敛而不会每次启动重复构建，同时构建期间的新保存与未来时间戳源文件仍会触发重建。复用前还会检查 `dist/web-shell` 或 `packages/web-shell/dist` 中是否同时存在 `index.html` 和 `assets/`。若两个目录均不完整，启动器会委托构建补齐 UI，即使运行时刚刷新了 CLI。 如果构建记录显示当前 CLI 由 `--no-web` 生成，即使已有完整 UI，也会委托构建检查 Web Shell 的输入，防止较新的 CLI 时间戳掩盖界面改动。构建记录写入失败时，启动器仅记录告警，不会中止已完成的构建：缺少 JS 记录时回退到 `dist/cli.js` 的 mtime 比较，缺少 SDK 记录时下次启动会重新安装 SDK。`scripts/managed-build.js` 与 `scripts/managed-local-dev.mjs` 共同通过 `scripts/managed-maven.js` 共享 Maven 仓库解析、POM `<version>` 解析（剥离 XML 注释/非项目块并拒绝占位符）与环境变量剥离逻辑。
- **`packages/serve/src/managed-local-runtime.ts`**：在 `resolveManagedLocalRuntime` 完成 `realpath` 解析后立即拒绝 `.ts`/`.tsx`/`.mts`/`.cts` 源码入口，指引开发者改用 `npm run dev:managed-local`（或 `npm run dev:managed-agent`）。

## 设计决策与依据

- **复合上游摘要消除跨模式缓存穿透**：将上游已落盘摘要纳入下游复合缓存键（`acpBridge`、`settings`、`serve`、`cli`、`bundle`），确保修改 `core` 后先执行 `--managed-host` 不会导致紧接着的 `--managed --no-java --no-web` 误跳过 `serve`、`cli` 或 `dist/cli.js`。
- **缓存落盘在 `.qwen/cache/managed-build-stamps.json`**：放在已被 `.gitignore` 忽略的 `.qwen/cache/` 下，绝不污染 `scripts/prepare-package.js` 与 `scripts/create-standalone-package.js` 扫描的 `dist/` 发布目录。
- **保持 `scripts/build.js` 的单文件 `--preflight` 兼容性**：通过按需动态 `import('./managed-build.js')`，确保 `scripts/tests/ci-build-cache.test.js` 单文件拷贝执行 `--preflight` 不受影响。 Managed 模式在参数校验和预检后首次解析导入时才加载 TypeScript，新检出的工作树可以先安装依赖。

## 约束与风险

- **中途失败保留已完成缓存**：`runManagedBuild` 在后置阶段失败时仍落盘已完成阶段的摘要，避免重试时重复执行前置重型构建。
- **外部手动重建**：传入 `--force` 可绕过缓存摘要；由 `scripts/build_package.js` 构建的摘要缓存包（`acp-protocol`、`core`、`settings`、`acp-bridge`、`serve`、`cli`）随后执行不带增量元数据的干净重建，而直接运行 `tsc --build` 的快速工作区仍复用各自的 `tsconfig.tsbuildinfo`。

## 验证计划与验收标准

1. 单元测试拆分为 `scripts/tests/managed-build.test.js`、`scripts/tests/managed-build-orchestration.test.js` 与 `scripts/tests/managed-build-caching.test.js`，覆盖参数冲突校验、`scripts/build.js --managed` 分发入口（含构建后生成 `settings.schema.json` 顺序校验）、Java/Maven 工具链检查与 PATH 回退、共享 POM `<version>` 解析与环境变量剥离、摘要稳定性（忽略 `*.tsbuildinfo`/`junit.xml`）、TypeScript AST core 导入解析（含正则字面量投毒夹具）、冷/热缓存跳过、全局输入失效（`package.json`、共享构建脚本、`patches`）、分阶段缓存漏洞（`--no-web` 载荷、OpenAPI 生成器、sdk-protocol 共享类型、内联 `acp-protocol`/`network-policy` 输出、`docs/users`）、SDK JAR SHA-256 身份识别恢复、输出签名恢复、共享契约失效触发、跨模式失效、`--force`、失败阶段 stamp 清理、`--managed-host` 与 `--verify-java`；`scripts/tests/build-package-incremental.test.js` 覆盖 `scripts/build_package.js` 输出清单校验、复制资产剪枝、超大诊断流式转发、`TS5055` 回退重试与中断构建标记恢复；`scripts/tests/package-assets-resync.test.js` 覆盖 `copy_files.js` / `copy_bundle_assets.js` 目标目录全量重同步。
2. 既有回归套件（`scripts/tests/managed-local-dev.test.js`、`scripts/tests/managed-local-dev-hardening.test.js`、`scripts/tests/package-scripts.test.js`、`scripts/tests/ci-build-cache.test.js`、`scripts/tests/web-shell-managed-host-workflow.test.js`、`scripts/tests/package-assets.test.js`、`packages/serve/src/managed-local-runtime.test.ts`）全部通过。
3. 在本机 checkout 做真实环境验证：
   - 实测冷启动、热重跑与单文件改动下的 `npm run build:managed:runtime`、`npm run build:managed`、`npm run build:managed:host`，验证真实提速且 `git status` 干净。
   - 实跑 `npm run dev:managed-local -- --dry-run` 与活体 `npm run dev:managed-local -- --port 0 --managed-data-dir <tmp>`，确认端到端启动返回真实 HTTP 200 并干净停机。
   - 实跑 `npm run dev -- serve --managed` 确认立即拦截并输出指引。
   - 验证从仅运行时构建切换到本地启动器能补齐 UI，仅改协议包间接引用的 core 实现后 SDK 与 core 行为一致，并验证切换 Maven 仓库、删除所选仓库中的 SDK 后均触发安装。
