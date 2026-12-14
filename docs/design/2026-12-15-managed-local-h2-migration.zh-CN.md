# Managed 本地 H2 数据库 Schema 升级策略、升级前自动备份与受控恢复

[English](2026-12-15-managed-local-h2-migration.md) | [简体中文](2026-12-15-managed-local-h2-migration.zh-CN.md)

状态：本切片（`P2-2`）设计与实现中；发布验收仍需完整 CI 门禁通过。日期：2026-12-15。

## 问题与现状

本地 Managed Agent Dogfooding（`qwen serve --managed`）将所有持久状态保存在嵌入式 H2 文件数据库（`<dataDir>/database/managed.mv.db`，MySQL 模式，启用 `DATABASE_TO_LOWER=TRUE;DB_CLOSE_ON_EXIT=FALSE;WRITE_DELAY=0`）中。当前存在三处长期隐患，容易导致开发者拉取新代码升级时“炸库”：

1. **原地修改 V1 基线会直接击穿既有本地 H2 库。** `packages/managed-agent-server/persistence/src/main/resources/db/managed-schema/V1__managed_schema.sql` 目前是唯一迁移文件且在正式发布前被原地修改。开发者升级代码后，旧本地 `managed.mv.db` 会因 Flyway checksum 失配或结构校验失败直接拒启。
2. **Java 侧启动校验顺序与 DDL 解析阻断了 `V2+` 增量 Flyway 迁移。**
   - `ManagedSchemaConfiguration.freshManagedSchema` 在检测到已有业务表（`populated == true`）时，即便库中存在合法的 `flyway_schema_history` 且有待执行的 `V2+` 增量迁移，也会在调用 `flyway.migrate()` **之前**无条件调用 `ManagedSchema.validate(source)`。由于 `validate` 按最终目标结构校验，合法的 `V1` 旧库在 Flyway 执行 `V2` 前就会失败退出。
   - `ManagedSchema` 仅读取单个 `V1__managed_schema.sql` 文件，将 `schemaVersion(...)` 硬编码为 `1`；`ManagedSchemaDdlParser` 仅支持 `CREATE TABLE` 和 `CREATE INDEX`，无法把增量迁移中的 `ALTER TABLE` / `DROP INDEX` / 新增表折叠到规范目标结构模型中。
3. **CLI 启动器缺少升级前快照备份、结构化失配诊断与受控恢复出口。**
   - `openManagedLocalState` 获取排他锁并校验 `state.json` 后，`managed-local-serve.ts` 直接启动 Java，既未记录上次成功启动的 CLI 版本或运行时指纹，也未在版本升级运行迁移前自动备份 `database/` 和 `state.json`。
   - Java 因 Flyway checksum 或 schema 校验失败退出时，启动器仅报错 `Java control plane exited (1). See <logPath>`，既不说明失配原因与备份路径，也缺乏显式、非破坏性的回滚或归档重建路径。

## 目标与范围

### 纳入范围

1. **Java 侧增量 Flyway 迁移链与 V1 基线冻结守卫**：
   - 保持 `V1__managed_schema.sql` 字节内容完全不变（确保已有本地 H2 数据库 Flyway checksum 零变化），并通过确定性 SHA-256 基线冻结守卫测试锁定它，防止无意原地修改 V1，并在失败提示中明确指引新增 `V2__*.sql`。
   - 扩展 `ManagedSchema`、`ManagedSchemaDdlParser`、`ManagedSchemaCatalog` 与 `ManagedSchemaConfiguration`，使 Flyway 能在已有 `V1` 的 H2（及 MySQL）目录上平滑应用 `V2+` 增量 SQL 迁移，同时严格保持所有 fail-closed 拒绝语义。
   - 通过真实磁盘 H2 文件库升级测试验证全链路（磁盘 `V1` 快照 → `V1 + V2` 升级 → 历史会话与数据完整保留、结构校验通过、重启幂等；原地篡改 `V1` 在写入前即被拒；伪造 `flyway_schema_history` 的外来库在调用 Flyway 前即被拒）。
   - 同步更新 `packages/managed-agent-server/AGENTS.md` 中的 schema 策略说明，确立本地 Dogfooding 下的 V1 冻结与增量 `V2+` 迁移规范。
2. **CLI 侧升级前自动原子快照、失配诊断与受控恢复模块**：
   - 新增独立模块 `packages/cli/src/serve/managed-local-storage-doctor.ts`，并最小接线至 `managed-local-state.ts`（以及在 `managed-local-serve.ts` 中位于 `tenantId` 逻辑之前的极简启动诊断/就绪接线）。
   - 在独立的仅所有者可读元数据文件（`<dataDir>/storage-meta.json`，权限 `0600`）中记录上次成功启动的 CLI 版本和运行时指纹，保持 `state.json` 不可变与零触碰。
   - 当检测到 `database/` 已存在 H2 数据库且发生 CLI 版本变化、运行时指纹变化或首次纳管无元数据记录时，在启动 Java 之前自动创建有界保留的原子快照（`<dataDir>/backups/pre-upgrade-<timestamp>-<shortId>/`，目录 `0700`、文件 `0600`、含 SHA-256 manifest，默认保留最近 5 份 `pre-upgrade-*` 快照，绝不修改原数据）。
   - 仅解析本次 Java 启动新增的 `server.log` 增量片段（上限 64 KiB），识别 Flyway checksum 失配、迁移执行失败、`ManagedSchema` 结构校验失败、仅历史表目录、H2 文件锁冲突与 H2 格式不兼容等模式，输出包含具体备份路径与恢复指导的诊断信息。
   - 提供显式、非破坏性的恢复辅助函数（`listManagedLocalBackups`、`restoreManagedLocalBackup`、`archiveAndResetManagedLocalDatabase`），全程持 `.launcher.lock`、校验 SHA-256 manifest、变更前先归档现状，绝不静默删库。

### 明确边界（不纳入本切片）

- 不修改 `V1__managed_schema.sql` 任何字节（确保既有本地 H2 库零破坏）。
- 不在无实际业务 schema 需求的情况下向生产资源目录添加空/虚构的 `V2__*.sql`（当前生产 schema 版本仍为 `1`，`V2+` 迁移链机制由隔离的真实 H2 测试迁移目录验证）。
- 不引入 Flyway `repair`、`outOfOrder` 或手工改写历史表；继续严格拒绝 legacy、partial、foreign、history-only 及篡改 V1 的目录。
- 严格遵守并行切片边界：不碰 `managed-local-serve.ts` 的 `tenantId`（归 P1-1）、`commands/serve.ts` 的 `--managed` 开关（归 P1-2）、`managed-local-runtime.ts`（归 P1-3）、`managed-local-models.ts`（归 P2-1）及 `packages/web-shell/**`（归 P1-4 / P2-3）。

## 架构与核心决策

### 1. Java 侧多版本迁移链与规范目标结构推导

- **迁移链发现（`ManagedSchema`）**：
  - `ManagedSchema.migrations()` 通过 Spring `PathMatchingResourcePatternResolver` 扫描 `classpath*:db/managed-schema/V*__*.sql`，按 Flyway 数值分段版本号（如 `1`、`2`、`2.1`）排序（确保 `V2` 排在 `V10` 前），并拒绝重复版本号。
  - `ManagedSchema.latestVersion()` 返回最高迁移版本号（当前为 `"1"`）；`ManagedSchema.schemaFingerprint()` 对有序迁移序列 `(version, fileName, content)` 计算确定性 SHA-256 指纹。
  - `ManagedSchema.schemaVersion(DataSource)` 在结构校验通过后，优先从 `flyway_schema_history` 读取最高已应用主版本号（若为无 Flyway 直接初始化路径则回退为迁移链最高主版本号）。当前单基线 V1 下仍返回 `1`。
  - 提供接受自定义 `List<MigrationScript>` 的重载方法，使验证套件能够直接驱动生产级 `ManagedSchemaConfiguration` 与 `ManagedSchemaCatalog` 校验真实的 `V1 → V2` 磁盘 H2 迁移，而无需污染生产资源目录。
- **增量 DDL 折叠解析（`ManagedSchemaDdlParser`）**：
  - `ManagedSchemaDdlParser.parse(List<String> migrationDdls)` 按迁移顺序折叠 DDL 得出唯一权威的目标 `ParsedDdl`：
    - `CREATE TABLE` 注册新表定义；
    - `CREATE [UNIQUE] INDEX` 向目标表追加索引；
    - `DROP INDEX` 从目标表移除索引；
    - `ALTER TABLE <name> <action> [, <action> ...]` 支持 `ADD [COLUMN]`、`DROP [COLUMN]`、`MODIFY [COLUMN]`、`CHANGE [COLUMN]`、`ADD CONSTRAINT ... CHECK (...)`、`ADD PRIMARY KEY`、`ADD [UNIQUE] [INDEX|KEY]`（其中唯一形式按列集合折叠进 `uniqueKeys`，因为 H2 会为约束自动生成索引名）、`DROP CONSTRAINT`（支持具名 `CHECK` 约束；删除具名 `UNIQUE`/`PRIMARY` 约束按 fail-closed 拒绝）、`DROP [INDEX|KEY]`。
  - Flyway 与 `ManagedSchemaCatalog` 继续共享同一份 SQL 单一事实来源，无需维护重复结构定义。
- **Fail-Closed 增量升级策略（`ManagedSchemaConfiguration`）**：
  - `!populated && history`：直接拒绝（`A history-only catalog is not a fresh Managed database`），不调用 Flyway。
  - `!populated && !history`：执行 `flyway.migrate()`，随后执行 `ManagedSchema.validate(source)`。
  - `populated && !history`（如 Broker 先初始化的库，或外来/残缺库）：在接触 Flyway **之前**先执行全量 `ManagedSchema.validate(source)`（保持对 foreign/partial 库零 Flyway 交互的拒绝语义），通过后再按 `latestVersion` 执行 `baseline`，接着 `flyway.migrate()` 与最终 `ManagedSchema.validate(source)`。
  - `populated && history`（已有 Flyway 托管库）：
    1. 迁移前目录门禁：在调用 Flyway 之前检查已有表和视图。若存在任何 `VIEW` 或任何不在目标表集合内的外来表，立即 fail-closed 拒绝（彻底阻断伪造 `flyway_schema_history` 的外来库）。
    2. 使用 `ignoreMigrationPatterns("*:pending")` 执行 Flyway 已应用迁移校验，第一时间捕获对已应用脚本的原地篡改（如 V1 checksum 失配）并在执行任何 `V2+` DDL 前失败退出。
    3. 当存在待执行的 pending 迁移时，先按**已应用迁移前缀**（`V1..V_applied`）推导出的规范结构校验当前数据库，防止被人工 `DROP TABLE`/`DROP COLUMN` 破坏的旧库继续执行 `V2` DDL。
    4. 执行 `flyway.migrate()` 应用增量迁移，最后对完整目标迁移链（`V1..V_latest`）执行终态 `ManagedSchema.validate(source)`。

### 2. CLI 侧升级前自动备份、失配诊断与受控恢复

- **元数据隔离（`<dataDir>/storage-meta.json`，权限 `0600`）**：
  - 将启动版本/指纹记录在独立的 `storage-meta.json`，避免改写存放私密凭据的 `state.json`，完整保留 `state.json` 既有不可变契约。
  - 字段结构：
    ```json
    {
      "schemaVersion": 1,
      "lastSuccessfulCliVersion": "0.30.0",
      "lastSuccessfulRuntimeFingerprint": "sha256:...",
      "lastSuccessfulStartupAt": "2026-12-15T00:00:00.000Z",
      "lastBackupPath": ".../backups/pre-upgrade-...",
      "lastBackupAt": "2026-12-15T00:00:00.000Z",
      "lastBackupReason": "version-upgrade"
    }
    ```
- **升级前原子快照（`prepareManagedLocalStorageForStartup`）**：
  - 在 `openManagedLocalState` 取得 `.launcher.lock` 之后、Java 启动之前执行（此时 H2 文件完全静默，无活跃文件锁与在途写入）。
  - 仅当 `database/` 中已存在数据库文件，且满足以下任一条件时触发：
    - `storage-meta.json` 缺失（`untracked-existing-database`，确保从 P2-2 之前版本升级的首次启动立即获得保护）；
    - `lastSuccessfulCliVersion !== currentCliVersion`（`version-upgrade`）；
    - 提供了运行时指纹（如 `server.jar` SHA-256）且与 `lastSuccessfulRuntimeFingerprint` 不一致（`runtime-change`，覆盖本地同版本号重编 JAR 的 dogfooding 升级场景）。
  - 先写入 `<dataDir>/backups/.tmp-pre-upgrade-<uuid>/`（`0700`），通过 `lstat` 逐项拒绝符号链接与非法子目录，将 `database/` 常规文件、`state.json` 及已有 `storage-meta.json` 以 `0600` 权限拷入，写入含逐文件字节数与 SHA-256 的 `backup-manifest.json`（`0600`），最后原子 `rename` 为 `<dataDir>/backups/pre-upgrade-<timestamp>-<shortId>`。
  - 有界保留策略默认保留最新 `maxBackups`（默认 `5`）份经 manifest 校验的 `pre-upgrade-*` 快照，仅淘汰更早的 `pre-upgrade-*` 快照（绝不删除刚创建的快照、用户手工目录、`pre-restore-*` 或 `archived-reset-*` 归档），并清理残留的 `.tmp-pre-upgrade-*` 临时目录。
  - 重试幂等保护：若升级失败后原库与 `state.json` 未发生变化并重复尝试启动，启动器会校验同一目标 CLI 版本与运行时指纹对应的最新 `pre-upgrade-*` 快照是否与当前磁盘文件逐字节一致（SHA-256），一致时直接复用该快照，避免反复失败重试挤掉更早的历史版本快照。
- **就绪成功落盘（`recordManagedLocalStorageReady`）**：
  - 仅在 Java `/readyz` 就绪探针通过（证明 Flyway 迁移与 `ManagedSchema.validate` 均已成功）后才原子写入 `storage-meta.json`。启动失败不会覆盖上次成功记录。
- **可操作的失配诊断（`diagnoseManagedLocalStartupFailure`）**：
  - `managed-local-serve.ts` 在拉起 Java 进程前记录 `logs/server.log` 的字节偏移量；当 Java 异常退出或就绪失败时，仅读取本次启动新增的日志尾部（上限 64 KiB），识别以下失配类型：
    - `flyway-checksum-mismatch`
    - `schema-version-newer`
    - `history-only-catalog`
    - `schema-validation-failed`
    - `flyway-migration-failed`
    - `database-locked`
    - `h2-file-incompatible`
  - 格式化清晰可读的诊断消息，明确给出故障类别、日志关键摘录、本次或最近可用备份路径，以及当前即可手动执行的受控回滚或归档重建步骤（基于快照目录替换 `database/`，或将 `database/` 移入 `backups/` 后重起，并保留 `state.json` 中的安装身份与端口），同时明确提示原始数据未被删除。
- **显式、非破坏性恢复辅助函数**：
  - 下方恢复辅助函数的 CLI 命令/子命令接线属于后续切片；本 P2-2 切片先将其导出为 TypeScript 函数，并让启动失配诊断输出当前可达的手动操作步骤，而不提示终端用户无法直接调用的函数名。
  - `listManagedLocalBackups(dataDirectory)`：按时间倒序列出经校验的备份快照与 manifest 摘要，拒绝符号链接。
  - `restoreManagedLocalBackup(dataDirectory, backupNameOrPath)`：独占获取 `.launcher.lock`，校验目标备份路径严格位于 `<dataDir>/backups` 内且每个文件 SHA-256 与 manifest 一致；先把当前 `database/` 和 `state.json` 归档至 `backups/pre-restore-<ts>-<id>/`，再将目标备份内容经临时目录原子替换回 `database/`、`state.json` 与 `storage-meta.json`（权限 `0700`/`0600`）。
  - `archiveAndResetManagedLocalDatabase(dataDirectory, reason?)`：独占获取 `.launcher.lock`，将当前 `database/`（及 `state.json`/`storage-meta.json` 参考副本）完整归档至 `backups/archived-reset-<ts>-<id>/` 并写入 SHA-256 manifest；确认归档完整后再以空 `0700` 目录重建 `database/`，保留原 `state.json` 中的安装身份与端口，全程绝不静默删库。

## 约束与安全不变量

- `<dataDir>` 与 `<dataDir>/backups` 内所有路径操作均拒绝符号链接与目录穿越。
- 目录权限保持 `0700`、文件权限保持 `0600`；`state.json` 中的敏感凭据绝不输出到诊断日志或 manifest（manifest 仅记录相对路径、字节数与 SHA-256）。
- `managed-local-storage-doctor.ts` 不直接访问 `process.env`，遵守 CLI `process-env-guard` 约束。
- 启动与恢复路径绝不自动静默删库，也不调用 Flyway `repair` 或篡改历史表。
- 冻结的 `V1__managed_schema.sql` 保留其历史预发布阶段头部注释（Flyway checksum 覆盖包含注释在内的完整文件，不可为改注释而改动基线）；当前策略以 `README.md` 与 `AGENTS.md` 为准。

## 验证与验收标准

1. **Java 侧验证**（使用 JDK 21，且将本工作树 `packages/sdk-java/qwencode` 安装到隔离 Maven 仓库）：
   - `ManagedSchemaTest`、`ManagedSchemaCatalogTest`、`ManagedSchemaConfigurationTest`、`ManagedLocalConfigurationTest`、`RuntimeBrokerFlywaySchemaTest`、`ManagedOperationSchemaUpgradeTest` 及新增 `ManagedLocalH2MigrationTest` 全部通过。
   - `persistence`、`server`、`verification` 的 Checkstyle 与 SpotBugs 全部通过。
   - `ManagedLocalH2MigrationTest` 覆盖并见证：
     - 冻结基线 `V1__managed_schema.sql` SHA-256 守卫；
     - 真实磁盘 H2 `V1` → `V1 + V2` 增量迁移，完整保留 `ma_workspace`、`ma_session`、`ma_turn`、`ma_message`、`ma_request_receipt` 行数据，通过 `ManagedSchema.validate` 且重启幂等；
     - 真实磁盘 H2 原地篡改 `V1` 触发 Flyway checksum 失配拒启且不污染原数据；
     - 残缺 `V1` 库（缺列）在执行 `V2` DDL 前即被拒启；
     - 伪造 `flyway_schema_history` 的外来库在调用 Flyway 前即被拒启。
2. **TypeScript 与 CLI 侧验证**：
   - 工作树根目录执行 `npm run build && npm run typecheck` 全部通过。
   - `managed-local-storage-doctor.test.ts`、`managed-local-state.test.ts`、`managed-local-serve.test.ts`、`process-env-guard.test.ts` 与 `scripts/tests/check-flyway-migrations.test.js` 全部通过。
   - 真实 H2 文件库 + CLI storage doctor 联调见证：`V1` H2 落盘 → 版本/指纹变更触发 `pre-upgrade-*` 自动快照与 SHA-256 manifest 校验及有界保留淘汰 → `V1 + V2` 平滑迁移保数据 → 模拟 checksum 失配精准诊断并指向备份目录 → 非破坏性 `restoreManagedLocalBackup` 与 `archiveAndResetManagedLocalDatabase` 完整闭环。
