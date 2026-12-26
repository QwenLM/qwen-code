# Personal Worker CLI 与配对体验增强

[English](personal-worker-cli-ergonomics.md) | [简体中文](personal-worker-cli-ergonomics.zh-CN.md)

状态：已实现

## 问题背景

将远端工作站（例如连接 Linux `managed-local` 服务器的 macOS 笔记本）接入为 Personal NAT Worker 时，当前存在三处明显的运维摩擦：

1. **后台服务需手工编写。** `qwen worker` 目前仅支持前台 `connect`、`start`、`status`、`disconnect`，用户不得不手写 macOS `launchd` LaunchAgent plist 或 Linux `systemd --user` unit，并自行处理 macOS `launchctl bootout`/`bootstrap` 的异步竞态问题。
2. **授权目录配置易漂移。** 由于缺少修改 `personal-worker.json` 中 `allowedRoots` 的 CLI 子命令，用户常在服务启动参数中临时追加 `--root` 覆盖，导致 `~/.qwen/personal-worker.json`（及 `qwen worker status`）与实际运行的目录白名单不一致。
3. **回环网关缺少远端隧道指引且命令暴露明文令牌。** `WorkerPairingDialog` 默认将 `--server` 指向本机回环地址（如 `http://127.0.0.1:8780`），但未提示远端机器如何通过 SSH 反向隧道桥接；同时生成的一键命令使用明文 `--token <secret>`，而未利用 CLI 已支持的 `--token-stdin`。

## 目标与范围边界

### 目标

- 新增 `qwen worker roots`（`list`、`add <dirs..>`、`remove <dirs..>`），原子更新 `personal-worker.json`，保持 `0o600` 权限、设备凭据不变，并严格维持根目录安全策略不变量。
- 新增 `qwen worker service`（`install`、`uninstall`、`status`、`restart`、`logs`）及 `qwen worker connect --install-service`，支持 macOS（`launchd`）和 Linux（`systemd --user`），且服务文件中不包含任何凭据。
- 当 `WorkerPairingDialog` 中的网关地址为回环地址时，展示清晰的 SSH 反向隧道指引；并将 `buildWorkerEnrollCommand` 切换为默认使用 `--token-stdin`，提供安全的 POSIX 与 Windows 转义。

### 非目标

- 不修改 Worker Gateway 协议、`packages/serve` 或 `packages/managed-agent-server`。
- 不在 Web Shell 中自动执行远端 SSH 或托管隧道进程生命周期。
- 本次不实现 Windows Task Scheduler / NSSM 自动化安装（不支持的平台直接给出清晰可操作的错误提示）。

## 设计方案

### 1. 根目录管理（`qwen worker roots`）与策略加固

- **策略加固（`packages/cli/src/worker/personal-worker-policy.ts`）**：
  - 扩展 `isUnsafeRoot`，默认拒绝文件系统根目录、`os.homedir()` 及其祖先目录（如 `/Users`、`/home`、`C:\Users`）、`~/.qwen`（含其子目录及软链 `~/.qwen` 的父级目录）以及 `QWEN_HOME`（若设置，含其子目录与祖先目录），除非显式传入 `--allow-unsafe-root`。此外 `canonicalizeAllowedRoots` 支持可选 `configPath`，同时校验配置文件词法写入路径（`path.resolve`）与解析软链后的真实路径，拒绝任何包含其中之一的根路径，避免自定义 `--config` 位于 `~/.qwen` 之外或软链被原子重命名替换时泄露 `deviceToken`；该校验同时覆盖 `worker connect`、`worker start --root` 覆盖参数与 `worker roots add`。
  - 扩展 `canonicalizeAllowedRoots`，支持 `{ allowUnsafeRoot?, requireAbsolute?, configPath? }` 选项对象（同时兼容原有布尔参数），使根目录变更命令强制要求显式绝对路径。
  - 通过 `resolveExplicitConfigPath` 拒绝空 `--config ""`，并与 `personal-worker-service.ts` 复用原子 `0o600` 写入（`writeFileAtomic`）与 `resolveCanonicalMaybe`。
  - 新增 `addPersonalWorkerRoots` 与 `removePersonalWorkerRoots`：
    - 要求已存在有效的 `personal-worker.json`（支持 `--config`）。
    - `add` 通过 `canonicalizeAllowedRoots(..., { allowUnsafeRoot, requireAbsolute: true })` 校验所有输入路径、规范化符号链接并去重；有新增时以 `0o600` 原子写回，完整保留 `deviceToken`、`nodeId`、`serverUrl`、`displayName`、`allowShell` 和 `allowInsecureHttp`。
    - `add` 与 `remove` 先用内核 `realpathSync.native` 将配置路径解析为物理真实目标（绝不先用 `path.resolve` 词法折叠 `link/..`），并在同一物理路径上用 `proper-lockfile` 串行化读改写事务，使文件软链别名或 `link/..` 别名调用共享同一个 `.lock` 而互不丢更新；包含性检查同时比对原始词法路径与物理路径；`remove` 要求显式绝对路径且不含控制字符，每个路径仅执行一次 `realpath` 并在目录已从磁盘删除时回退至 `path.resolve` 以便清理失效路径；当实际移除了目录时严禁导致 `allowedRoots` 为空（若列表本已为空且未匹配到任何项则按未配置正常返回），仅在有实际移除时原子写回 `0o600` 配置。
- **CLI 子命令（`packages/cli/src/commands/worker.ts`）**：
  - `qwen worker roots list [--config <path>] [--json]`
  - `qwen worker roots add <dirs..> [--config <path>] [--allow-unsafe-root] [--restart]`
  - `qwen worker roots remove <dirs..> [--config <path>] [--restart]`
  - 清晰汇报新增/已存在或移除/未配置目录以及当前 `allowedRoots`，绝不打印 `deviceToken`。
  - 当根目录发生变更时：若传入 `--restart`，则重启已安装的后台服务；否则只读检测服务是否已安装，并输出对应重启提示（`qwen worker service restart` 或重启前台 `qwen worker start`）。

### 2. 后台服务管理（`qwen worker service`）

- **服务管理模块（`packages/cli/src/worker/personal-worker-service.ts`）**：
  - **macOS（`launchd`）**：
    - Label：`com.qwen.personal-worker`
    - Plist 路径：`~/Library/LaunchAgents/com.qwen.personal-worker.plist`（权限 `0o600`）
    - 日志路径：`~/.qwen/logs/personal-worker.out.log` 与 `~/.qwen/logs/personal-worker.err.log`（日志目录权限 `0o700`）
    - 启用 `RunAtLoad`、`KeepAlive`、`ThrottleInterval=5`，对 `ProgramArguments` 做完整 XML 转义，并在 `EnvironmentVariables` 中仅写入净化后的 `PATH`（不含任何凭据）。
    - 优雅处理 `launchctl bootout`/`bootstrap` 竞态：`bootout` 后通过 3 秒有界轮询 `launchctl print` 确认旧注册已卸载（超时给出明确报错），再执行 `bootstrap`，对瞬态竞态错误（状态码 `5`/`37`、`Input/output error`、`already in progress`）自动重试；失败时回滚或清理 plist 文件，并在重装修复旧 plist 时重新 `bootstrap` 以恢复先前运行态。
  - **Linux（`systemd --user`）**：
    - Unit：`qwen-personal-worker.service`，写入 `$XDG_CONFIG_HOME/systemd/user/`（默认 `~/.config/systemd/user/`，权限 `0o600`）
    - 配置 `Type=simple`、按 systemd 规则转义的 `ExecStart`、净化后的 `Environment="PATH=..."`、`Restart=on-failure`、`RestartSec=5`、`SuccessExitStatus=143`（与 `worker.ts` 收到 `SIGTERM` 退出码 `143` 对齐）以及 `StandardOutput=journal` / `StandardError=journal`。
    - 依次执行 `systemctl --user daemon-reload`、`enable`、`restart`；失败时新装单元执行 `disable --now` 后删除 unit 文件，重装则先读取旧单元 `ActiveState`/`UnitFileState`，失败时恢复旧 unit 文件、执行并校验 `daemon-reload`、恢复原先 enabled/disabled 状态并重启或停止单元以匹配原先激活态。
  - **入口解析与零凭据保证**：优先使用已校验的可执行 `QWEN_CODE_CLI` 稳定启动器（经 `isUnusableScriptEntry` 校验脚本后缀具备 `#!` shebang，并拒绝指向 `.ts`/`.tsx` 的符号链接及 `scripts/dev.js`，避免指向会被托管 npm 更新清理的版本目录）；在 Bun AOT 独立二进制（`isCompiledBun`）下省略虚拟 `/$bunfs/...` `argv[1]`；在解释执行的 Node 环境下若 `cliEntry` 缺失或指向 `.ts`/`.tsx` 开发入口则快速失败。仅当 `--config` 或 `QWEN_PERSONAL_WORKER_CONFIG` 不同于 `~/.qwen/personal-worker.json` 时附加 `--config <resolvedPath>`，凭据始终只保存在 `0o600` 的 `personal-worker.json` 中。
  - **子命令集合**：
    - `qwen worker service install [--config <path>]`（安装前先校验配置文件有效）
    - `qwen worker service uninstall`（macOS 执行 `bootout` 后轮询 `launchctl print`（最长 3 秒）且仅将状态 `113`/未找到视为已卸载（瞬态错误继续轮询），确认任务真正离开 launchd 域后再删除 plist，超时则保留 plist 并明确报错；Linux 仅在 `disable --now` 成功或 `systemctl --user show --property=LoadState,ActiveState` 明确确认 `not-found`/`inactive`/`failed` 时删除 unit 并校验 `daemon-reload`；保留 `personal-worker.json`）
    - `qwen worker service status [--config <path>]`（输出结构化 JSON，完整保留含空格的 launchd 状态、PID、日志路径或命令以及不含凭据的 Worker 配置摘要）
    - `qwen worker service restart`（macOS 使用 `launchctl kickstart -k` 并在未加载时回退 `bootstrap`；Linux 使用 `systemctl --user restart`）
    - `qwen worker service logs [--lines|-n <count>] [--follow|-f]`（macOS 读取 `~/.qwen/logs/personal-worker.{out,err}.log` 尾部有界 2 MiB 窗口或以 `tail -n <N> -f -- ...` 跟踪；Linux 调用 `journalctl --user` 并设置 32 MiB `maxBuffer`，覆盖最大 10,000 行参数范围）
  - **`connect --install-service`**：与 `--start` 互斥；在消费一次性注册令牌前预先校验当前平台是否支持后台服务以及 CLI 入口是否可安装，配对完成后直接安装并启动后台服务。若配对成功但安装后台服务失败，错误信息明确告知凭据已写入配置，并指引修复原因后执行 `qwen worker service install`。
  - **不支持的平台**：非 macOS / Linux 平台明确报错并提示改用系统服务管理器运行 `qwen worker start`。

### 3. Web Shell 回环 SSH 反向隧道指引与 `--token-stdin`

- **`buildLoopbackReverseTunnelCommand(gatewayUrl)`（`packages/web-shell/client/components/managed/compute-nodes/worker-gateway-client.ts`）**：
  - 识别回环网关地址（`127.0.0.0/8`、`localhost`、`::1`、`[::1]`）及有效端口（显式端口或 `http:`/`https:` 默认端口 80/443），生成 `ssh -N -R <bindHost>:<port>:<bindHost>:<port> <user>@<remote-host>`（`localhost` 映射为 `127.0.0.1`，IPv6 回环使用 `[::1]`）；非回环或无效 URL 返回 `null`。
- **同源 `managed-local` 网关端口发现（`client.getGatewayPublicUrl`）**：
  - 当 `WorkerPairingDialog` 在同源 daemon 客户端下打开（例如 `DaemonStatusDialog` 传入 daemon 地址 `http://127.0.0.1:4170`）时，尽力查询 `/managed/local/ops/status` 解析真实 Worker Gateway `publicUrl`（如 `http://127.0.0.1:8780`），在用户未手动编辑网关地址前自动更新，确保第一步、第二步和设备码标签页全部展示真实网关端口。
- **`buildWorkerEnrollCommand(enrollmentToken, gatewayOrigin, root)`**：
  - 复用 `hasEnrollControlChars` 拒绝空令牌及控制字符（含孤立 UTF-16 代理项 `0xd800..0xdfff`）。
  - **POSIX**：生成 `printf '%s' '<escapedToken>' | qwen worker connect --server <server> --root <root> --token-stdin --start`，避免一次性令牌暴露在 `qwen` 进程参数列表中。
  - **Windows**：采用严格白名单 fail-closed 策略，仅允许 ASCII `[A-Za-z0-9_.-]+` 令牌（拒绝 PowerShell Unicode 弯引号 `U+2018`–`U+201B` 及 `cmd.exe`/PowerShell 元字符）。对字母/下划线开头且非 `on`/`off` 的安全令牌生成兼容 `cmd.exe` 与 PowerShell 的 `echo <token> | qwen ... --token-stdin --start`；对数字/点/连字符开头或 `on`/`off` 的安全 ASCII 令牌生成同样兼容 `cmd.exe` 与 PowerShell 的 `powershell -NoProfile -Command "'<token>'" | qwen ... --token-stdin --start`，并继续保留 `--server` 与 `--root` 的 MSVC 双引号转义及 `hasWindowsEnrollShellSpecials` 校验。
- **`WorkerPairingDialog.tsx` 与 `compute-nodes-messages.ts`**：
  - 当检测到回环网关地址时，在第一步设置表单、第二步一键命令区域及设备码配对标签页展示响应式双语（`en` / `zh-CN`）SSH 反向隧道提示块与独立复制按钮（`Copy SSH command` / `复制 SSH 命令`）；切换为非回环 HTTPS 地址时立即隐藏。
  - 在进入第二步前预先校验 `hasEnrollControlChars` 与 `buildWorkerEnrollCommand`（同时在渲染期做异常保护），防止异常网关响应在渲染期抛出未捕获异常。

## 关键设计决策与权衡

- **`roots add`/`remove` 默认不自动重启服务**：盲目重启正在运行的 Personal Worker 可能中断活跃的远端会话，因此默认只输出精准重启指引，同时提供显式 `--restart` 与 `qwen worker service restart`。
- **macOS 独立日志文件 vs Linux `journald`**：`launchd` 原生重定向到文件（`~/.qwen/logs/`），而 `systemd --user` 通过 `journald` 原生提供日志轮转与时间戳，避免无界增长。
- **服务定义中不导出完整 `process.env`**：导出当前 Shell 的全部环境变量可能将 API Key 等敏感变量写入服务文件；仅写入净化后的 `PATH` 即可保证最小服务环境下找到 `node`/`git` 且不泄露任何密钥。

## 约束与风险

- **Linux 无头环境**：未开启 `loginctl enable-linger` 时，`systemd --user` 会在用户退出登录后停止用户服务；`service install` 会明确提示该命令。
- **CLI 入口路径变更**：服务定义优先使用稳定的 `QWEN_CODE_CLI` 启动器（可在托管 npm 版本清理后继续生效）或在 `isCompiledBun()` 场景下直接使用独立编译的 Bun 二进制，仅在解释执行的 Node 环境下回退记录 `[nodeExecPath, cliEntry]`；若迁移 Node 或 Qwen Code 安装位置，重新执行 `qwen worker service install` 即可刷新。
- **Shell 历史记录**：`printf '%s' '...' | qwen ... --token-stdin` 保持一键复制易用性的同时将令牌移出进程 `argv`（`ps`）；配合一次性短有效期令牌，残留历史风险极低。

## 验证计划

1. **策略与根目录单测（`packages/cli/src/worker/personal-worker-policy.test.ts`）**：覆盖 `~/.qwen` 拒绝、`requireAbsolute`、原子 `0o600` 写入、符号链接规范化、已删除目录移除、`allowedRoots` 非空不变量及凭据保留。
2. **后台服务单测（`packages/cli/src/worker/personal-worker-service.test.ts`）**：使用 Mock 命令执行器与临时目录（不改动宿主机真实 `launchd`/`systemd`）覆盖 XML/INI 转义、控制字符拦截、零凭据约束、`PATH` 构造、macOS `bootout` 等待 + `bootstrap` 竞态重试与回滚、Linux `daemon-reload`/`enable`/`restart`/回滚、`status` 解析、`restart` 回退、`logs` 读取/跟踪及不支持平台报错。
3. **CLI 路由单测（`packages/cli/src/commands/worker-ergonomics.test.ts`）**：覆盖 `worker roots`、`worker service` 及 `worker connect --install-service`（含与 `--start` 互斥及无凭据泄露）的 yargs 参数解析与输出。
4. **Web Shell 单测与组件测试（`worker-gateway-client.test.ts`、`WorkerPairingDialog.ergonomics.test.tsx`、`RemoteComputeNodesCard.test.tsx`、`managed-local-ops-dialog-integration.test.tsx`）**：覆盖 `--token-stdin` 命令生成（POSIX + Windows + MSVC 解析）、回环 SSH 反向隧道提示的显隐与复制、中英文文案及窄屏换行样式。
5. **仓库级检查**：执行 `npm run build`、`npm run typecheck`、`npm run format`、`npm run lint`。

## 验收标准

- `qwen worker roots list|add|remove` 以 `0o600` 原子管理 `personal-worker.json` 中的 `allowedRoots`，拒绝不安全/相对/非目录路径，不允许清空 `allowedRoots`，且绝不输出 `deviceToken`。
- `qwen worker service install|uninstall|status|restart|logs` 与 `qwen worker connect --install-service` 在 macOS（`launchd`）和 Linux（`systemd --user`）下工作可靠，服务文件不含任何凭据，不支持平台给出清晰报错。
- `WorkerPairingDialog` 在回环网关场景下提供准确的 SSH 反向隧道命令指引，并默认生成使用 `--token-stdin` 的安全注册命令。
- 所有目标单元测试、构建、类型检查、格式化与静态检查全部通过。
