# 本地 Managed Agent 零门槛装配、`managed.javaHome` 与发布诊断加固

[English](2026-12-15-managed-local-dev-launcher.md) | [简体中文](2026-12-15-managed-local-dev-launcher.zh-CN.md)

状态：Proposed（本地 Managed Agent Dogfooding 切片 P1-3）

## 问题与动机

开发者在源码树或尚未发布服务端 JAR 的最新 CLI 版本（例如 `0.30.0`）上启动本地
Managed Agent（`qwen serve --managed`）时，目前存在三处明显阻塞：

1. **从源码启动需要手动串行 4 步装配**：开发者必须手工安装同仓兄弟 Java SDK
   （`packages/sdk-java/qwencode`）到 `~/.m2` 以避免同号陈旧构件污染、手工打包
   `packages/managed-agent-server` 的 `server` 可执行 `-exec.jar`、构建并打包
   Node CLI（`dist/cli.js`）、调用 `scripts/managed-local-package.js` 装配匹配当前
   CLI 版本与 SHA-256 的 `managed-runtime` 目录，再手工携带 `JAVA_HOME` 与
   `QWEN_MANAGED_LOCAL_RUNTIME_DIR` 拉起 `node dist/cli.js serve --managed`。
2. **多 JDK 机器体验差且报错不透明**：`resolveSystemJava()` 仅检查 `JAVA_HOME`
   与 `PATH`，缺少持久化的用户/系统级配置项；当宿主机默认 `java` 不是 21（例如默
   认 JDK 27、同时另装了 JDK 21）时，只抛出模糊的 `"Could not verify Java 21 at
<path>"`，既不报告实际检测到的 Java 主版本，也不给出可操作的配置命令。同样，当
   目标 CLI 版本尚未发布服务端 JAR（如 `v0.30.0` 实测 OSS 返回 403、GitHub
   Release 返回 404）时，下载报错未区分「版本未发布」与「网络故障」，也未提示开发
   者可使用 `npm run dev:managed-local` 或 `QWEN_MANAGED_LOCAL_RUNTIME_DIR`。
3. **发布 workflow 静默连续失败导致近期版本缺失 JAR**：核查 `QwenLM/qwen-code`
   近期的 `release-managed-runtime.yml` 实际运行日志，发现 `v0.29.7`–`v0.30.0`
   全部失败，对应两个确凿根因：
   - `v0.29.7`–`v0.29.10` 均失败在 `Verify the executable JAR and publication
profile`（`mvn clean verify -Pcentral-release`）：
     `packages/managed-agent-server/contracts/src/main/java/com/alibaba/qwen/code/runtimebroker/BrokerValues.java:113`
     的 Javadoc 注释包含未转义的 `<=128`（触发 `error: malformed HTML`）。
   - `v0.30.0` 失败在 `Verify and install the SDK from the same source`：按 tag
     触发的 `release` job 每次均处于 Maven 冷缓存状态，`ubuntu-latest` 共享出口在
     默认并发（5 线程）与默认重试（`count=3`，约 35 秒）下，运行约 65 秒即因
     Maven Central `HTTP 429 Too Many Requests` 失败退出。

## 目标

- 新增一键本地开发启动命令 `npm run dev:managed-local`
  （`scripts/managed-local-dev.mjs`），自动探测可用的 Java 21、按需增量构建过期的
  Java/JS 产物、通过 `scripts/managed-local-package.js` 装配带匹配当前版本号与
  SHA-256 的 lite `managed-runtime` 目录，并以 `JAVA_HOME` +
  `QWEN_MANAGED_LOCAL_RUNTIME_DIR` 拉起 `node dist/cli.js serve --managed`（透传
  其余 CLI 参数）。
- 新增仅限运维/用户作用域（`User`、`System`、`SystemDefaults`）的可选配置
  `managed.javaHome`，绝不采信不可信的 workspace 配置。
- 优化 `resolveSystemJava()` 与 `installManagedLocalRuntime()` 的诊断文案：报告实
  际检测到的 Java 主版本、明确区分「版本未发布（403/404）」「网络/镜像故障」与
  「校验失败」，并给出明确的配置与源码启动指引。
- 在不禁用任何测试或 Javadoc 门禁的前提下，修复导致 `release-managed-runtime.yml`
  近期缺 JAR 的两个根因，并在 workflow 元测试中钉住防回归契约。

## 非目标 / 切片边界

为避免与并行 Dogfooding 切片冲突，本切片严格**不修改**：

- `packages/cli/src/serve/managed-local-serve.ts`（归 P1-1 / P1-2）
- `packages/cli/src/commands/serve.ts`（归 P1-2）
- `packages/cli/src/serve/managed-local-models.ts`（归 P2-1）
- `packages/managed-agent-server/persistence/src/main/resources/db/managed-schema/V1__managed_schema.sql`
  （归 P2-2）
- `packages/web-shell/**`（归 P1-4 / P2-3）

## 方案设计

### 1. `managed.javaHome` 配置 Schema 与信任边界

- 新建独立模块 `packages/cli/src/config/managed-settings-schema.ts` 导出
  `MANAGED_SETTINGS_SCHEMA`，并在 `packages/cli/src/config/settingsSchema.ts` 中
  以 `managed: MANAGED_SETTINGS_SCHEMA` 挂载（使 5000+ 行的 `settingsSchema.ts` 仅
  增加 2 行，远低于生产文件体积棘轮预算）。
- 在 `packages/cli/src/config/settingsUtils.ts` 的 `WORKSPACE_RESTRICTED_SETTINGS`
  中添加 `{ section: 'managed', key: 'javaHome' }`。该单一真源自动驱动：
  - 合并时剥离 workspace 层的 `managed.javaHome`；
  - workspace 文件尝试设置该键时输出忽略警告；
  - TUI 设置面板在 Workspace 作用域下隐藏该键；
  - Daemon 工作区设置写入路由拒绝写入（`workspace_restricted_setting`）。
- 运行 `npm run generate:settings-schema` 同步生成
  `packages/vscode-ide-companion/schemas/settings.schema.json`。

### 2. 运行时 Java 21 解析与缺失/未发布诊断

#### `packages/cli/src/serve/managed-local-runtime.ts`

`resolveSystemJava()` 严格按以下优先级解析：

1. **显式 `JAVA_HOME` 环境变量（最高优先级）**：若已设置但缺少可执行 `bin/java`
   或不是 Java 21，直接报错，不静默回退到配置或 `PATH`。
2. **用户/系统配置 `managed.javaHome`**：通过
   `loadSettings(process.cwd(), { consumeCorruptionEnvVars: false, skipLoadEnvironment: true, skipWorkspaceSettings: true, workspaceTrusted: false })`
   仅读取 `SystemDefaults -> User -> System` 作用域，绝不采信 workspace 配置。支持
   `~` / `~/` 展开为 `os.homedir()`。纯空白字符串视为未配置；非字符串或无效路径直
   接报错并标明来源为 `managed.javaHome`。
3. **`PATH` 上第一个可执行 `java`**：过滤空 `PATH` 片段，防止误探当前工作目录。

版本校验继续执行 `<java> -XshowSettings:properties -version`（保留既有 10 秒超时
与 64 KiB 缓冲上限）：

- 若命令失败、超时或输出不含 `java.specification.version`，报错
  `Could not verify Java 21 at <java> (from <source>).`。
- 若解析出的 `java.specification.version` 不是 `21`（例如 `27`），明确报错
  `Found Java <detected> at <java> (from <source>), but Java 21 is required.`。
- 所有报错均附带可操作指引：设置 `JAVA_HOME=/path/to/jdk-21`、在
  `~/.qwen/settings.json` 中配置 `"managed.javaHome"`，或将 Java 21 置于 `PATH`
  首位。
- 保持 `managed-local-runtime.ts` 中的 `process.env` 访问计数与
  `process-env-guard.test.ts` 白名单完全一致（`JAVA_HOME: 1`、`PATH: 1`、
  `QWEN_MANAGED_LOCAL_RUNTIME_DIR: 1`）。

runtime 目录缺失或 `manifest.json` 无效时的报错同时补充 `npm run
dev:managed-local` 提示。

#### `packages/cli/src/serve/managed-local-download.ts`

将每个镜像源的失败归类为五类：

- `not_published`：HTTP `404`。
- `forbidden`：HTTP `403`（OSS 对象不存在时返回 `403`，而 GitHub Releases 或公司
  出口代理的 `403` 通常代表限流或访问拒绝）。
- `network`：其他非 2xx HTTP 状态码（如 `429`、`5xx`）、网络传输异常、断流或超时。
- `integrity`：校验和文件格式非法、SHA-256 不匹配、非 JAR 魔数或超过大小限制。
- `local`：本地文件系统故障（`mkdtemp`、流式写盘 `ENOSPC`/`EACCES`/`EROFS`、
  `readFile`、`open`、`writeFile`、`rename`），命中后立即终止重试，不再对满盘或无
  权目录重复下载。

安装失败时，按失败类型输出针对性诊断：

- 任意 `local` 失败：明确报出本地文件系统错误，提示检查目标目录磁盘剩余空间与权
  限（或设置 `QWEN_MANAGED_LOCAL_RUNTIME_DIR`）。
- 任意 `integrity` 失败：明确说明下载产物校验未通过，并给出本地覆盖与源码启动方式。
- 未发布（`allUnpublished`：至少一个镜像返回 `404`，且所有失败均为 `404` 或 OSS
  `403`）：明确说明 `v<version>` 的托管运行时产物尚未发布到下载镜像，建议等待发布
  完成、设置 `QWEN_MANAGED_LOCAL_RUNTIME_DIR`，或在源码目录运行
  `npm run dev:managed-local`。
- 双镜像均返回 `403`（无 `404`）：**不**误判为「尚未发布」，而是说明 HTTP `403` 通
  常指示代理/防火墙拒绝、限流或镜像访问受限（同时注明 OSS 在发布前也可能返回
  403），并给出网络/代理排查建议。
- 全部为 `network`：明确指出网络/镜像错误，建议检查网络或代理、预装匹配的离线压
  缩包、设置 `QWEN_MANAGED_LOCAL_RUNTIME_DIR`，或在源码目录运行
  `npm run dev:managed-local`。
- 混合 `not_published` + `network` 或 `forbidden` + `network`：如实同时说明两类现
  象，不将 `403` 误述为「未找到」。

### 3. 一键本地开发启动器（`npm run dev:managed-local`）

在根 `package.json` 新增 `"dev:managed-local": "node scripts/managed-local-dev.mjs"`。

#### 命令行参数

启动器自身参数（出现在 `--` 之前）：

- `--java-home <dir>` / `--java-home=<dir>`：显式指定 Java 21 目录（无效或非 21
  时直接报错，不回退）。
- `--skip-java-build`：跳过 SDK 与 Server 的 Maven 构建，复用已有的
  `packages/managed-agent-server/server-local/target/qwen-managed-agent-server-local-<ver>-exec.jar`。
- `--skip-js-build`：跳过委托的 Managed JS/Web Shell 构建，复用已有的
  `dist/cli.js`。
- `--runtime-dir <dir>` / `--runtime-dir=<dir>`：自定义本地装配的 `managed-runtime`
  缓存目录（默认 `.qwen/managed-local-dev/managed-runtime/<cliVersion>/<target>`）。
- `--dry-run` / `--prepare-only`：完成 JDK 21 探测、按需增量构建与 runtime 装配，
  输出最终启动计划后以 0 退出，不驻留启动服务。
- `--help` / `-h`：打印用法说明并退出 0。

其余全部参数（及 `--` 之后的所有参数）按原顺序透传给
`node dist/cli.js serve --managed ...`（如 `--port 4180`、`--managed-data-dir`、
`--open`）。

#### Java 21 探测优先级

每个候选路径均通过运行 `<home>/bin/java -XshowSettings:properties -version` 权威
校验 `java.specification.version = 21`：

1. `--java-home`（显式指定，不满足则立即报错）。
2. `JAVA_HOME`（若指向非 21 版本，输出提示并继续向下探测）。
3. 用户/系统配置 `managed.javaHome`（优先级 `System` > `User` > `SystemDefaults`，
   不读取 workspace 配置，支持 JSONC 注释、与 core `resolveEnvVarsInString` 一致的
   `$VAR`/`${VAR}` 展开与主目录 `.env` 回退并跳过内部密钥变量、以及 `~` 展开；非字
   符串值直接报错）。
4. `PATH` 上的 `java` 可执行文件（跳过空段防止误探 `<cwd>/java`，解析符号链接反推
   所在 JDK 目录）。
5. 常见本机多 JDK 目录候选（先按 `release` 文件预筛，避免对无关目录误拉进程）：
   - `$HOME/opt`、`$HOME/.sdkman/candidates/java`、`$HOME/.jenv/versions`、
     `$HOME/.asdf/installs/java`、`$HOME/.mise/installs/java`、`$HOME/.jdks`
   - `/usr/lib/jvm`、`/usr/java`、`/opt/java`、`/opt`
   - macOS：`/usr/libexec/java_home -v 21`、
     `/Library/Java/JavaVirtualMachines/*/Contents/Home`、
     `$HOME/Library/Java/JavaVirtualMachines/*/Contents/Home`、
     `/opt/homebrew/opt/openjdk@21`、`/usr/local/opt/openjdk@21`

若全部候选均不可用，报错汇总所有已检查路径及检测到的主版本。

#### 增量构建与 runtime 装配

1. **Java SDK（`packages/sdk-java/qwencode`）**：
   - 剥离注释与 `<parent>`/`<dependencies>`/`<build>`/`<profiles>`/`<properties>`
     等非项目块后解析 `pom.xml` 项目 `<version>`；遇到未解析的 `${...}` 占位符或
     非法坐标快速失败。
   - 按优先级解析实际本地仓库（`QWEN_MANAGED_MAVEN_REPO_LOCAL` 覆盖值 >
     `MAVEN_ARGS` 中的 `-Dmaven.repo.local` > `MAVEN_OPTS` > Maven settings 的
     `<localRepository>` > `~/.m2/repository`），展开覆盖值开头的 `~`，并通过
     `-Dmaven.repo.local` 显式传入解析结果，确保校验与安装位置一致；结合
     worktree 级指纹文件（`.qwen/managed-local-dev/sdk-java-stamp.json`，记
     录 `repoRoot`、`sdkVersion`、`m2RepoDir` 与 JAR mtime），既防止跨 worktree
     同号旧构件污染，也在使用 `-Dmaven.repo.local` 时保证二次启动复用。
   - 过期且未传 `--skip-java-build` 时，以探测到的 `JAVA_HOME` 执行
     `mvn --batch-mode --no-transfer-progress -f packages/sdk-java/qwencode/pom.xml clean install -DskipTests -Dgpg.skip=true -Dmaven.javadoc.skip=true`。
2. **Managed Agent Server（`packages/managed-agent-server`）**：
   - 解析项目 `<version>`（遇到子 POM 缺直接项目版本或 `${...}` 占位符时快速失败）。
   - 目标产物：`packages/managed-agent-server/server-local/target/qwen-managed-agent-server-local-<ver>-exec.jar`。
   - 当产物缺失、刚重装了 SDK 或 `packages/managed-agent-server`（排除
     `target/`、`verification/` 与 `distribution/`）以及
     `packages/core/src/managed-runtime/contracts` 下任一源码/契约/POM 新于产物
     时，执行
     `mvn --batch-mode --no-transfer-progress -f packages/managed-agent-server/pom.xml -pl server-local -am -Pmanaged-local-aot clean package -DskipTests -Dcheckstyle.skip=true -Dspotbugs.skip=true`。
3. **CLI JS Bundle（`dist/cli.js`）**：
   - 未传 `--skip-js-build` 时，`dist/web-shell` 和 `packages/web-shell/dist` 至少有一个目录必须同时包含 `index.html` 和 `assets/`。若两处均不完整，即使 `dist/cli.js` 时间戳最新也会触发委托构建。 如果构建记录显示当前 CLI 由 `--no-web` 生成，即使已有完整 UI，也会委托构建检查 Web Shell 的输入，防止较新的 CLI 时间戳掩盖界面改动。
   - 未传 `--skip-js-build` 时，若 `dist/cli.js` 缺失或旧于共享全局构建输入（`GLOBAL_BUILD_INPUT_PATHS`：根 `package.json`、`pnpm-lock.yaml`、`pnpm-workspace.yaml`、`tsconfig.json`、`.npmrc`、`.pnpmfile.mjs`、`esbuild.config.js`、共享 Managed 构建配方脚本与 `patches`）、OpenAPI 规范（`packages/managed-agent-server/contracts/src/main/resources/openapi/managed-agent-public-api.openapi.json`）、Runner 输入 `CLI_RUNNER_INPUT_PATHS`（`scripts/ci/ephemeral-runner/` 下的 `fleet.mjs` 和 `manager.mjs`）、bundle 额外输入（`scripts/esbuild-shims.js`、`scripts/copy_bundle_assets.js`、`integrations/external-context/src`、`docs/users`）、`packages/cli` 以及从
     `packages/cli/package.json` 传递解析得到的 CLI 依赖闭包工作区包（含
     `worker-gateway` / `generated-ui` 额外构建项；排除
     `*.test.*`/`*.spec.*`/`__tests__`/`e2e`/`generated`/`junit.xml`），执行
     `npm run build -- --managed --no-java`；增量复用与阶段跳过由
     `.qwen/cache/managed-build-stamps.json` 中的 Managed 构建缓存戳控制。启动器在委托前采样监听源文件 mtime（钳制到构建开始时间），委托构建成功后写入 `.qwen/managed-local-dev/js-build-stamp.json` 作为基线，后续判定与该基线比较，使内容未变的 touch 即使 `npm run bundle` 跳过重写 `dist/cli.js` 也能收敛，同时构建期间的新保存与未来时间戳源文件仍会触发重建。
   - 启动器忽略 TypeScript 缓存文件（`*.tsbuildinfo`），并检查 `docs/users` 及其子目录的修改时间，以识别文档删除和重命名。若整个目录已删除，但 `dist/bundled/qc-helper/docs` 中仍有文件，启动器会触发重建。
4. **装配 `managed-runtime` 目录**：
   - 按被拉起 CLI 一致的优先级解析 `cliVersion`（`env.CLI_VERSION || package.json.version`），确保暂存清单与 `getCliVersion()` 始终匹配。
   - 若目标目录是合法的 managed-runtime 载荷且 `manifest.json` 匹配 `cliVersion`、
     `target`、`javaSource: 'system'` 及当前 `-exec.jar` 的 SHA-256，则直接复用；
   - 否则先在同级临时目录调用 `scripts/managed-local-package.js` 的
     `copyManagedLocalRuntime({ destination, serverJar, version, target, runtime: 'node' })`
     装配后替换。为防止 `--runtime-dir` 误传造成数据丢失，经符号链接规范化后拒绝文
     件系统根目录、`repoRoot`/`homeDir` 及其任意祖先目录、非目录/悬空符号链接路径，
     以及任何非空但并非严格已暂存 managed-runtime 载荷（须为 `schemaVersion: 1` 的
     `manifest.json` + `server.jar` 且无其他无关文件）的目录。
5. **启动服务**：
   - `runManagedLocalDev` 声明为 `async`，使所有启动前校验失败均以 Promise rejection
     进入入口 `.catch` 并输出干净的 `[dev:managed-local] Error: ...`（无原始堆栈）。
   - 以 `JAVA_HOME` 与 `QWEN_MANAGED_LOCAL_RUNTIME_DIR` 拉起
     `node dist/cli.js serve --managed ...passthroughArgs`，继承 stdio、转发
     `SIGINT`/`SIGTERM` 并透传退出码。

### 4. 发布 Workflow 根因修复

1. **修复 `BrokerValues.java:113` 的 Javadoc HTML 错误，并在 PR CI 前置 Javadoc 门禁**：
   - 将 `binding id (<=128)` 转义为 `binding id ({@code <=128})`（与同文件第 80 行保
     持一致），使 `mvn clean verify -Pcentral-release` 在保留 Javadoc 门禁的前提下通
     过校验。
   - 在 `.github/workflows/sdk-java.yml` 的 `jobs.test`（Linux + Java 21）新增
     `Verify Managed Agent Server Javadoc` 步骤，执行
     `mvn --batch-mode --no-transfer-progress -pl '!verification' -Pcentral-release -DskipTests -Dgpg.skip=true -Dcheckstyle.skip=true package`，
     在 PR 阶段即拦截非法 Javadoc HTML，避免拖到发版才暴露。
2. **加固 `.github/workflows/release-managed-runtime.yml` 应对 Maven Central 冷缓存
   429 限流**：
   在 `jobs.release.env` 中定义 `MAVEN_RETRY_FLAGS` 并直接传给每条 `mvn` 命令（同
   时打印 `mvn --version`）：
   ```yaml
   MAVEN_RETRY_FLAGS: '-Daether.connector.basic.threads=2 -Daether.connector.http.retryHandler.count=8 -Daether.connector.http.retryHandler.interval=10000 -Daether.connector.http.retryHandler.serviceUnavailable=429,502,503,504'
   ```
   - 不依赖 Maven ≥ 3.9 的 `MAVEN_ARGS`，在任意 Maven 版本均可生效，并打印
     `mvn --version` 使实际 Maven/Resolver 版本可见；
   - 将冷缓存下载并发从默认 5 降为 2，降低触发 Maven Central 突发限流的概率；
   - 将线性 HTTP 退避重试窗口扩展至精确 360 秒（`10+20+30+40+50+60+70+80 = 360 s`，
     6 分钟，默认约 30 秒），同时保留 Resolver 默认 300 000 ms 的 `intervalMax`，确
     保长 `Retry-After` 响应头正常重试而不被提前放弃；
   - 显式覆盖 `429,502,503,504`（扩展 Resolver 1.9 默认的 `429,503` 并保持
     Resolver 2.0 的 `429,502,503,504` 不收窄）；
   - 保持官方 Maven Central 供应链、保留 `ubuntu-latest` 与全部测试/Javadoc 门禁，
     不引入 `repo.maven.apache.org` 字面量，并控制在 workflow 体积增长容差内。
3. **更新 workflow 元测试**：
   在 `scripts/tests/managed-runtime-release.test.js` 新增断言钉住发布阶段每条
   `mvn` 命令上的 `${MAVEN_RETRY_FLAGS}`、`mvn --version` 打印以及 `sdk-java.yml`
   中的 PR 期 `Verify Managed Agent Server Javadoc` 步骤（并在
   `scripts/tests/sdk-java-workflow.test.js` 同步 `jobs.test` 的 Maven 步骤计数）。

## 验收标准

1. `npm run generate:settings-schema` 产出干净且已提交的
   `packages/vscode-ide-companion/schemas/settings.schema.json`，包含
   `managed.javaHome`。
2. workspace 作用域的 `managed.javaHome` 会被合并剥离、告警并被工作区设置写入路由
   拒绝；未设 `JAVA_HOME` 时按 `System` > `User` > `SystemDefaults` 生效，设了
   `JAVA_HOME` 时仍以 `JAVA_HOME` 为最高权威。
3. 在默认 `PATH` 为 JDK 27、且 `~/opt/jdk-21.0.9+10` 存在 JDK 21 的宿主机上：
   - 未设 `JAVA_HOME` 与 `managed.javaHome` 时，`resolveSystemJava()` 报错明确报告
     `Found Java 27 at ... (from PATH), but Java 21 is required` 并给出
     `JAVA_HOME` / `managed.javaHome` 配置指引；
   - `npm run dev:managed-local -- --dry-run` 自动发现 JDK 21、完成装配并通过
     `resolveManagedLocalRuntime()` 校验。
4. `installManagedLocalRuntime()` 明确区分 HTTP 403/404 未发布与网络/超时故障，并
   提示 `npm run dev:managed-local` 与 `QWEN_MANAGED_LOCAL_RUNTIME_DIR`。
5. `mvn -f packages/managed-agent-server/pom.xml package -Pcentral-release
-DskipTests -Dgpg.skip=true` 全模块 `maven-javadoc-plugin:jar` 零错误通过。
6. `npm run build && npm run typecheck`、`check:serve-boundary`、
   `check:serve-fast-path-bundle`、`ts-file-size-ratchet` 与全部定向 CLI / scripts
   单测及 workflow 元测试全绿。
