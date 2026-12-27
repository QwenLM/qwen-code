# Managed Runtime 分发解耦与本地升级体验改造（P2）

[English](2026-12-21-managed-runtime-distribution-decoupling.md) | [简体中文](2026-12-21-managed-runtime-distribution-decoupling.zh-CN.md)

状态：已实现，2026-12-21。

## 问题背景

此前 `qwen serve --managed` 将 Java Managed Agent Server 运行时制品与 CLI 发版版本号 1:1 硬绑定（`v${cliVersion}/qwen-managed-agent-server-${cliVersion}.jar`），并在每次启动时强校验 `manifest.cliVersion === cliVersion`。这种强耦合带来了四类高频痛点：

1. **纯 TS/CLI 发版被迫重下 53 MB JAR 并失效本机缓存**：即便一次 CLI 发布未修改任何 Java 代码，用户升级后 `~/.qwen/managed-runtime/<cliVersion>/<target>` 目录键立即变化，被迫重新下载完整 JAR 并重跑解压与 AppCDS 训练。
2. **运行时出包滞后或断网即直接不可用**：只要新版本 JAR 尚未同步到镜像（或发布流水线偶发失败、用户处于离线状态），即便本机已有完整且协议兼容的缓存 runtime，启动仍会直接报错退出。
3. **面向普通用户输出源码仓开发提示**：镜像下载失败或运行时缺失时的默认报错文案，会向普通 npm / 独立安装包用户推销需要源码检出的 `QWEN_MANAGED_LOCAL_RUNTIME_DIR` 与 `npm run dev:managed-local`。
4. **本地 H2 故障手工复位繁琐且易踩坑**：当本地 H2 库遇到 Flyway 校验和冲突（`flyway-checksum-mismatch`）或文件不兼容时，用户必须手动停服务并把 `database` 与 `workspaces` 一并移入 `<dataDir>/backups/archived-reset-<timestamp>/`（若只移 `database`，残留的 `workspaces/**/.qwen-managed-storage.json` 物理标记会让下次启动稳定报 `409 workspace_unavailable`）。

## 目标与非目标

### 目标

1. **CLI 内嵌 Runtime 版本清单与版本解耦**：在 CLI 构建产物中内嵌极简清单（`packages/cli/src/serve/managed-runtime-manifest.json`），声明 `runtimeVersion`、`protocolVersion` 与可选固化的 `serverSha256`；安装缓存目录与下载 URL 改为以 `runtimeVersion` 为键，未固化时保持向后兼容沿用 `cliVersion` + 远端 `.sha256`。
2. **以清单 SHA-256 为信任根**：当清单固化了 `serverSha256` 时，下载校验与已安装缓存 JAR 校验均直接以该固化哈希为唯一信任根，不再信任远端 `.sha256` 文件。
3. **显式、fail-closed 的兼容缓存回退**：当首选 `runtimeVersion` 未安装且远端镜像不可达或尚未发布新制品时，允许显式回退到本机同 `protocolVersion` 且完整性校验通过的最新缓存；对完整性校验失败、协议不兼容、本地文件系统错误、首选缓存已损坏、explicit/colocated 覆盖目录异常及严格模式继续 fail-closed。
4. **面向普通用户的诊断文案优化**：默认下载失败与缺包报错不再推销 `QWEN_MANAGED_LOCAL_RUNTIME_DIR` / `npm run dev:managed-local`，改为清晰的镜像状态、重试、升级/回退版本与兼容缓存指引；保留环境变量覆盖能力，仅在开发模式展示源码仓指引。
5. **一键安全归档复位能力（`--reset-local-storage`）**：在 `qwen serve --managed` 提供 `--reset-local-storage`，在确认无运行中进程/锁/端口冲突后，原子将 `database` 与 `workspaces` 移入 `<dataDir>/backups/archived-reset-<timestamp>-<shortId>/`，保留 `state.json` 并干净初始化重启。
6. **跨版本 H2 升级烟测**：在 Java `verification` 模块补充独立烟测，基于真实生产迁移链（`V1..VN`）覆盖从每一个历史版本升级至最新版、重启幂等与降级拒绝。

### 非目标

- 不修改由 P0/P1 负责的发布与 CI workflow（`.github/workflows/release*.yml`、`.github/workflows/ci.yml`）或不可变 Schema 守卫脚本。
- 不改变远端运行时资产命名约定（`qwen-managed-agent-server-<runtimeVersion>.jar`）与镜像地址。
- 不对外部 MySQL 数据库执行自动复位，绝不静默删除任何本地用户数据。
- 不调整云端可执行 JAR 或多节点协议语义。

## 架构与详细设计

### 1. CLI 内嵌 Runtime 版本清单格式

文件路径：`packages/cli/src/serve/managed-runtime-manifest.json`（通过静态 `with { type: 'json' }` 导入，`scripts/copy_files.js` 自动拷贝至 `packages/cli/dist/src/serve/`，`esbuild.config.js` 自动内联至 CLI bundle）。

```json
{
  "schemaVersion": 1,
  "protocolVersion": 1,
  "runtimeVersion": null,
  "serverSha256": null
}
```

| 字段              | 类型             | 契约说明                                                                                                                                                                                      |
| ----------------- | ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `schemaVersion`   | `1`              | 内嵌清单自身格式版本号。                                                                                                                                                                      |
| `protocolVersion` | 正整数           | CLI 与 Managed Agent Server 之间的协议兼容版本号（覆盖签名头、WebShell BFF、Hosted Harness 长轮询、Broker API 及本地存储布局）。仅在发生破坏性协议变更时递增；当前基线为 `1`。                |
| `runtimeVersion`  | `string \| null` | 精确语义版本号（`^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$`）或 `null`。为 `null` 时沿用当前 `cliVersion`（完全向后兼容）；固化后（如 `"0.30.9"`），纯 TS/CLI 发版直接复用该键。 |
| `serverSha256`    | `string \| null` | 64 位小写十六进制 SHA-256 或 `null`。**安全不变量**：仅当 `runtimeVersion` 同时非空时允许固化；只设 `serverSha256` 而未设 `runtimeVersion` 的清单将直接 fail-closed 拒绝。                    |

### 2. 本地已安装 `manifest.json` 与缓存复用

本机托管运行时缓存目录继续采用 `~/.qwen/managed-runtime/<runtimeVersion>/<platform>-<arch>/`。

新下载或本地打包写入的 `manifest.json` 保持 `schemaVersion: 1` 与 `cliVersion` 字段以向后兼容，并新增 `runtimeVersion` 与 `protocolVersion`：

```json
{
  "schemaVersion": 1,
  "cliVersion": "0.30.9",
  "runtimeVersion": "0.30.9",
  "protocolVersion": 1,
  "target": "darwin-arm64",
  "javaMajor": 21,
  "javaSource": "system",
  "serverSha256": "<64-hex>"
}
```

向后兼容读取规则：

- `effectiveRuntimeVersion = manifest.runtimeVersion ?? manifest.cliVersion`。
- 若 `manifest.protocolVersion` 字段存在，必须为正整数（否则 fail-closed 拒绝）。
- 若历史 `schemaVersion: 1` 的 `manifest.json` 缺失 `protocolVersion` 字段（P2 之前写入），按初始协议版本 `1` 解释：在 CLI 仍为 `protocolVersion: 1` 时可平滑复用旧缓存；未来一旦 CLI 升至 `protocolVersion >= 2`，旧缓存将自动因协议不匹配被拒绝。
- 由于 `managed-local-runtime-cache.ts` 已按 `serverSha256` + Java 身份索引解压层与 AppCDS 缓存，两个 CLI 版本指向同一个 `runtimeVersion` 时，天然零重下、零重复解压地复用 `~/.qwen/managed-runtime/<runtimeVersion>/<target>/server.jar` 及 `<dataDir>/runtime-cache/`。

### 3. SHA-256 信任根与解析优先级

运行时解析顺序严格保持不变：

1. **显式覆盖目录（`overrideDirectory` 或 `QWEN_MANAGED_LOCAL_RUNTIME_DIR`）**：最高权威。必须通过 `manifest.json`、`target`、`javaMajor === 21`、`protocolVersion`、版本匹配（`effectiveRuntimeVersion === target.runtimeVersion` 或 `cliVersion`）、`server.jar` 对 `manifest.serverSha256` 的校验以及 Java 21 校验。绝不触发下载或回退，也不强绑内嵌 `pinnedServerSha256`，保证本地构建覆盖正常工作。
2. **随包同置目录（`<cliEntryDir>/managed-runtime`）**：只要目录存在即具备权威性。执行相同的 manifest、协议、版本、`manifest.serverSha256` 与 Java 21 校验；若损坏或缺失 `manifest.json`，直接 fail-closed，绝不静默下载或回退。
3. **本机托管缓存主目标（`~/.qwen/managed-runtime/<runtimeVersion>/<target>`）**：
   - **符号链接守卫**：在加载或下载前逐级拒绝 `~/.qwen/managed-runtime`、`~/.qwen/managed-runtime/<runtimeVersion>`、`<target>`、`manifest.json` 与 `server.jar` 上的符号链接。
   - **已存在时**：严格校验 `manifest.json`、`target`、`javaMajor === 21`、`runtimeVersion`、`protocolVersion` 与 `server.jar` 实际 SHA-256。**当内嵌清单固化了 `pinnedServerSha256` 时**，同时要求 `manifest.serverSha256` 与 `server.jar` 实际摘要都严格等于 `pinnedServerSha256`，彻底阻断磁盘上同时篡改 `manifest.json` 与 `server.jar` 的攻击路径。主目标若损坏或校验不通过，直接 fail-closed，绝不覆盖重下或回退旧版。
   - **不存在（`ENOENT`）时**：
     - 发起任何网络请求前先完成本地 Java 21 校验。
     - 依次从阿里云 OSS 镜像与 GitHub Releases 下载 `v${runtimeVersion}/qwen-managed-agent-server-${runtimeVersion}.jar`。
     - **信任根**：若配置了 `pinnedServerSha256`，下载流直接对照 `pinnedServerSha256` 校验（不依赖远端 `.sha256` 文件，消除镜像同步篡改 `.jar` + `.sha256` 风险）；未固化（`serverSha256: null`）时沿用现有远端 `.sha256` + ZIP 魔数 + 体积上限校验。

### 4. 兼容缓存回退安全边界

仅当以下条件**全部成立**时才允许尝试兼容缓存回退：

- 解析路径为默认托管缓存路径（非显式覆盖、非 colocated 目录）。
- 首选目标目录 `~/.qwen/managed-runtime/<runtimeVersion>/<target>` 尚不存在（`ENOENT`）。
- 未开启严格模式（`QWEN_MANAGED_LOCAL_STRICT_RUNTIME` 未设为 `1`/`true`）。
- 远程下载失败类别属于可用性故障：
  - `'unpublished'`（如 OSS 403/404 + GitHub 404，制品未发布），
  - `'network'`（断网、DNS、超时、5xx、全镜像代理 403，或收到 HTTP 200 响应头后的响应体中途断流），或
  - `'mixed-not-found-network'`（单镜像 404 + 另一镜像网络失败）。

以下场景**严格禁止回退（必须 fail-closed）**：

- 内嵌清单固化了 `serverSha256`（回退至其他未固化缓存会绕过 SHA-256 信任根）。
- 下载失败类别为 `'verification'`（远端制品校验失败或固化 SHA-256 不匹配）或 `'filesystem'`（本地磁盘/权限错误）。
- 首选目标缓存目录已存在于磁盘，但完整性或协议校验失败。
- 设置了 `QWEN_MANAGED_LOCAL_STRICT_RUNTIME=1`（或 `true`）。

扫描 `~/.qwen/managed-runtime/` 的候选筛选规则：

- 忽略隐藏目录、非精确语义版本目录名及任何符号链接（对版本目录、`<target>` 目录、`manifest.json`、`server.jar` 逐级 `lstat` 校验）。
- 排除高于目标 `runtimeVersion` 的候选（`semver.gt(candidate, target)`）：共享缓存可能包含其他目录留下的更高版本预发布/正式版，自动选用可能带有目标版本尚未包含的 Flyway 迁移，导致离线把库前向升级后在镜像恢复切回目标版本时被降级保护挡住。
- 要求 `schemaVersion === 1`、`<target>` 匹配、`javaMajor === 21`、`effectiveRuntimeVersion === <目录名>`、**`effectiveProtocolVersion === target.protocolVersion`**、`actualSha256 === manifest.serverSha256` 且 Java 21 校验通过。
- 在所有通过校验且 `<= runtimeVersion` 的同协议候选中：当目标为稳定版时，稳定版候选整体优先于预发布版候选，组内按语义版本降序（`semver.rcompare`）选取最新可用版本。
- **显式可见性**：
  - 在 `stderr` 输出清晰醒目的告警，说明首选 runtime 版本不可下载的原因、回退采用的本机缓存版本及 `protocolVersion`。
  - 在 `ManagedLocalRuntime.fallbackFrom` 记录回退来源，并通过 `readManagedLocalRuntimeMetadata` 透出实际 `runtimeVersion` 与 `protocolVersion`。
- 若本机存在 `<target>` 缓存目录但全部校验失败（如协议版本不匹配或文件损坏），fail-closed 报错并在错误信息中附上被拒绝的本地候选原因摘要。

### 5. 面向普通用户的错误提示规范

- **默认态（普通安装用户）**：绝不推销 `QWEN_MANAGED_LOCAL_RUNTIME_DIR` 或 `npm run dev:managed-local`。输出包含：
  1. 目标 `runtimeVersion`（解耦时同时说明所属 `cliVersion`）、目标平台以及各镜像具体状态（Aliyun OSS / GitHub Releases）。
  2. 按失败类别区分的可执行指引：稍后重试、检查网络/代理、升级或回退 CLI 版本、或在严格模式下关闭严格开关以复用已验证的兼容缓存。
  3. 若存在被拒绝的本机候选缓存，附带简洁拒绝原因。
- **开发模式**（`DEV=true` 或源码检出 CLI 入口）：保留并追加源码仓开发提示（`npm run dev:managed-local` / `QWEN_MANAGED_LOCAL_RUNTIME_DIR`）。
- **显式 `QWEN_MANAGED_LOCAL_RUNTIME_DIR` 无效**：因用户已主动配置该变量，明确提示修正或取消该环境变量。

### 6. 一键安全归档复位命令契约（`--reset-local-storage`）

命令：`qwen serve --managed --reset-local-storage`（可与 `--managed-only`、`--managed-data-dir` 组合使用）。

#### 安全守卫（全部 fail-closed，零静默删除）

1. 必须配合 `--managed`；单独传入 `--reset-local-storage` 在分发前直接拒绝（`qwen serve: --reset-local-storage requires --managed.`）。
2. 拒绝外部 MySQL 模式（无论来自 `--managed-db-*`、`QWEN_MANAGED_LOCAL_DB_*` 还是 `storage-meta.json` 已绑定的 `databaseEngine: "mysql"`）。
3. 执行时机位于参数校验、数据库配置解析、runtime 解析与 WebShell 资产检查**之后**、`openManagedLocalState` **之前**，避免启动前提未满足时提前改动数据目录。
4. 执行完整的数据目录安全校验（路径规范化、拒绝 symlink 根目录、拒绝位于 Git worktree 内、拒绝缺少 `state.json` 的非空目录）。
5. 独占获取 `.launcher.lock`（`retries: 0`）；在持有锁内复用与正常启动完全一致的文件类型、`0600` 权限、16 KiB 大小上限与 `validateManagedLocalState` 校验现有 `state.json`（损坏或不完整在移动任何数据前直接拒绝），基于校验后的 `javaPort` 与 `harnessPort` 探测 `127.0.0.1` 活跃监听，检查 `database/*.lock.db`，拒绝 `database` / `workspaces` 符号链接，并在 `storage-meta.json` 损坏且无 H2 文件但存在工作区内容时拒绝复位（无法确认工作区归属于 H2 而非外部 MySQL）。

#### 原子归档、崩溃中断标记与失败回滚协议

1. 若上一次复位中途崩溃并遗留 `.reset-in-progress.json`：
   - 正常启动（`prepareManagedLocalStorageForStartup`）与备份恢复在触碰数据库/工作区前优先检查 `.reset-in-progress.json`。若两个目录与 `storage-meta.json`（`lastArchiveResetPath`）均已提交且仅在清除标记前中断，则自动清理陈旧标记；否则一律 fail-closed 拒绝启动并指出归档路径，彻底阻止旧数据库配上空工作区启动。
   - 重新运行 `qwen serve --managed --reset-local-storage` 会校验 `.reset-in-progress.json` 指向的既有 `archived-reset` 归档，对任何残留非空活动 `database/` 以及提交前或非本次的 `.tmp-displaced-db-*` 目录继续强制要求文件集合、大小与 SHA-256 与归档 `database/*` 完整 1:1 匹配（发现改写或未归档文件时 fail-closed 保留两侧数据）；仅当确认复位已提交（`storage-meta.json.lastArchiveResetPath === archivePath` 且活动 `database/`、`workspaces/` 均空）、归档完整性校验通过且目录名与 `.reset-in-progress.json` 记录的 `displacedDbName` 一致时，才允许递归删除中断后残留的文件集合为归档的子集（含空目录），并仍对每个剩余条目逐一核对非符号链接常规文件、文件名、大小与 SHA-256（继续拒绝新增或改写文件）。续作完成后仅清理经核对的移出目录并清除标记。
2. 否则（无复位标记）：若存在之前中断交换留下的任意 `.tmp-displaced-db-*` 目录，直接 fail-closed 拒绝复位（绝不按前缀删除未归档旧库）；若 `database/` 与 `workspaces/` 均无内容且 `storage-meta.json` 未损坏，不做多余空归档，输出提示后正常进入干净初始化。
3. 通过 `createAtomicSnapshot` 在 `<dataDir>/backups/archived-reset-<timestamp>-<shortId>/` 原子创建并通过完整性校验的归档快照（暂存于 `.tmp-archived-reset-<uuid>`，权限 `0o700`），包含经 SHA-256 校验的 `database/*`、`state.json`、`storage-meta.json` 副本及 `backup-manifest.json`（`kind: 'archived-reset'`，含 `archivedWorkspaces: true/false`）。活动 `<dataDir>/state.json` 全程原样保留，不改动安装身份 `installationId`、端口、签名密钥与访问 token。
4. 在移动 `workspaces/` 或 `database/` **之前**，原子写入 `<dataDir>/.reset-in-progress.json`（`writeJsonAtomically`）持久化记录已校验的 `archivePath`。
5. 若 `workspaces/` 非空，执行同文件系统 O(1) 原子 `rename`：`workspaces/` → `<archivePath>/workspaces`，并替换为全新空目录 `workspaces/`（`0o700`），无需复制大体积工作区，也不会被用户项目内部符号链接阻断。
6. 通过 `replaceDatabaseDirectoryWithRollback`（非空库时延迟清理移出目录）将 `database/` 原子替换为全新空目录（`0o700`），同步更新活动 `storage-meta.json`（清除旧的 `lastSuccessfulCliVersion` / `lastSuccessfulRuntimeFingerprint`，写入 `lastArchiveResetPath`、`lastBackupPath`、`lastBackupAt` 与 `lastBackupReason: 'manual-reset'`），并在提交前核实 `.launcher.lock` 未受损。目录交换与元数据提交一旦成功即标记不可逆 `committed = true`，随后先确认本次移出的旧库目录与已校验的移出目录全部删除成功，再移除 `.reset-in-progress.json`；此后任何清理失败（如删旧库或删标记抛 `EACCES`/`EIO`）均保留整份归档、已提交空目录与 `.reset-in-progress.json`，让下次复位或启动可安全完成收尾。
7. **提交前异常或锁受损时完整回滚**：仅当 `!committed` 时恢复原始 `database/` 与 `storage-meta.json`，将 `<archivePath>/workspaces` 原子移回原位，且仅当本次尝试新建了归档并安全恢复活动目录后才清理未提交的归档目录与 `.reset-in-progress.json`。

本地启动失败诊断文案（`managed-local-storage-doctor.ts`）同步优先推荐 `qwen serve --managed --reset-local-storage`（自定义数据目录时自动携带 `--managed-data-dir <dir>`），同时保留手动归档步骤说明。

### 7. 跨版本 H2 升级烟测方案

新增 `packages/managed-agent-server/verification/src/test/java/com/alibaba/qwen/code/managedagent/config/ManagedLocalH2CrossVersionUpgradeSmokeTest.java`（与 `ManagedAgentAcpIntegrationTest.java` 完全独立）：

- 动态读取 `ManagedSchema.migrations()` 全量生产迁移链（当前 `V1..V7`）。
- 针对每一个历史版本 `k ∈ [1, N-1]`：在独立文件型 H2 目录初始化 `V1..Vk` 并写入跨表历史数据（workspace、session、turn、message、receipt），经由 `ManagedSchemaConfiguration#freshManagedSchema` 升级至 `VN`，验证 `flyway_schema_history` 连续完整、`ManagedSchema.schemaVersion === N`、历史行全部完好、升级后重启幂等。
- 演练单文件库 `V1 → V2 → ... → VN` 逐版本连续步进升级，确保无版本漂移。
- 验证降级拒绝：当旧版迁移子链 `V1..Vk` 尝试打开已升级至 `VN` 的 H2 库时必须 fail-closed 拒绝。

## 约束与风险

- **复位冲突检查**：通过 `.launcher.lock`、`database/*.lock.db` 与持久化双端口（`javaPort`、`harnessPort`）探测最大程度阻断孤儿进程并发冲突，并保持跨平台可用。
- **仓库默认未固化态**：在 P0/P1 发布自动化接入前，`managed-runtime-manifest.json` 默认保持 `runtimeVersion: null, serverSha256: null`，维持完全向后兼容；后续纯 TS 发版可直接填入已发布版本号与 SHA-256 启用固化。
- **协议版本递增纪律**：兼容缓存回退以 `protocolVersion` 为安全边界，后续涉及 CLI/Server 破坏性协议调整时必须同步递增 `protocolVersion`。

## 验证计划与验收标准

1. **CLI 单元测试（`packages/cli/src/serve/managed-local-*.test.ts`、`packages/cli/src/commands/serve.test.ts`）**：
   - 内嵌清单解析（固化 `runtimeVersion`、固化 `serverSha256`、未固化回退 `cliVersion`、非法清单 fail-closed）。
   - 跨 CLI 版本按 `runtimeVersion` 复用本机缓存目录。
   - 固化 `serverSha256` 在下载与已安装缓存路径下的校验，以及同时篡改 `server.jar` 和本地 `manifest.json` 时的拒绝。
   - 同 `protocolVersion` 兼容缓存回退 vs 协议不兼容/缓存损坏/下载校验失败/显式覆盖异常/严格模式下的 fail-closed。
   - 默认下载错误与缺包提示不含 `QWEN_MANAGED_LOCAL_RUNTIME_DIR` 与 `npm run dev:managed-local`，开发模式保留开发提示。
   - `--reset-local-storage` 参数校验（强依赖 `--managed`、拒绝 MySQL）、运行中冲突守卫（锁/H2 锁文件/活跃端口/符号链接）、`database` 与 `workspaces` 一并原子归档且保留 `state.json`、异常回滚以及复位后干净重初始化。
2. **脚本单测（`scripts/tests/managed-local-*.test.js`、`scripts/tests/managed-runtime-package.test.js`）**：同步覆盖 `runtimeVersion` / `protocolVersion` 清单字段并通过。
3. **Java 跨版本 H2 升级烟测**：在 JDK 21 + Maven 3.9.11 下跑通 `ManagedLocalH2CrossVersionUpgradeSmokeTest`，并通过 Checkstyle（两个 execution）与 SpotBugs。
4. **仓库级门禁**：`npm run build`、`npm run typecheck`、`npm run check:serve-boundary` 及改动文件 `eslint`/`oxlint` 全部通过。
