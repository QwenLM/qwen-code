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
  - 扩展 `isUnsafeRoot`，默认拒绝文件系统根目录、`os.homedir()` 及其祖先目录（如 `/Users`、`/home`、`C:\Users`）、`~/.qwen`（含其子目录及软链 `~/.qwen` 的父级目录）以及 `QWEN_HOME`（若设置，含其子目录与祖先目录），除非显式传入 `--allow-unsafe-root`。此外 `canonicalizeAllowedRoots` 支持可选 `configPath`，同时校验配置文件的词法路径、解析父目录后保留文件名的路径和完整的物理目标，拒绝任何包含其中之一的根路径，避免自定义 `--config` 位于 `~/.qwen` 之外或软链被原子重命名替换时泄露 `deviceToken`；该校验同时覆盖 `worker connect`、`worker start --root` 覆盖参数与 `worker roots add`。
  - 扩展 `canonicalizeAllowedRoots`，支持 `{ allowUnsafeRoot?, requireAbsolute?, configPath? }` 选项对象（同时兼容原有布尔参数），使根目录变更命令强制要求显式绝对路径。
  - 通过 `resolveExplicitConfigPath` 拒绝空 `--config ""`，并与 `personal-worker-service.ts` 复用原子 `0o600` 写入（`writeFileAtomic`）与 `resolveCanonicalMaybe`。CLI 配置路径解析（`connect` 安装失败提示、`status`、`disconnect`、`roots list`、`removePersonalWorkerRoots` 以及经 `resolveServiceConfigPath` 的 `service install`/`service status`）统一复用 `resolvePersonalWorkerConfigPath`，它由 `resolvePhysicalConfigPath` 组合 `resolveRawConfigPath` 构成——后者是唯一的「显式路径优先于默认路径」决策入口（`resolveExplicitConfigPath` 校验 + `QWEN_PERSONAL_WORKER_CONFIG`/`~/.qwen` 默认回退）。`connect`、`start --root` 覆盖参数与 `roots add` 复用 `resolveRawConfigPath` 取得配置包含性校验所需的物理化前原始路径，将物理路径语义集中在单一入口。
  - 新增 `addPersonalWorkerRoots` 与 `removePersonalWorkerRoots`：
    - 要求已存在有效的 `personal-worker.json`（支持 `--config`）。
    - `add` 通过 `canonicalizeAllowedRoots(..., { allowUnsafeRoot, requireAbsolute: true })` 校验所有输入路径、规范化符号链接并去重；有新增时以 `0o600` 原子写回，完整保留 `deviceToken`、`nodeId`、`serverUrl`、`displayName`、`allowShell` 和 `allowInsecureHttp`。
    - 配对保存、安装服务、断开连接、`add` 和 `remove` 使用同一物理配置路径和 `proper-lockfile` 锁（`stale: 10_000`，以 40–200 ms 退避重试 60 次，约 11.7 秒的重试预算超过 `stale`；重试耗尽后的 `ELOCKED` 转换为可操作的错误提示；`onCompromised` 通过中止进行中的写入信号处理锁失效而非从定时器抛异常，已中止的写入不会提交）。先通过 `realpathSync.native` 解析已存在的前缀，保留 `link/..` 语义和 POSIX 文件名中的反斜杠。配对等待网关时不持锁。`remove` 支持清理已删除的绝对目录，拒绝移除最后一个根目录。
- **CLI 子命令（`packages/cli/src/commands/worker.ts`）**：
  - `qwen worker roots list [--config <path>] [--json]`
  - `qwen worker roots add <dirs..> [--config <path>] [--allow-unsafe-root] [--restart]`
  - `qwen worker roots remove <dirs..> [--config <path>] [--restart]`
  - 清晰汇报新增/已存在或移除/未配置目录以及当前 `allowedRoots`，绝不打印 `deviceToken`。
  - 仅当服务使用相同的配置文件且显式传入 `--restart` 时才重启。未安装服务时提示手动重启，配置不匹配或无法识别时给出警告。
  - `qwen worker disconnect [--config <path>]` 在配置锁内检查已安装的服务。若服务使用该配置或无法识别服务定义——包括已安装的服务定义因 `ENOENT` 以外的任何错误读取失败——命令会保留文件并提示先执行 `qwen worker service uninstall`。只有定义缺失（`ENOENT`）才视为未安装；已安装但不可读的定义绝不会被当作未安装。比较前会先对已安装服务的配置路径与断开目标路径分别做物理化规范化，因此同一文件的不同软链写法同样会被拒绝删除。安装服务从校验配置到激活或回滚完成都持有同一把锁。两个操作都先获取配置锁，再获取服务定义锁，以免服务切换配置失败时，断开命令读到回滚前的临时定义。

### 2. 后台服务管理（`qwen worker service`）

- **服务管理模块（`packages/cli/src/worker/personal-worker-service.ts`）**：
  - 仅在 `ENOENT` 时视为首次安装。无法读取旧服务文件时，在改动服务前退出。配置归属识别（状态查询、断开连接门禁、roots 重启提示）同样将 `ENOENT` 以外的读取失败报告为「已安装但无法识别」，绝不视为未安装。状态查询从已安装的启动命令识别配置路径，分别报告配置错误和服务管理器错误。
  - **macOS（`launchd`）**：
    - Label：`com.qwen.personal-worker`
    - Plist 路径：`~/Library/LaunchAgents/com.qwen.personal-worker.plist`（权限 `0o600`）
    - 日志写入 `~/.qwen/logs/personal-worker.out.log` 和 `~/.qwen/logs/personal-worker.err.log`。安装时以尽力而为的方式将日志目录权限收紧为 `0o700`，若目录本身是符号链接则跳过 `chmod`；收紧失败（如只读挂载或非本人所有导致的 `EPERM`/`EROFS`/`EACCES`）时输出警告并继续安装，而不是中止。安装和重启时，对超限的普通文件按原始字节保留末尾 2 MiB，设置权限为 `0o600`，并就地截短文件，让原有的 `tail -f` 继续跟踪。
    - 启用 `RunAtLoad`、`KeepAlive`、`ThrottleInterval=5`，对 `ProgramArguments` 做完整 XML 转义，并在 `EnvironmentVariables` 中仅写入净化后的 `PATH`（不含任何凭据）。
    - 优雅处理 `launchctl bootout`/`bootstrap` 竞态：`bootout` 后通过 3 秒有界轮询 `launchctl print`（仅状态码 `113`/`Could not find service` 视为已卸载，其余错误继续轮询，超时给出明确报错），再执行 `bootstrap`，对瞬态竞态错误（状态码 `5`/`37`、`Input/output error`、`already in progress`）自动重试；plist 写入或 `bootstrap` 失败时回滚或清理 plist 文件，并仅在本次确实卸载了旧服务时重新 `bootstrap` 以恢复运行态；回滚本身失败时错误信息同时说明原始错误与恢复失败原因。
  - **Linux（`systemd --user`）**：
    - Unit：`qwen-personal-worker.service`，写入 `$XDG_CONFIG_HOME/systemd/user/`（默认 `~/.config/systemd/user/`，权限 `0o600`）
    - 配置 `Type=simple`、按 systemd 规则转义的 `ExecStart`、净化后的 `Environment="PATH=..."`、`Restart=on-failure`、`RestartSec=5`、`SuccessExitStatus=143`（与 `worker.ts` 收到 `SIGTERM` 退出码 `143` 对齐）以及 `StandardOutput=journal` / `StandardError=journal`。
    - 依次执行 `systemctl --user daemon-reload`、`enable`、`restart`；失败时新装单元执行 `disable --now` 后删除 unit 文件，重装则先读取旧单元 `ActiveState`/`UnitFileState`，失败时恢复旧 unit 文件、执行并校验 `daemon-reload`、按已执行的步骤恢复启用状态，只有尝试过重启才恢复原先的运行状态。
  - **入口解析与零凭据保证**：优先使用已校验的可执行 `QWEN_CODE_CLI` 稳定启动器（经 `isUnusableScriptEntry` 校验脚本后缀具备 `#!` shebang，并拒绝指向 `.ts`/`.tsx` 的符号链接及 `scripts/dev.js` 和 `scripts/start.js`，避免指向会被托管 npm 更新清理的版本目录）；在 Bun AOT 独立二进制（`isCompiledBun`）下省略虚拟 `/$bunfs/...` `argv[1]`；在解释执行的 Node 环境下若 `cliEntry` 缺失或指向 `.ts`/`.tsx` 开发入口则快速失败。仅当 `--config` 或 `QWEN_PERSONAL_WORKER_CONFIG` 不同于 `~/.qwen/personal-worker.json` 时附加 `--config <resolvedPath>`，凭据始终只保存在 `0o600` 的 `personal-worker.json` 中。
  - **子命令集合**：
    - `qwen worker service install [--config <path>]` 校验配对配置，并在启动后探测管理器状态。macOS 上该探测为短时有界存活轮询（最多 4 次 `launchctl print`、间隔 250 ms，一旦任务已运行或安装被中止即提前退出），因为 launchd 在 `bootstrap` 返回后才异步拉起 `RunAtLoad` 任务；轮询结束后仍未找到（状态 `113`）或未运行的任务报告 `running: false`。探测遵循 `service status` 的规则。若 launchd 明确找不到任务，或 systemd 单元处于 `active (exited)` 且没有主进程 PID，会警告用户服务可能仍在启动或 worker 已退出。查询失败时 `running` 为未知。
    - `qwen worker service uninstall`（macOS 执行 `bootout` 后轮询 `launchctl print`（最长 3 秒）且仅将状态 `113`/未找到视为已卸载（瞬态错误继续轮询），确认任务真正离开 launchd 域后再删除 plist，超时则保留 plist 并明确报错；Linux 仅在 `disable --now` 成功或 `systemctl --user show --property=LoadState,ActiveState` 明确确认 `not-found`/`inactive`/`failed` 时删除 unit 并校验 `daemon-reload`；保留 `personal-worker.json`）
    - `qwen worker service status [--config <path>]`（输出结构化 JSON，完整保留含空格的 launchd 状态、PID、日志路径或命令以及不含凭据的 Worker 配置摘要）
    - `qwen worker service restart`（macOS 使用 `launchctl kickstart -k` 并在未加载时回退 `bootstrap`；Linux 使用 `systemctl --user restart`）
    - `qwen worker service logs [--lines|-n <count>] [--follow|-f]`（macOS 读取 `~/.qwen/logs/personal-worker.{out,err}.log` 尾部有界 2 MiB 窗口或以 `tail -n <N> -f -- ...` 跟踪；Linux 调用 `journalctl --user` 并设置 32 MiB `maxBuffer`，覆盖最大 10,000 行参数范围）
    - 服务命令只在 `/usr/bin` 和 `/bin` 中查找 Linux 上的 `systemctl` 和 `journalctl`，以及 macOS 上跟踪日志所用的 `tail`。若工具只安装在自定义 PATH 中，CLI 会报告无法找到该命令。
  - **`connect --install-service`**：与 `--start` 互斥；在消费一次性注册令牌前预先校验当前平台是否支持后台服务以及 CLI 入口是否可安装，配对完成后直接安装并启动后台服务。异步执行管理器命令，让 CLI 在安装期间也能处理信号。若安装期间收到中止信号，则不打印成功摘要并将 `process.exitCode` 设为 `sig.exitCode()`（SIGINT 为 130，SIGTERM 为 143）；若安装失败与中止信号竞争，仍会打印说明凭据已保存以及 `qwen worker service install` 修复命令的诊断信息。若配对成功而非中止场景下安装失败，错误信息明确告知凭据已写入配置，并指引修复原因后执行 `qwen worker service install`。
  - **不支持的平台**：非 macOS / Linux 平台明确报错并提示改用系统服务管理器运行 `qwen worker start`。

### 3. Web Shell 回环 SSH 反向隧道指引与 `--token-stdin`

- **`buildLoopbackReverseTunnelCommand(gatewayUrl)`（`packages/web-shell/client/components/managed/compute-nodes/worker-gateway-client.ts`）**：
  - 识别回环网关地址（`127.0.0.0/8`、`localhost`、`::1`、`[::1]`）及有效端口（显式端口或 `http:`/`https:` 默认端口 80/443），生成 `ssh -N -o ExitOnForwardFailure=yes -R "<bindHost>:<port>:<bindHost>:<port>" user@remote-host`（`localhost` 映射为 `127.0.0.1`，IPv6 回环使用 `[::1]`）；非回环或无效 URL 返回 `null`。
- **同源 `managed-local` 网关端口发现（`client.getGatewayPublicUrl`）**：
  - 当 `WorkerPairingDialog` 在同源 daemon 客户端下打开（例如 `DaemonStatusDialog` 传入 daemon 地址 `http://127.0.0.1:4170`）时，尽力查询 `/managed/local/ops/status` 解析真实 Worker Gateway `publicUrl`（如 `http://127.0.0.1:8780`），在用户未手动编辑网关地址前自动更新，确保第一步、第二步和设备码标签页全部展示真实网关端口。
- **`buildWorkerEnrollCommand(enrollmentToken, gatewayOrigin, root)`**：
  - 复用 `hasEnrollControlChars` 拒绝空令牌及控制字符（含孤立 UTF-16 代理项 `0xd800..0xdfff`）。
  - **POSIX**：生成 `printf '%s' '<escapedToken>' | qwen worker connect --server <server> --root <root> --token-stdin --start`，避免一次性令牌暴露在 `qwen` 进程参数列表中。
  - **Windows**：采用严格白名单 fail-closed 策略，仅允许 ASCII `[A-Za-z0-9_.-]+` 令牌（拒绝 PowerShell Unicode 弯引号 `U+2018`–`U+201B` 及 `cmd.exe`/PowerShell 元字符）。对字母/下划线开头且非 `on`/`off` 的安全令牌生成兼容 `cmd.exe` 与 PowerShell 的 `echo <token> | qwen ... --token-stdin --start`；对数字/点/连字符开头或 `on`/`off` 的安全 ASCII 令牌生成同样兼容 `cmd.exe` 与 PowerShell 的 `powershell -NoProfile -Command "'<token>'" | qwen ... --token-stdin --start`，并继续保留 `--server` 与 `--root` 的 MSVC 双引号转义及 `hasWindowsEnrollShellSpecials` 校验。
- **`WorkerPairingDialog.tsx` 与 `compute-nodes-messages.ts`**：
  - 当检测到回环网关地址时，在第一步设置表单、第二步一键命令区域及设备码配对标签页展示响应式双语（`en` / `zh-CN`）SSH 反向隧道提示块与独立复制按钮（`Copy SSH command` / `复制 SSH 命令`）；切换为非回环 HTTPS 地址时立即隐藏。
  - 在进入第二步前预先校验实际生效的预检网关地址（区分 `serverEdited` 与自动发现的网关地址）与 `buildWorkerEnrollCommand`（同时在渲染期做异常保护），防止异常网关响应在渲染期抛出未捕获异常。`buildWorkerEnrollCommand` 抛出带 `WorkerEnrollCommandError` 类型的错误并区分 `'arguments'`（origin/root 含控制字符，或 Windows origin/root 含 Shell 特殊字符——映射为本地化的 `invalidSettings`）与 `'token'`（空令牌/含控制字符令牌或 Windows 令牌字符集不受支持——映射为 `invalidEnrollmentToken`），避免参数问题误导用户重新生成有效的一次性令牌。

## 关键设计决策与权衡

- **`roots add`/`remove` 默认不自动重启服务**：盲目重启正在运行的 Personal Worker 可能中断活跃的远端会话，因此默认只输出精准重启指引，同时提供显式 `--restart` 与 `qwen worker service restart`。
- **macOS 独立日志文件 vs Linux `journald`**：`launchd` 原生重定向到文件（`~/.qwen/logs/`），而 `systemd --user` 通过 `journald` 原生提供日志轮转与时间戳，避免无界增长。
- **服务定义中不导出完整 `process.env`**：导出当前 Shell 的全部环境变量可能将 API Key 等敏感变量写入服务文件；仅写入净化后的 `PATH` 即可保证最小服务环境下找到 `node`/`git` 且不泄露任何密钥。

## 约束与风险

- **macOS 日志**：`launchd` 在任务运行期间不自动轮换日志。安装和重启时跳过链接文件，发现日志在裁剪时增长则不截短文件；保留的尾部先以偏移 0 写入、再就地截短，确保已附着的 `tail -f` 读者不会看到尾部重放。若裁剪或关闭日志文件失败，警告会指明失败的操作和文件路径，服务继续启动。长期运行的 worker 仍需运维人员配置轮换。非 follow 读取每个文件上限为 2 MiB，且因窗口截断无法给足请求行数时会给出提示。

- **Linux 无头环境**：未开启 `loginctl enable-linger` 时，`systemd --user` 会在用户退出登录后停止用户服务；`service install` 会明确提示该命令。
- **CLI 入口路径变更**：服务定义优先使用稳定的 `QWEN_CODE_CLI` 启动器（可在托管 npm 版本清理后继续生效）或在 `isCompiledBun()` 场景下直接使用独立编译的 Bun 二进制，仅在解释执行的 Node 环境下回退记录 `[nodeExecPath, cliEntry]`；若迁移 Node 或 Qwen Code 安装位置，重新执行 `qwen worker service install` 即可刷新。
- **Shell 历史记录**：`printf '%s' '...' | qwen ... --token-stdin` 保持一键复制易用性的同时将令牌移出进程 `argv`（`ps`）；配合一次性短有效期令牌，残留历史风险极低。

## 验证计划

1. **策略与根目录单测（`packages/cli/src/worker/personal-worker-policy.test.ts`）**：覆盖 `~/.qwen` 拒绝、`requireAbsolute`、原子 `0o600` 写入、符号链接规范化、已删除目录移除、`allowedRoots` 非空不变量及凭据保留。
2. **后台服务单测（`packages/cli/src/worker/personal-worker-service.test.ts` 与 `personal-worker-service-guards.test.ts`）**：使用 Mock 命令执行器与临时目录（不改动宿主机真实 `launchd`/`systemd`）覆盖 XML/INI 转义、控制字符拦截、零凭据约束、`PATH` 构造、macOS `bootout` 等待 + `bootstrap` 竞态重试与回滚、Linux `daemon-reload`/`enable`/`restart`/回滚、配置锁、安装和状态查询的探测一致性、`restart` 回退、日志按字节裁剪与实时跟踪（含「偏移 0 写入尾部先于截短」的操作顺序见证及关闭句柄失败时警告并继续）、启动后存活轮询（延迟拉起报告运行中、持续退出/未找到报告未运行）、日志目录权限尽力收紧、不可读定义的归属识别（Mock `EACCES` 与服务路径为目录的真实 `EISDIR`）及不支持平台报错。
3. **CLI 路由单测（`packages/cli/src/commands/worker-ergonomics.test.ts` 与 `worker-ergonomics-signals.test.ts`）**：覆盖 `worker roots`、`worker service` 及 `worker connect --install-service`（含与 `--start` 互斥及无凭据泄露）的 yargs 参数解析与输出、不可读定义及同一配置不同软链写法时的断开拒绝，以及在缓慢的真实管理器命令执行期间投递真实 SIGINT/SIGTERM（退出码 130/143、不打印安装摘要），钉死管理器命令的异步执行机制。
4. **Web Shell 单测与组件测试（`worker-gateway-client.test.ts`、`WorkerPairingDialog.ergonomics.test.tsx`、`RemoteComputeNodesCard.test.tsx`、`managed-local-ops-dialog-integration.test.tsx`）**：覆盖 `--token-stdin` 命令生成（POSIX + Windows + MSVC 解析）、回环 SSH 反向隧道提示的显隐与复制、中英文文案及窄屏换行样式。
5. **仓库级检查**：执行 `npm run build`、`npm run typecheck`、`npm run format`、`npm run lint`。

## 验收标准

- `qwen worker roots list|add|remove` 以 `0o600` 原子管理 `personal-worker.json` 中的 `allowedRoots`，拒绝不安全/相对/非目录路径，不允许清空 `allowedRoots`，且绝不输出 `deviceToken`。
- `qwen worker service install|uninstall|status|restart|logs` 与 `qwen worker connect --install-service` 在 macOS（`launchd`）和 Linux（`systemd --user`）下工作可靠，服务文件不含任何凭据，不支持平台给出清晰报错。
- `WorkerPairingDialog` 在回环网关场景下提供准确的 SSH 反向隧道命令指引，并默认生成使用 `--token-stdin` 的安全注册命令。
- 所有目标单元测试、构建、类型检查、格式化与静态检查全部通过。
