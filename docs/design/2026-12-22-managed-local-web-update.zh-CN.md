# Local Managed Agent 的 Web Shell 一键更新

[English](2026-12-22-managed-local-web-update.md) | [简体中文](2026-12-22-managed-local-web-update.zh-CN.md)

状态：已实现（Managed 运行时组合更新行为已由 [Managed Local 组件联合升级](2026-12-29-managed-local-composite-update.zh-CN.md) 取代）
日期：2026-12-22

## 背景与动机

传统 Local Daemon（`qwen serve`）已经支持在 Web Shell 中一键检查、准备并原地重启更新（`GET /daemon/update`、`POST /daemon/update/prepare`、`POST /daemon/update/restart`、侧栏 `UpdateControl` 与 `DaemonStatusDialog` 中的 `DaemonUpdateStatusRow`）。但 Local Managed Agent 在两种模式下此前均未打通该能力：

1. **双轨 `qwen serve --managed`**：`runManagedLocalServe` 调用 `runQwenServe` 时未传入 `updateRestartArgv` 或自定义 `restartForUpdate` 回调，导致 `/daemon/update` 始终返回 `state: 'unavailable'`，侧栏更新按钮被隐藏。
2. **纯 `--managed-only`（`qwen serve --managed --managed-only`）**：`managed-local-gateway.ts` 未挂载 `/daemon/update*`，`/managed/boot` 未下发本地更新可用标记，`ManagedStandaloneSidebar` 与 `ManagedLocalOpsCard` 也没有更新控件。

因此使用 Local Managed Agent（无论前台 `qwen serve --managed` 还是后台 `qwen daemon start --managed`，双轨或 `--managed-only`）的用户都只能切回终端手动执行 `qwen update` 和 `qwen daemon restart`。

## 目标与非目标

### 目标

1. 同时为 **双轨 `qwen serve --managed`** 和 **纯 `--managed-only`（`qwen serve --managed --managed-only`）**（含 `qwen daemon start --managed [--managed-only]`）补齐 Web Shell 一键更新与手动检查/准备能力。
2. 原地 `execve` 替换进程前，按序优雅关闭整棵 Managed Local 进程树（前门网关、托管通道、Hosted Harness、Java 控制面、H2 文件锁与发现记录），保持 PID、监听端口、Bearer Token、可选的 `--save-token` 持久化令牌文件与 MySQL 凭据不变。
3. 在重放的 `argv` 中剥离一次性启动参数（`--reset-local-storage`、`--no-reset-local-storage`、`--open`、`--open-with-auth`、`--token`、`--managed-db-password`），确保更新重启绝不会触发本地存储归档复位、不会意外弹出浏览器标签页、也不会把凭据留在命令行上。
4. 保护同置完整包（`qwen-code-managed-local-<target>.tar.gz`，仅原生 macOS/Linux，`runtime.source === 'colocated'`）、显式指定的 `QWEN_MANAGED_LOCAL_RUNTIME_DIR`（`runtime.source === 'explicit'`）以及依赖预装 JRE 的已安装运行时（`runtime.source === 'installed'` 且 `javaSource !== 'system'`），避免自动更新后无法启动：仍上报新版本可用，但返回 `canInstall: false` 及明确的手动更新指令。
5. 保持外部独立部署 `--managed-web-config` 与嵌入式 `managed-host` 宿主完全不受影响：对 `/daemon/update*` 零请求、`managed-host.tsx` 保持零 daemon 运行时依赖、与外部 systemd 升级开关（`enableDeploymentUpgrade`）完全隔离。

### 非目标

- 不改变外部 systemd 部署升级机制（`enableDeploymentUpgrade` / `ManagedUpgrade` / `qwen-managed-agent-upgrade`）。
- 不为同置完整包 `qwen-code-managed-local-<target>` 在线替换内置 JRE；该安装形态统一展示手动下载覆盖指令。
- 不新增 Java 侧自更新接口；原地重启后由新版 CLI 借助 `managed-runtime-manifest.json` 自动解析/下载匹配 JAR（支持兼容缓存回退），并自动执行 H2 升级前快照与 Flyway 迁移。

## 架构设计

### 1. 多进程优雅停机与 `execve` 原地重启

- `packages/serve/src/daemon-update-restart.ts`：
  - 在重放参数过滤中剥离 `--reset-local-storage` 与 `--no-reset-local-storage`，避免更新重启时误重放一次性存储复位参数。
  - 从重放 `argv` 中剥离 `--managed-db-password`，并新增 `managedLocalDbPassword?: string` 选项；传入时改由 `execve` 环境变量 `QWEN_MANAGED_LOCAL_DB_PASSWORD` 传递并移除 `QWEN_MANAGED_LOCAL_DB_PASSWORD_FILE`（维持 CLI 优先级且不在重启后的 `argv` 暴露明文密码）。
- `packages/serve/src/managed-local-serve.ts`：
  - 新增可选参数 `deps?: ManagedLocalServeDeps`（`updateRestartArgv`）；`packages/serve/src/support/commands/serve.ts` 传入 `{ updateRestartArgv: process.argv.slice(2) }`。
  - 为 `shutdown()` 增加 `{ finishProcess?: boolean; preserveDaemonToken?: boolean }`（默认 `true` / `false`）。当 `finishProcess: false` 时，完成前门排空、通道停止、后台任务取消、Hosted Harness 与 Java 顺序关闭、信号监听移除、`<dataDir>/.lock` 释放以及脱敏数据库环境变量还原，**但不 resolve `handle.finished`**（防止 `packages/serve/src/support/commands/serve.ts` 抢在 `process.execve` 之前执行 `process.exit(0)`）。`preserveDaemonToken` 仅由更新专用关闭回调在启动器版本检查通过后传入，因此检查期间的普通停止仍会清理令牌文件。
  - 通过绑定 PID、消费一次即删的环境变量（`QWEN_SERVE_PROCESS_STARTED_AT=<pid>:<iso>`）在 `execve` 原地更新间传递原始 OS 进程启动时间。更新后，双轨（`run-qwen-serve.ts`）与纯 `--managed-only`（`managed-local-gateway.ts`）均保持发现记录的 `startedAt` 为原始进程启动时间，使运行超过 10 分钟后原地更新的实例仍可通过 `daemon stop` / `daemon restart` / `daemon status` 身份校验（同时保留对 PID 复用给其他进程的拒绝防护），并另行在 `serviceStartedAt` 中记录新版服务的启动时间。
  - 仅在传入 `execve` 的重启环境变量中合回 `scrubbedDatabaseEnv`（绝不泄漏给子进程）。
  - 若关闭前门遇到 worktree retention flush 错误（或监听仍未关闭），在停止子进程与释放数据目录锁之前中止本次更新重启，保持服务存活并回传错误。
  - 包裹重启器：若完成停机后 `execve` 本身抛错，兜底调用 `finish(1)`，避免进程永久挂起。
- `packages/serve/src/run-qwen-serve.ts`、`server.ts`、`daemon-maintenance.ts`：
  - 支持调用方（`runManagedLocalServe`）注入自定义 `restartForUpdate` 回调与可选 `daemonUpdateManualOnlyInstructions` 钩子并透传至 `registerDaemonUpdateRoutes`。

### 2. 同置完整包与显式 Runtime 保护

- `packages/serve/src/managed-local-runtime.ts`：
  - 在 `ManagedLocalRuntime` 上暴露 `source?: 'explicit' | 'colocated' | 'installed' | 'fallback'`。
- `packages/serve/src/routes/daemon-update.ts`：
  - 在 `UpdateRouteDeps` 新增可选 `manualOnlyInstructions?: (latestVersion: string) => readonly string[]` 与 `isolated?: boolean`。
  - 提供 `manualOnlyInstructions` 时，`GET /daemon/update` 仍执行版本检查并遵守 `general.enableAutoUpdate`，但返回 `canInstall: false` 及指定的手动说明，不触发 standalone/npm 覆盖下载。
  - `managed-local-serve.ts` 对 `runtime.source === 'colocated'`（防止用不含 JRE 的标准 standalone 包覆盖同置完整包）、`runtime.source === 'explicit'`（用户显式锁定了 `QWEN_MANAGED_LOCAL_RUNTIME_DIR`）以及 `runtimeMetadata.javaSource !== 'system'` 的已安装运行时（避免新版 CLI 在安装运行时前强依赖系统 Java 21 而导致更新后停服）注入 `manualOnlyInstructions`。
  - 后台 `qwen daemon` 启动（`buildDaemonStartEnv`）会在 `cli-entry.js` 的 realpath 与 `QWEN_CODE_MANAGED_NPM_PIN.bootstrap` 一致时把已验证的启动器恢复进子进程环境，使双轨与 `--managed-only` 的托管 npm 后台实例都能继续解析启动器以支持一键更新。

### 3. 纯 `--managed-only` 网关接线

- `packages/serve/src/managed-local-gateway.ts`：
  - 创建 HTTP/HTTPS 监听后调用 `tagListener(server, { kind: 'primary' })`，使 `createPrimaryRuntimeCredentialGate` 显式校验主监听身份。
  - 仅对 `/daemon/update` 路由作用域挂载 `express.json({ limit: '16kb' })`（带 400 JSON 语法错误处理），保持 `mountManagedLocalWeb` 的原始字节体 HMAC 代理路径不受影响。
  - 注册 `registerDaemonUpdateRoutes(app, { ..., isolated: true, mutate: createMutationGate({ tokenConfigured: true, requireAuth: true }) })`——进程全局路由，受主监听 + 主运行时凭据 + 变更门控保护。
  - 运行期间持有 `ensureManagedNpmVersionLease()`，普通停机时执行 `app.locals.cleanupDaemonUpdate` 清理未激活暂存文件。
  - 当配置了 `restartForUpdate` 时，在 `/capabilities` 中公布 `features: ['daemon_update']`，并向 `mountManagedLocalWeb` 传入 `localUpdateAvailable: true`。
- `packages/serve/src/managed-local-web.ts`：
  - 仅在 `options.managedOnly && options.localUpdateAvailable` 同时为真时，在 `/managed/boot` 下发 `localUpdateAvailable: true`。外部 `--managed-web-config`（`managed-web-serve.ts`）绝不下发该字段。

### 4. 双模式 Web Shell 界面

- `packages/web-shell/client/components/sidebar/UpdateControl.tsx`：
  - 新增可选 `restartUnreachableCapMs?: number`（默认 `60_000`），并导出 `MANAGED_LOCAL_RESTART_UNREACHABLE_CAP_MS = 180_000`。Local Managed 重启包含 Java/Harness 优雅停机、可能的新版 53 MB JAR 下载、H2 升级前备份、Flyway 迁移与 Java 冷启动。
- 双轨 `--managed`：
  - 复用现有 `WebShellSidebar` 的 `UpdateControl` 与 `DaemonStatusDialog` 的 `DaemonUpdateStatusRow`，并在 `hasManagedAppMarker()` 为真时为 `UpdateControl` 传入 `MANAGED_LOCAL_RESTART_UNREACHABLE_CAP_MS`。
- 纯 `--managed-only`：
  - `ManagedStandaloneApp.tsx` 严格校验 `/managed/boot` 中的可选布尔字段 `localUpdateAvailable`（忽略 URL query，非布尔值 fail-closed）。
  - 当 `state.localUpdateAvailable && !isDesktopShell()` 时，基于同源 Bearer `fetch` 构造轻量更新客户端（仅从 `@qwen-code/sdk/daemon` 做 type-only 导入），通过 `ManagedLocalUpdateContext` 向 `ManagedStandaloneSidebar` 注入 `UpdateControl`（含可关闭的错误提示；位于 `empty:hidden` 的底部槽位，最新版本时零占屏，且折叠/展开侧栏不卸载正在进行的重启轮询），并通过 `updateSlot` 向 `ManagedLocalOpsCard` 注入 `DaemonUpdateStatusRow`。
  - `ManagedStandaloneSidebar.tsx` 与 `ManagedLocalOpsCard.tsx` 仅消费 Context / `ReactNode` 槽位，不导入任何 daemon 模块，保持 `managed-host.tsx` 零 daemon 依赖边界。

## 安全与路由归属分类

| 路由                          | 归属范围                   | 鉴权与边界                                                                            |
| :---------------------------- | :------------------------- | :------------------------------------------------------------------------------------ |
| `GET /daemon/update`          | 进程全局（process-global） | 主监听 + 主运行时 Bearer 凭据（拒绝配对/Web Shell 设备 Token 及辅助监听）             |
| `POST /daemon/update/prepare` | 进程全局（process-global） | 主监听 + 主运行时 Bearer 凭据 + `createMutationGate`（同源/CORS）+ 空 JSON 请求体校验 |
| `POST /daemon/update/restart` | 进程全局（process-global） | 主监听 + 主运行时 Bearer 凭据 + `createMutationGate` + 空 JSON 请求体校验             |

外部独立部署 `--managed-web-config` 网关绝不挂载 `/daemon/update*`，也绝不在 `/managed/boot` 中设置 `localUpdateAvailable: true`。

## 验收标准

1. 双轨 `qwen serve --managed` 公布 `daemon_update`，支持检查/准备更新并通过 `execve` 原地重启整棵 Local Managed 进程树，不重放 `--reset-local-storage` 且不丢失脱敏数据库环境变量。
2. 纯 `--managed-only` 挂载受主 Bearer 与变更门控保护的 `/daemon/update*`，在 `/managed/boot` 下发 `localUpdateAvailable: true`，在 `ManagedStandaloneSidebar` 展示 `UpdateControl`（展开与折叠均可用，最新版本零占屏），并在 `ManagedLocalOpsCard` 内展示 `DaemonUpdateStatusRow`。
3. 同置完整包（`runtime.source === 'colocated'`）与显式 Runtime 目录（`runtime.source === 'explicit'`）返回 `canInstall: false` 及手动指令，不覆盖 `standaloneDir`。
4. 外部 `--managed-web-config` 与嵌入式 `managed-host` 构建零 `/daemon/update*` 探测、`managed-host.tsx` 零 daemon 依赖、`enableDeploymentUpgrade` 行为不变。
