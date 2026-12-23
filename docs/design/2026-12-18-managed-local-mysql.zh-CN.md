# Managed Agent 本地模式（`qwen serve --managed`）支持 MySQL

[English](2026-12-18-managed-local-mysql.md) | [简体中文](2026-12-18-managed-local-mysql.zh-CN.md)

状态：已实现。日期：2026-12-18。

## 问题与现状

`qwen serve --managed` 用一条命令同时拉起融合本地 daemon、Managed Agent
Java 控制面（`managed-local` Spring profile）以及 Hosted Harness。当前控制面
数据源被无条件锁定为嵌入式 H2 文件库（`<dataDir>/database/managed.mv.db`），
由三道机制共同强制执行：

1. **CLI 参数面**：`SUPPORTED_MANAGED_LOCAL_FLAGS` 不包含任何数据库参数，
   `managed.*` 配置也只有 `managed.javaHome`。
2. **启动器环境清洗**：`managedLocalJavaEnvironment()` 会清洗宿主机上的
   `SPRING_*` 环境变量，避免无关的宿主配置误改本地持久化目标。
3. **Java `managed-local` profile**：`ManagedLocalConfiguration` 逐字校验
   `spring.datasource.url` 必须等于私有 H2 文件库 URL，硬编码 `org.h2.Driver`，
   并创建 `<dataDir>/database/` 目录；此外，CLI 升级前备份
   （`managed-local-storage-doctor.ts`）、启动失败诊断以及 WebShell 本地运维
   卡片（`ManagedLocalOpsCard.tsx`）都默认假设底层是 H2 文件存储。

另一方面，随发行包分发的 `qwen-managed-agent-server` 可执行 JAR 已经打包了
`com.mysql:mysql-connector-j`、`org.flywaydb:flyway-mysql`、`Druid`、
`ManagedDataSourceDefaults.applyMySqlDefaults(...)` 以及完整的 MySQL 8
Flyway 与 `ManagedSchema` 校验链。当前希望在 `qwen serve --managed` 中接入
已有本机、Docker、局域网或云上 MySQL 的用户，只能转而搭建完整的多进程参考部署。

## 目标与范围

### 范围内

1. **提供 CLI 参数、专用环境变量与用户/系统配置三种显式 MySQL 入口**（同时
   继续清洗宿主机 `SPRING_*`）：
   - CLI 参数（须配合 `--managed` 使用）：`--managed-db-url`、
     `--managed-db-username`、`--managed-db-password`、
     `--managed-db-password-file`。
   - 专用环境变量：`QWEN_MANAGED_LOCAL_DB_URL`、
     `QWEN_MANAGED_LOCAL_DB_USERNAME`、`QWEN_MANAGED_LOCAL_DB_PASSWORD`、
     `QWEN_MANAGED_LOCAL_DB_PASSWORD_FILE`。
   - `settings.json` 中的 `managed.database` 配置（`url`、`username`、
     `password`、`passwordEnv`、`passwordFile`），与 `managed.javaHome` 一致，
     仅允许 User / System / SystemDefaults 作用域，剥离并拒绝 Workspace 作用域。
2. **Java `managed-local` profile 适配 MySQL**：
   - `ManagedLocalConfiguration` 同时支持私有 H2 文件库（默认不变）与经过严格
     校验的 MySQL JDBC URL（`jdbc:mysql://...` 或 `jdbc:mysql+srv://...`，本机
     与远端均支持）。
   - 为 MySQL 连接池自动调用 `ManagedDataSourceDefaults.applyMySqlDefaults(...)`，
     确保连接自动开启 `STRICT_TRANS_TABLES`、`READ COMMITTED`、有界超时以及
     Connector/J statement cache。
   - 保持全部本地安全不变量：loopback HTTP 监听、`signed` 认证、`<dataDir>`
     下私有 `local-process` 工作区与运行态目录、禁用 H2 控制台、锁定 JDBC 驱动，
     并 fail-closed 拒绝 URL 内嵌凭据、系统库以及高危 Connector/J 参数。
3. **本地全链路适配**：
   - 在 `storage-meta.json` 中记录 `databaseEngine` 与脱敏后的 `databaseTarget`，
     对同一 `--managed-data-dir` 的跨引擎切换（H2 ↔ MySQL）或跨 MySQL 库切换
     做 fail-closed 拒绝，避免工作区与持久化 worker 错乱或静默回退到空 H2。
   - MySQL 模式下跳过 `<dataDir>/database/` 创建与 H2 文件备份，提供面向 MySQL
     的启动失败分类诊断与密码脱敏。
   - 在 `/managed/local/ops/status` 中返回可选的 `databaseEngine` 与脱敏
     `databaseTarget`，并在 `ManagedLocalOpsCard` 中准确展示 MySQL 信息，避免
     误显示 `H2 数据库: 0 B`。
4. **文档与验证**：
   - 更新中英文用户文档（`docs/users/managed-local-serve*.md`、
     `docs/users/qwen-serve-config*.md`），重新生成 `settings.schema.json`，并
     通过 Java 单测、CLI/settings/WebShell 单测以及真实数据库端到端启动验收。

### 范围外

- 不包含 H2 到 MySQL 的数据导入或迁移工具（切换到 MySQL 时使用独立
  `--managed-data-dir` 与空/专属 MySQL catalog）。
- 不负责自动安装、启停或备份 `mysqld` 进程（用户连接已有 MySQL 实例，并使用
  `mysqldump` 等常规 MySQL 工具完成备份）。
- 不支持多个 `qwen serve --managed` 实例共享同一 `--managed-data-dir` 或同一
  MySQL catalog 进行多写。
- 不放宽 `managed-local` 的 loopback 监听、`signed` 认证或私有本地 Workspace
  边界。

## 设计决策与依据

### 1. 配置面与优先级

优先级严格为：**CLI 参数 > 专用环境变量 > 用户/系统 settings（`System` >
`User` > `SystemDefaults`） > 默认嵌入式 H2**。

- **继续清洗宿主机 `SPRING_*`**：`managedLocalJavaEnvironment()` 保持对
  `SPRING_*`、`SERVER_*`、`MANAGEMENT_*`、`JAVA_TOOL_OPTIONS`、
  `JDK_JAVA_OPTIONS`、`_JAVA_OPTIONS`、`QWEN_HOSTED_*`、`QWEN_SERVER_TOKEN`、
  非 telemetry 的 `QWEN_MANAGED_AGENT_*` 以及 `QWEN_MANAGED_LOCAL_DB_*` 的清洗，
  仅在解析出 MySQL 配置后向 Java 子进程精准注入 `SPRING_DATASOURCE_*`，避免
  终端里其他 Spring 项目的环境变量误改本地模式数据库连接。
- **Harness 环境隔离**：从 Hosted Harness 子进程环境中移除
  `QWEN_MANAGED_LOCAL_DB_*` 与 `SPRING_DATASOURCE_*`；Harness 始终通过控制面
  HTTP Session Store 持久化，无需接触数据库凭据。配置了
  `managed.database.passwordEnv` 时，即使更高优先级的 CLI/环境变量/文件密码
  胜出，解析器仍会返回该变量名；启动器在创建任何子进程前从自身环境中删除该
  变量以及 `QWEN_MANAGED_LOCAL_DB_*`、`SPRING_DATASOURCE_*`，使融合本地
  daemon、Java、Harness、Runtime worker 以及本地 ACP/Workspace shell 都不会
  继承数据库凭据。daemon 也会在加载 env 文件后以及重载覆盖后对有效运行时
  环境快照应用相同的键排除并清理重载后的进程环境，因此主目录或工作区的
  `.env` 无法把已配置密码重新带入本地 ACP。ACP 与 Hosted Harness 子进程还会
  收到携带排除规则（固定前缀以及已配置的 `passwordEnv` 名，即使 CLI 密码胜出）
  的标记环境变量；设置环境加载与重载会跳过这些键以及标记本身，因此子进程无法
  在 ACP 或 Harness 启动以及后续工作区设置重载时恢复它们。
- **禁止半配置静默回退 H2**：若提供了用户名或密码配置但未配置数据库 URL，在
  锁定或创建数据目录前直接报错，防止用户误以为连上了 MySQL 实际却写入了 H2。
- **密码安全处理**：
  - 同一配置层内互斥的密码来源同时出现时直接拒绝（CLI：`--managed-db-password`
    与 `--managed-db-password-file`；环境变量：`QWEN_MANAGED_LOCAL_DB_PASSWORD`
    与 `QWEN_MANAGED_LOCAL_DB_PASSWORD_FILE`；settings：`password`、`passwordEnv`
    与 `passwordFile`）。
  - 传入 `--managed-db-password` 时向 stderr 输出与 `--token` 同风格的进程命令行
    可见性警告，不回显密码。
  - 密码文件要求为非符号链接的常规文件（`<= 16 KiB`），在 POSIX 上拒绝开放
    group/other 权限（`(mode & 0o077) === 0`）；读取时仅剥离末尾单个 `\r?\n`。
  - 配置了 `managed.database.passwordEnv` 时，对应环境变量必须存在，未定义时
    fail-closed 拒绝。
  - 显式传入空串 `""` 或各层均未配置密码时解析为 `""`，兼容无密码本地开发库；
    resolver 同时报告是否存在已配置的密码来源（含显式空值），使重启守卫能区分
    显式选择无密码与完全遗漏密码。
  - 最终解析出的密码在共享 resolver 返回前统一校验：包含 NUL 字节（`\0`）时
    直接拒绝，错误消息不包含密码内容（覆盖 UTF-16LE 等密码文件、CLI、环境变量
    与 settings），使启动预校验与重启守卫都在拉起或停止任何进程前失败。
  - 非空密码会加入 `localOps.redactedSecrets` 与启动诊断脱敏列表，避免出现在日志
    或报错片段中；短于八字符的已配置密码在运维日志读取器中也会按独立 token 脱敏。

### 2. URL 校验与 Java `ManagedLocalConfiguration`

CLI（`managed-local-database.ts`）与 Java（`ManagedLocalConfiguration.java`）
执行一致的 fail-closed MySQL URL 校验：

- 仅允许 `jdbc:mysql://` 与 `jdbc:mysql+srv://` 前缀（支持本机与远端地址，禁止
  空白与控制字符）。
- authority 必须非空，且禁止包含 `userinfo@`。
- path 必须指定非空数据库/catalog 名称，且禁止使用系统库（`mysql`、`sys`、
  `information_schema`、`performance_schema`）；percent 解码后的 catalog 同样
  禁止包含 `/`、`?`、`#`、空白或控制字符（含 C1 区 `0x7f–0x9f`），保证脱敏
  `databaseTarget` 不携带查询串或片断定界符。
- 查询参数（对原始名和 percent-decoded 后的名称均按大小写不敏感检查）禁止携带
  凭据参数（`user`、`password`）以及高危 Connector/J 类加载、反序列化或本地文件
  读取参数（`autoDeserialize`、`queryInterceptors`、`statementInterceptors`、
  `allowLoadLocalInfile`、`allowUrlInLocalInfile`、`allowLoadLocalInfileInPath`、
  `socketFactory`、`authenticationPlugins`、`defaultAuthenticationPlugin`、
  `authenticationWebAuthnCallbackHandler`、
  `authenticationOpenidConnectCallbackHandler`、`logger`、
  `profilerEventHandler`、`clientInfoProvider`、`serverConfigCacheFactory`、
  `parseInfoCacheFactory`、`queryInfoCacheFactory`、`exceptionInterceptors`、
  `connectionLifecycleInterceptors`、`propertiesTransform`、
  `loadBalanceExceptionChecker`、`loadBalanceStrategy`、
  `ha.loadBalanceStrategy`、`haLoadBalanceStrategy`、
  `serverRSAPublicKeyFile`、`trustCertificateKeyStoreUrl`、
  `clientCertificateKeyStoreUrl`、`ociConfigFile`、`idTokenFile`、多因子凭据属性
  `password1`、`password2`、`password3`，命名管道本地文件属性 `protocol`、
  `path`、`namedPipePath`，以及会改变连接目标的属性 `host`、`port`、`dbname`、
  `address`、`dnsSrv`）。两份黑名单共同钉在同一个
  共享夹具
  `packages/managed-agent-server/verification/src/test/resources/managed-local/mysql-disallowed-query-params.txt`
  上；CLI 与 Java 两侧测试都断言与它集合相等、且其中每一项都被拒绝，两份副本
  不会悄悄漂移。
- 两侧都拒绝 catalog 路径中裸写的 `+`：Connector/J 会把它解码为空格，字面加号
  必须写作 `%2B`；Java 测试用 Connector/J 自身的 `ConnectionUrl` 解析已接受的
  URL，并断言解析出的 host、port 与数据库名与校验目标一致。
- 原始 URL 中的未解析 Spring 占位符（`${...}`）会在打开存储状态前被拒绝，
  避免 Spring 环境绑定展开出与数据目录绑定目标不同的 catalog；Java profile
  测试覆盖 Spring 环境到 DataSource 的绑定步骤，原始属性检查会拒绝获胜的
  datasource 属性源中的此类占位符。
- 两侧对 catalog 与查询参数名的 percent 解码都采用严格 UTF-8：畸形、过长、
  截断或代理项 UTF-8 字节序列一律拒绝而非替换，与 `decodeURIComponent` 保持一致。
- `application-managed-local.yml` 移除硬编码的 `driver-class-name`，并把用户名
  `qwen`（它同时也是从 `application.yml` 继承来的 MySQL 默认值）显式覆盖为空；
  `ManagedLocalConfiguration` 只在 H2 分支套用 `qwen` / 空密码这组 H2 凭据，
  因此只给 MySQL URL、不给用户名时会直接失败，而不是以 `qwen` 身份去认证。
  它对精确匹配的私有 H2 URL 锁定 `org.h2.Driver`，
  对合法 MySQL URL 锁定 `com.mysql.cj.jdbc.Driver`，并拒绝任何不匹配的显式
  `spring.datasource.driver-class-name`。
- MySQL 连接池统一调用 `ManagedDataSourceDefaults.applyMySqlDefaults(dataSource)`
  （同时将 `ManagedDataSourceDefaults.isMySqlFamily` 补齐对 `jdbc:mysql+srv:` 的
  识别，与 `MySqlStatementCache.fillDefaults` 保持一致）。
- MySQL 模式下 `ManagedLocalConfiguration` 仅创建并校验 `runtime`、`workspaces`
  与 `legacy`（`0700` 非符号链接目录），不再创建 `<dataDir>/database/`。

### 3. 数据目录后端绑定保护（`storage-meta.json`）

每个 `--managed-data-dir` 保存了实例身份（`state.json` 中的 `installationId`
即 `tenantId`、签名密钥、私有端口）、持久化 worker 台账（`runtime/`）与应用
工作区（`workspaces/`）。在同一数据目录中混用 H2 与 MySQL，或在不同的 MySQL
库之间切换，都会导致工作区与持久化 worker 恢复状态错乱。

在 `ManagedLocalStorageMeta` 中新增可选字段 `databaseEngine`（`'h2' | 'mysql'`）
与脱敏后的 `databaseTarget`（如 `mysql://127.0.0.1:3306/qwen_managed_agent`，
不含凭据与查询参数）：

- **MySQL 模式启动**：若 `<dataDir>/database/` 已存在 H2 文件，或
  `storage-meta.json` 记录为 `databaseEngine: 'h2'`，或记录了不同的
  `databaseTarget`，均 fail-closed 拒绝启动并引导使用独立 `--managed-data-dir`。
  `databaseEngine` 与 `databaseTarget` 绑定会在 Java 启动前原子落盘；若绑定
  无法写入则启动失败，确保 MySQL 安装不会在没有持久绑定的情况下提供服务。
  记录了 `databaseEngine: "mysql"` 却缺少非空 `databaseTarget` 的元数据会在
  改写任何绑定前被拒绝，同时继续支持没有 engine 字段的旧 H2 元数据。
- **H2 模式启动**：若 `storage-meta.json` 记录为 `databaseEngine: 'mysql'`，
  或元数据已损坏且不存在可确立归属的嵌入式 H2 数据库文件，均 fail-closed
  拒绝启动；既有 H2 文件继续保留升级前备份恢复路径。
- 既有 H2 目录（`storage-meta.json` 尚无 `databaseEngine` 字段）继续平滑以 H2
  启动，并在就绪后写入 `databaseEngine: 'h2'`。
- MySQL 模式下跳过 H2 升级前文件快照；Java 通过 readiness 探针后写入
  `lastSuccessfulCliVersion`、`lastSuccessfulRuntimeFingerprint` 与
  `lastSuccessfulStartupAt`。

### 4. 启动失败诊断与本地运维面板适配

- `diagnoseManagedLocalStartupFailure` 新增 `databaseEngine`、`databaseTarget`
  与 `redactedSecrets` 参数：
  - `databaseEngine === 'mysql'` 时，公共 Flyway/schema 错误改用 MySQL 标题与
    适用于 MySQL 的恢复指引（不再提示替换 `<dataDir>/database` 或 H2 快照）。
  - 新增 MySQL 专属诊断分类：`mysql-connection-failed`、`mysql-auth-failed`、
    `mysql-catalog-invalid`、`mysql-session-requirements`。
  - 返回日志摘要前先对 `redactedSecrets` 做 `[REDACTED]` 脱敏。
- `ManagedLocalOpsStatusResponse['storage']` 新增可选 `databaseEngine` 与
  `databaseTarget`。MySQL 模式下 `databaseBytes` 为 `null`（而非 `0`），
  `ManagedLocalOpsCard` 展示 `数据库: MySQL (<target>)`，不再显示误导性的
  `H2 数据库: 0 B`。

## 约束与风险

- **Workspace 信任边界**：`managed.database` 加入 `WORKSPACE_RESTRICTED_SETTINGS`，
  且加载时使用 `skipWorkspaceSettings: true` 与 `workspaceTrusted: false`，防止
  不可信代码仓库篡改本地数据库连接或通过 `passwordEnv` / `passwordFile` 探测
  本机环境变量与文件。
- **MySQL 8 权限与 Flyway 启动探针**：用户须预先创建目标应用库，并授予该库权限
  及 `performance_schema.user_variables_by_thread` 的 `SELECT` 权限（与
  `packages/managed-agent-server/README.md` 一致）。诊断逻辑可识别缺库/缺权错误
  并给出具体授权指引。
- **不支持自动降级**：现有 Flyway 与 `ManagedSchema` 的 fail-closed 校验同样
  完整适用于 MySQL catalog。

## 验证计划与验收标准

1. **Java 侧验证**：
   - `ManagedLocalConfigurationTest` 覆盖默认 H2、MySQL URL 绑定与
     `ManagedDataSourceDefaults`（init SQL、超时、statement cache）、
     `jdbc:mysql+srv://`，以及对非法协议、篡改 H2 URL、内嵌凭据、系统库、高危
     Connector/J 参数、不匹配 driver、空用户名、开启 H2 控制台、非 loopback 监听
     的 fail-closed 拒绝。
   - `packages/managed-agent-server` 的 checkstyle、SpotBugs 与相关单测全部通过。
2. **Settings、CLI、SDK、WebShell 验证**：
   - `managed.database` schema 与 workspace 剥离测试通过，重新生成的
     `packages/vscode-ide-companion/schemas/settings.schema.json` 无漂移。
   - `managed-local-database.test.ts` 覆盖优先级（`cli > env > settings`）、URL
     校验、密码文件权限/符号链接/换行处理、`passwordEnv`、互斥源校验与半配置拒绝。
   - `serve.test.ts`、`fast-path.test.ts`、
     `managed-local-frontdoor-options.test.ts`、`managed-local-serve.test.ts`、
     `managed-local-state.test.ts`、`managed-local-storage-doctor.test.ts`、
     `managed-local-diagnostics.test.ts` 与 `ManagedLocalOpsCard.test.tsx` 全绿。
   - `npm run build`、`npm run typecheck`、`npm run lint` 以及 web-templates
     导出体积检查通过。
3. **真实数据库端到端验证**：
   - 起一个临时隔离的本地 MySQL 兼容实例，启动实际构建的 `qwen serve --managed`
     全栈连接该库，验证 Java readiness、Flyway 建表、默认 Workspace 创建、
     `/managed/local/ops/status` 报告 `databaseEngine: 'mysql'` 且
     `databaseBytes: null`，以及验证同一数据目录切换回 H2 时被 fail-closed 拒绝。
