# 使用 `qwen daemon` 接管本地 Managed Agent 生命周期（OPS-1）

[English](2026-12-18-managed-local-daemon-lifecycle.md) | [简体中文](2026-12-18-managed-local-daemon-lifecycle.zh-CN.md)

- **状态：** 已实现（与 [`--managed-only` 模式](2026-12-18-managed-local-managed-only.zh-CN.md)同批提交）
- **日期：** 2026-12-18
- **范围：** 本地 Managed Agent（`qwen serve --managed`）的 `qwen daemon start|status|logs|stop|restart` 后台生命周期管理与非敏感发现记录扩展
- **关联设计：** [本地 Managed Agent 统一发现与运维诊断](2026-12-15-managed-local-discovery-ops.zh-CN.md)、[本地 Managed Serve](2026-10-20-managed-local-serve.zh-CN.md)

## 1. 背景与问题

`qwen serve --managed` 会在单一受鉴权前门之后同时运行三个协作进程：

1. **前门 Daemon / WebShell**（带 `managedLocalWeb` 的 `runQwenServe`）
2. **Java Managed Agent 控制面服务**（嵌入式 H2 或配置的 MySQL 数据源，带 Actuator readiness）
3. **Hosted Harness**（`qwen serve --profile hosted-harness`）

尽管[切片 P3-1](2026-12-15-managed-local-discovery-ops.zh-CN.md) 已将 `managedLocal` 标记写入 `$QWEN_RUNTIME_DIR/daemon/daemon-<port>.json`，但 `qwen daemon` 仍无法接管本地 Managed 实例的完整后台生命周期：

- **缺少后台启动能力：** `qwen daemon start` 不支持 `--managed`，操作者只能保持前台终端开启或自行编写后台脚本。
- **无法托管重启：** `qwen daemon restart` 对 `managedLocal.enabled === true` 的记录无条件拒绝。
- **缺少可回放的模式元数据：** 发现记录只保留了 `dataDirectory`，缺少 `approvalMode`（也没有面向 OPS-2 的 `managedOnly` 标记），导致重启无法精确回放 `--managed-approval-mode` 或区分纯托管模式。
- **冷启动与优雅停机超时偏短：** Java + Flyway + Hosted Harness 冷启动耗时经常超过普通 daemon 的 30 秒发现/就绪窗口，前门 + Harness + Spring 协同优雅停机也可能超过普通 daemon 的 10 秒停机窗口。
- **loopback 无显式 token 时 `--wait` 假超时：** `qwen serve --managed` 始终开启 `requireAuth: true`，在 loopback 下默认使用 `state.json` 持久化的 `publicToken`。未提供显式 token 时探测 `/daemon/status` 会持续返回 HTTP `401`，导致 `waitForDaemonReady` 轮询直至超时。
- **单源日志查看受限：** `qwen daemon logs` 仅读取前门 `daemon.log`，无法安全查看 `<dataDirectory>/logs/server.log` 或 `<dataDirectory>/logs/harness.log`。

## 2. 目标与非目标

### 目标

1. **非敏感发现记录扩展：** 在 `DaemonDiscoveryManagedLocal` 中新增严格白名单校验的可选字段 `approvalMode?: 'default' | 'auto-edit'` 与 `managedOnly?: boolean`，并经 `managed-local-serve.ts` -> `managed-local-web.ts` -> `run-qwen-serve.ts` 透传发布。
2. **后台启动（`qwen daemon start --managed`）：** 支持 `--managed`、`--managed-data-dir`、`--managed-approval-mode` 与 `--managed-only`，提供前置参数与鉴权校验、规范化 `dataDirectory` 冲突检测、放宽的冷启动超时（120 秒）、子进程早退日志尾部诊断，以及 loopback 有/无显式 token 下的 `--wait` 正确收敛。
3. **托管重启（`qwen daemon restart`）：** 正式支持 `managedLocal` 记录重启，同时保持 HTTPS 拒绝、`hostedBy` 防自杀守卫、非 loopback 强鉴权、不兼容参数覆盖拦截、`dataDirectory`/`approvalMode`/`managedOnly`/`conversationsDir`/`scratchRoot`/`startupWorkspaces` 精确回放，以及 SQL writer 租约接管提示。
4. **优雅停机窗口（`qwen daemon stop`）：** 对 `managedLocal` 实例将 SIGTERM 优雅退出等待时间放宽至 75 秒（覆盖前门与顺序停机的两个子进程），避免过早触发 `--force` 强杀。
5. **多源安全日志查看（`qwen daemon logs --source`）：** 新增 `--source daemon|server|harness`（默认 `daemon`），对 `<dataDirectory>/logs/{server,harness}.log` 执行目录包含校验、防软链与常规文件校验，并同时支持 `--lines` 与 `--follow`。
6. **状态清晰标识（`qwen daemon status`）：** 双轨实例保持 `[managed-local]` 标记，`managedOnly === true` 时显示 `[managed-local:only]`，`--json` 输出完整非敏感 `managedLocal` 对象。

### 非目标（范围边界）

- **不重做前门：** 生命周期命令只编排既有前门，不改动其路由契约。`packages/serve/src/support/commands/serve.ts`、`packages/serve/src/managed-local-frontdoor-options.ts`、`packages/serve/src/managed-local-diagnostics.ts` 与 `packages/web-shell/**` 由同批提交的 [`--managed-only` 设计](2026-12-18-managed-local-managed-only.zh-CN.md)改动；`daemon start`/`restart`/`status` 中的 `--managed-only` 与其 `serve --managed --managed-only` 配对。
- **不做 HTTPS 自动重启：** 因发现记录故意不保存 TLS 证书/私钥路径，重启 `https:` 守护进程仍保持拒绝。
- **不在发现记录写入任何凭据：** token、signingKey、数据库密码或环境变量绝不落盘到 `daemon-<port>.json`。

## 3. 发现记录结构与透传链路

### 3.1 非敏感字段扩展（`packages/serve/src/daemon-discovery.ts`）

```ts
export type DaemonDiscoveryManagedLocalApprovalMode = 'default' | 'auto-edit';
export type DaemonDiscoveryManagedLocalDatabaseEngine = 'h2' | 'mysql';

export interface DaemonDiscoveryManagedLocal {
  enabled: true;
  dataDirectory?: string;
  approvalMode?: DaemonDiscoveryManagedLocalApprovalMode;
  managedOnly?: boolean;
  databaseEngine?: DaemonDiscoveryManagedLocalDatabaseEngine;
  databaseTarget?: string;
  databasePasswordProtected?: boolean;
}
```

`isValidManagedLocal` 采用严格键白名单（`enabled`、`dataDirectory`、`approvalMode`、`managedOnly`、`databaseEngine`、`databaseTarget`、`databasePasswordProtected`）：

- `enabled` 必须严格为 `true`。
- `dataDirectory` 如存在，必须是完全限定路径且不含 NUL 字节。
- `approvalMode` 如存在，只能是 `'default'` 或 `'auto-edit'`（拒绝 `'yolo'` 及其他任意字符串）。
- `managedOnly` 如存在，必须是 `boolean`。
- `databaseEngine` 如存在，只能是 `'h2'` 或 `'mysql'`。
- `databaseTarget` 在 `databaseEngine === 'mysql'` 时必填，其余情况禁止出现；必须是以 `mysql://` 或 `mysql+srv://` 开头的脱敏目标，不含空白/控制字符、不含 `@` 凭据、不含 `?` 查询串和 `#` 片段。
- `databasePasswordProtected` 如存在，必须是 boolean 且仅允许在 `databaseEngine === 'mysql'` 时出现；运行实例解析到非空密码时写 `true`，绝不存储密码本身。
- 任何额外未知键（包括 `token`、`publicToken`、`signingKey`、`dbPassword` 等）都会使该发现文件被判为无效。

仅含 `{ enabled: true }` 或 `{ enabled: true, dataDirectory }` 的既有 v1 记录继续完全兼容，无需迁移。

### 3.2 透传路径

- `ManagedLocalWebOptions`（`packages/serve/src/managed-local-web.ts`）承载 `approvalMode`、`dataDirectory`、`managedOnly` 与 `localOps.{databaseEngine, databaseTarget, databasePasswordProtected}`。
- `runManagedLocalServe`（`packages/serve/src/managed-local-serve.ts`）将已校验的 `approvalMode`、`databaseEngine`、脱敏 `databaseTarget` 与非敏感“是否设密码”标志透传进 `managedLocalWeb`。
- `runQwenServe`（`packages/serve/src/run-qwen-serve.ts`）与 `startManagedLocalGateway`（`packages/serve/src/managed-local-gateway.ts`）共用 `buildDaemonDiscoveryManagedLocal` 发布发现记录元数据。

## 4. CLI 选项与校验规则

### 4.1 `qwen daemon start`

| 选项                         | 类型    | 默认值  | 校验与语义                                                                                                                                   |
| ---------------------------- | ------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `--managed`                  | boolean | `false` | 后台分离启动 `qwen serve --managed`。与 `--no-web` 互斥。                                                                                    |
| `--managed-data-dir`         | string  | 未设置  | 仅限配合 `--managed`；仅允许传一次；去空白后非空；不含 NUL 与 `path.delimiter`；展开 `~/` 并解析为绝对路径。                                 |
| `--managed-approval-mode`    | string  | 未设置  | 仅限配合 `--managed`；仅允许传一次；spawn 前校验为 `'default'` 或 `'auto-edit'`（`'yolo'` 直接报错并给出指引）。                             |
| `--managed-only`             | boolean | `false` | 仅限配合 `--managed`；不能与 `--conversations-dir` 或 `--scratch-root` 同时使用；支持重复指定显式 `--workspace` 目录且不导入启动目录或历史。 |
| `--managed-db-url`           | string  | 未设置  | 仅限配合 `--managed`；仅允许传一次；spawn 前经 `validateAndFormatMySqlJdbcUrl` 做 fail-closed 校验。                                         |
| `--managed-db-username`      | string  | 未设置  | 仅限配合 `--managed`；仅允许传一次；去空白后非空；不含 NUL 字节。                                                                            |
| `--managed-db-password`      | string  | 未设置  | 仅限配合 `--managed`；仅允许传一次；与 `--managed-db-password-file` 互斥；输出 stderr 警告；仅通过环境变量而非子进程参数传递。               |
| `--managed-db-password-file` | string  | 未设置  | 仅限配合 `--managed`；仅允许传一次；去空白后非空；不含 NUL 字节；展开 `~/` 并按调用方 `cwd` 解析为绝对路径；spawn 前校验可读。               |

其他 spawn 前守卫：

- **spawn 前数据库配置预校验：** `--managed` 模式下，`handleStart` 在派生后台子进程前即解析有效数据库配置（`CLI > QWEN_MANAGED_LOCAL_DB_* > managed.database`），对缺 URL 的部分凭据、缺用户名、不可读/权限过宽的密码文件或未设置的 `passwordEnv` 立即快速失败，避免白白拉起后台进程。相对的 `managed.database.passwordFile` 路径在该预校验与重启守卫中均按后台实例的工作目录解析（双轨为主 `--workspace`，`--managed-only` 为调用目录），与子进程行为一致。
- **重复 `dataDirectory` 冲突检测：** `--managed` 模式下解析目标数据目录（显式 `--managed-data-dir` 或默认 `<Qwen home>/managed-local`），通过现有祖先前缀 `realpath` 规范化后，与全部存活的本机 `managedLocal` 记录比对。只要已有存活实例占用同一规范化数据目录，**无论是否传了 `--port`** 都立即拒绝并提示冲突端口，避免白白拉起子进程去撞 `.launcher.lock` / H2 独占锁。
- **重复主工作区检测：** 双轨 `--managed`（`!managedOnly`）在未传 `--port` 时保留常规主工作区冲突检查；`--managed-only` 单独校验显式 Managed 工作区，不存在旧主工作区。
- **子进程参数构造（`buildDaemonStartArgs`）：** `managed: true` 时生成 `serve --managed --port <port> --hostname <hostname> --no-token-qr`，按需附带 `--managed-data-dir`、`--managed-approval-mode`、`--managed-db-url`、`--managed-db-username`、`--managed-db-password-file`（绝不附带 `--managed-db-password`），以及 `--managed-only`（后接显式 `--workspace ...`）或 `--conversations-dir`、显式指定的 `--scratch-root` 和 `--workspace ...`。绝不附带 `--no-web` 或多余的 `--require-auth`。每个生成的双轨参数均与 `SUPPORTED_MANAGED_LOCAL_FLAGS` 对齐。对于 `-` 前缀值（如 `--managed-db-username=-ops`）以单个 `--flag=value` 参数输出，避免 yargs 回放时把值当成新参数。
- **子进程环境变量（`buildDaemonStartEnv` + `applyManagedDatabaseChildEnv`）：** 保留宿主 `QWEN_MANAGED_LOCAL_DB_*`（并将相对路径 `QWEN_MANAGED_LOCAL_DB_PASSWORD_FILE` 按调用方 `cwd` 规范化），通过 `QWEN_MANAGED_LOCAL_DB_PASSWORD` 透传 CLI `--managed-db-password` 同时清除被覆盖的环境变量密码源，并继续剥离父会话/worker 归属变量（`QWEN_CODE_MANAGED_RUNTIME`、`QWEN_CODE_AGENT_ID`、`QWEN_CODE_SESSION_ID` 等）及所有 `QWEN_CODE_PRIVATE_*` 私有标记。在 loopback 无显式 token 启动 `--managed` 时，会删除继承的空/全空白 `QWEN_SERVER_TOKEN`，确保 `serve --managed` 正常回退复用 `state.json`。
- **启动输出：** 人类可读摘要展示模式信息（`managed-local` 或 `managed-local (managed-only)`、`approval`、`db=h2|mysql(<target>)`、`data`）及 `qwen daemon logs --port <port> --source server|harness` 提示；`--json` 输出包含发现记录上的 `managedLocal`，并对纯 Managed 记录以 `managedOnlyWorkspaces` 作为 `workspaces`（旧记录回退 `workspaces`）。

### 4.2 `qwen daemon status`

- 表格后缀：`record.managedLocal?.managedOnly === true` 时显示 `[managed-local:only]`，`record.managedLocal?.enabled === true` 时显示 `[managed-local]`。纯 Managed 记录的 WORKSPACES 列与 JSON `workspaces` 字段优先显示 `managedOnlyWorkspaces`，旧记录回退 `record.workspaces`。
- `--detail` 摘要：存在时展示来自 `/managed/local/ops/status` 的 `db=mysql(<target>)` 或 `db=h2`。
- JSON 输出：存在时输出完整非敏感 `record.managedLocal` 对象，普通 daemon 省略该键。

### 4.3 `qwen daemon restart`

- **保留既有守卫：** 先拒绝 HTTPS；停机前执行 `hostedBy` 父链检查防止自杀重启；若提供了 token，停机前先经 `rejectsToken` 向运行中 daemon 验证。
- **托管模式覆盖拦截：** 对 `managedLocal` 记录拒绝 `--no-web` 与 `--no-require-auth`；`--managed-db-*` 仅允许用于 `managedLocal` 记录，普通 daemon 一律拒绝。
- **停机前数据库兼容性守卫（`validateManagedLocalRestartDatabase`）：** 在停止运行中 `managedLocal` 实例前，先通过共享的有界 no-follow 只读快照读取器（`inspectManagedLocalStorageState`）一次性检查并读取记录中的 `dataDirectory`（路径不存在视为缺失，软链接、非目录、软链接或非普通文件形态的 `storage-meta.json`、无法验证文件身份的元数据与检查错误直接拒绝，超大元数据视为损坏），再解析重启后生效的数据库配置（`--managed-db-* > QWEN_MANAGED_LOCAL_DB_* > managed.database`，共享 resolver 会在任何进程运行前拒绝最终密码中的 NUL 字节），并与发现记录及同一份磁盘快照中的绑定引擎/目标比对，最后将该快照同步传入 `checkManagedLocalMySqlRestartCompatibility`，确保整个守卫仅做一次规范化与一次元数据读取。若 MySQL 实例缺少配置、目标库不匹配、运行实例标记 `databasePasswordProtected` 但替换密码为空、仅从磁盘推断出 MySQL（升级前缺少数据库引擎元数据的发现记录）且替换密码为空又未显式配置任何密码来源（显式空密码仍允许，当前记录的无密码到无密码重启也仍允许）、发现记录与数据目录不一致、元数据损坏或缺少 `databaseTarget`、存在 H2 数据库文件或 H2 引擎元数据，或 H2 实例尝试切换进 MySQL，则在停机前直接拒绝，避免误杀健康实例。
- **回放计划（`startArgs`）：** 回放 `daemon start --managed --port <port> --hostname <hostname> --wait`，按记录附带 `--managed-data-dir`、`--managed-approval-mode`、显式传入的 `--managed-db-url`/`--managed-db-username`/`--managed-db-password-file`（`--managed-db-password` 仅走环境变量），以及 `--managed-only`（将记录的 `managedOnlyWorkspaces` 回放为重复 `--workspace`，绝不回退到内部 `startupWorkspaces`；缺少该字段的旧记录不回放并给出提示）或 `--conversations-dir`、记录中存在的 `--scratch-root` 和 `startupWorkspaces`。纯 Managed 回放路径会在异步 token/数据库探测之后、停服之前再次校验。
- **租约接管提示：** 停机前明确提示：重启后继续活跃的 Managed 会话可能需要等待原 SQL writer 租约到期（默认 60 秒）。
- **持久化 token 侧车安全：** 若旧 PID 存在 `--save-token` 侧车文件，而本次 loopback 重启未显式提供 token（新实例回退使用 `state.json` 的 `publicToken`），`runDaemonRestart` **不会**把旧侧车 token 错误复制到新 PID，而是打印明确警告。

### 4.4 `qwen daemon logs --source daemon|server|harness`

- `--source` 默认为 `daemon`，前门日志行为完全不变。
- `--source server` 解析到 `<dataDirectory>/logs/server.log`；`--source harness` 解析到 `<dataDirectory>/logs/harness.log`。
- 对非 `managedLocal` 实例或缺少 `managedLocal.dataDirectory` 的记录立即报错。
- 完整支持 `--lines` 与 `--follow`。

## 5. 认证与安全不变量

1. **发现记录零凭据：** `daemon-<port>.json` 绝不写入 `publicToken`、`signingKey`、`harnessToken`、`brokerToken`、`writerBindingKey`、`runtimeCredentialKey` 或 `QWEN_MANAGED_LOCAL_DB_*` 凭据。
2. **loopback 与非 loopback 鉴权不变量：**
   - `--managed` 绑定 loopback（`127.0.0.1`、`::1`、`localhost`）时，`daemon start` 与 `daemon restart` 均允许省略 `--token` 和 `QWEN_SERVER_TOKEN`（即使 `start` 传了 `--require-auth`），因为 `serve --managed` 始终强制 `requireAuth: true` 并使用 `state.json` 中的 `publicToken`。`--save-token` 仍要求显式 token。
   - `--managed` 绑定非 loopback（`0.0.0.0`、局域网 IP、`::`）时，`daemon start` 与 `daemon restart` 继续强制要求显式 `--token` 或 `QWEN_SERVER_TOKEN`。
   - `--managed` 下显式传入空字符串 `--token ""` 会立即报错。
3. **防自杀重启守卫：** `runDaemonRestart` 对 `managedLocal` 保留 `hostedBy(record.pid)` 祖先链检查，防止在 Managed WebShell 终端或 agent 工具内重启自身宿主 daemon 导致停机后命令被连带终止。
4. **日志目录约束与防软链攻击：**
   - `resolveManagedLocalLogFile` 先用 `lstat` 校验 `<dataDirectory>` 为非软链目录，再取 `realpath` 规范路径，用 `lstat` 校验 `<dataDirectory>/logs` 为直接位于 `<realDataDir>` 下的非软链目录，通过封闭白名单映射文件名（`server -> server.log`、`harness -> harness.log`），校验结果严格位于 `realLogsDir` 内，并用 `lstat` 拒绝软链与非常规文件。
   - `printTail` 与 `followFile` 对托管日志源使用 `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`（OS 支持时）打开文件并核验 `fstat().isFile()`，消除 TOCTOU 软链替换与 FIFO 阻塞风险；`--follow` 轮询使用 `lstat` 并在轮转重开时复验容器约束，一旦目标被替换为软链或非常规文件立即中止并报错。

## 6. 启动、就绪与停机超时策略

### 6.1 已核实的 `managed-local-serve.ts` 启动顺序

`packages/serve/src/managed-local-serve.ts` 严格按以下顺序启动：

1. 校验前门配置、TLS 文件、工作区与 runtime 产物；打开并锁定 `managed-local` 状态目录（`openManagedLocalState`）。
2. 启动 Hosted Harness 与 Java 控制面。
3. 等待 Java `/actuator/health/readiness` 就绪（`<= 120s`）。
4. 等待 Hosted Harness 健康文件报告 `state === 'ACCEPTING'` 且 `pollStatus === 'ok'`（`<= 120s`）。
5. 通过签名 Java API 幂等创建默认 Managed 工作区（`POST /api/agent/web-shell/v1/workspaces/create`）。
6. 调用 `runQwenServe` 启动融合前门：先绑定 HTTP 监听器并发布 `daemon-<port>.json`，随后执行 `startRuntime()` 挂载完整 `runtimeApp`（包括鉴权前的 WebShell 静态根 `GET /` 与 `/managed/*`）。

### 6.2 超时配置与早退诊断

| 阶段                   | 普通 Daemon | Managed-Local Daemon | 原因                                                        |
| ---------------------- | ----------- | -------------------- | ----------------------------------------------------------- |
| 发现记录发布等待       | 30s         | 120s                 | 覆盖 Java JVM 启动 + Flyway 迁移 + Hosted Harness 就绪      |
| `--wait` 就绪等待      | 30s         | 120s                 | 覆盖发现记录发布后的完整前门 runtime 挂载                   |
| `daemon stop` 优雅退出 | 10s         | 75s                  | 覆盖前门 + 顺序停机 Harness 与 Java/H2（2×35s 宽限 + 余量） |
| 未传 `--wait` 稳定窗口 | 3s          | 3s                   | 快速捕获监听后 `startRuntime()` 立即崩溃的失败              |

若分离启动的子进程在发布发现记录前提前退出，等待循环会立即因 `child.exitCode !== null || child.signalCode !== null` 中止，直接报告退出码/信号并打印启动日志末尾 40 行，而不会空等 120 秒。

### 6.3 无显式 token 时的 `--wait` 收敛策略

当 `qwen daemon start --managed --wait` 在 loopback 下未提供 `--token` / `QWEN_SERVER_TOKEN` 运行时：

1. `waitForDaemonReady` 调用 `fetchDaemonDetail(record, true, undefined)`；因 `serve --managed` 使用 `state.json` 的 `publicToken` 并强制 `requireAuth: true`，`/daemon/status` 返回 HTTP `401`（`auth required; set QWEN_SERVER_TOKEN`）。
2. 当且仅当 `record.managedLocal?.enabled === true` 且未提供显式 token 时，`waitForDaemonReady` 不把 `401` 当作超时失败，而是探测鉴权前 WebShell 根路径 `GET /`：
   - 当 `bootstrapApp` 仍在启动 `runtimeApp` 时，`GET /` 会落入 `bearerAuth` 返回 `401`，轮询继续等待（从而仍能捕获 `startRuntime()` 崩溃导致的进程退出）。
   - 一旦 `runtimeApp` 挂载完成（而 Java、Harness 与默认工作区在监听前已全部就绪），`mountWebShellAssets` 会以 HTTP `200` 响应 `GET /`，`--wait` 立即收敛为就绪（`{ status: 'ok', issues: [] }`）。
3. 当提供了显式 token 时，`waitForDaemonReady` 直接携带 Bearer 探测 `/daemon/status?detail=summary`；两种前门都提供该路由，因此不需要二次探测。若显式 token 收到 `401`，**绝不**回退到无鉴权探测（fail-closed）。

## 7. 风险与权衡

- **重启后的 SQL writer 租约窗口：** 重启 `managedLocal` 守护进程不会清除已有持久 worker 的 SQL 租约；`daemon restart` 会在停机前打印明确提示，操作者也可通过 WebShell 本地运维卡片查看剩余接管时间。
- **不直接读取 `state.json`：** `daemon start` 刻意不读取 `state.json` 提取 `publicToken`，将凭据读写严格限制在 `managed-local-state.ts` 内，避免 CLI 编排层接触或复制凭据。

## 8. 验证计划与验收标准

### 自动化测试

1. `packages/serve/src/daemon-discovery.test.ts`：覆盖 `managedLocal.approvalMode`、`managedLocal.managedOnly` 与 `managedOnlyWorkspaces` 的读写与严格校验，拒绝 `'yolo'`、非布尔 `managedOnly`、非法路径及凭据字段。
2. `packages/serve/src/managed-local-serve.test.ts`：验证 `approvalMode` 经 `managedLocalWeb` 透传给 `runQwenServe`。
3. `packages/serve/src/managed-local-discovery-lifecycle.test.ts`：验证 `runQwenServe` 将 `approvalMode` 与 `managedOnly` 无凭据泄露地发布到 `daemon-<port>.json` 并在关闭时清理。
4. `packages/serve/src/support/commands/daemon.test.ts`、`packages/serve/src/support/commands/daemon-managed.test.ts` 与 `packages/serve/src/support/commands/daemon.managed.test.ts`：
   - 参数校验矩阵（`--managed-data-dir`、`--managed-approval-mode`、`--managed-only`、`--no-web`、重复参数、非法取值）。
   - 鉴权矩阵（loopback 无 token、loopback `--require-auth`、`--save-token`、非 loopback）。
   - 规范化 `dataDirectory` 冲突检测（默认与显式路径、指定 `--port` 时仍拒绝、父目录软链规范化）。
   - `buildDaemonStartArgs` 与 `SUPPORTED_MANAGED_LOCAL_FLAGS` 对齐校验，包括 `managedOnly` 后接重复显式 `--workspace` 且不隐式导入调用目录。
   - `buildDaemonStartEnv` 保留 `QWEN_MANAGED_LOCAL_DB_*` 并剥离会话/私有变量。
   - `handleStart` 子进程早退立即输出启动日志尾部、`--wait` 在 loopback 无 token 下经 `401 -> GET / 200` 收敛、`--json` 与摘要输出。
   - `daemon status` 输出 `[managed-local]` / `[managed-local:only]`、JSON 字段与显式 `managedOnlyWorkspaces`。
   - `daemon restart` 托管模式全场景（loopback 无 token、带 token 校验 `rejectsToken`、非 loopback 拒绝、HTTPS 拒绝、`hostedBy` 拒绝、`--no-web`/`--no-require-auth` 拒绝、参数完整回放含 `managedOnly`、停服前 `managedOnlyWorkspaces` 校验与旧记录提示、租约提示、旧持久化 token 不误复制）。
   - `daemon logs --source daemon|server|harness`（正常读取、文件缺失、非托管拒绝、`dataDirectory`/`logs`/`server.log`/`harness.log` 软链拒绝、`--follow` 轮转软链替换拒绝）。
   - `daemon stop` 对 `managedLocal` 选用 75 秒优雅停机窗口，并按单子进程停机宽限钉住该预算，使其不会静默降到顺序停机两子进程的最坏耗时之下。

### 仓库验证门禁

- `npm run build`
- `npm run typecheck`
- 全部相关 vitest 单元测试套件通过
- `npm run lint`（ESLint + Oxlint）与 Prettier 格式检查
- `node scripts/ts-file-size-ratchet.mjs` 检查改动文件行数
- 按 `AGENTS.md` 执行至少两轮连续干净的全量 diff 自审
