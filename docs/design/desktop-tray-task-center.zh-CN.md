# Desktop 系统托盘实时任务中心与生命周期保护闸门

[English](desktop-tray-task-center.md) | [简体中文](desktop-tray-task-center.zh-CN.md)

## 目标

将 Qwen Code Desktop 升级为常驻菜单栏 / 系统托盘的实时任务中心：随时可见本地 bundled `qwen serve` daemon 运行态与活跃任务数，支持从托盘直接一键定位到任意活跃或最近会话，并在自动更新、应用退出及手动重启/停止 daemon 时对进行中的任务提供保护确认与优雅停机。

## 非目标

- 在现有只读路由已能提供完整信号的前提下，不新增 daemon HTTP 接口，也不修改 `packages/serve/src/daemon-status-health.ts` 或 `packages/serve/src/routes/health.ts`。
- 不替换 Web Shell 界面，也不额外构建自定义 WebView 托盘弹窗；沿用操作系统原生托盘菜单，保持低内存占用与跨平台一致性。
- 托盘任务中心仅面向 Desktop 自身托管的本地 bundled `qwen serve` daemon，不覆盖远端 daemon。

## 架构设计

### 1. 复用现有只读 Daemon 接口

Desktop Rust 壳体复用现有本地回环地址与 Bearer Token（`Authorization: Bearer <token>`）读取状态：

- `GET /health?deep=true`：读取 daemon 就绪态、`activePrompts`、`activeWork`、`activeWorkReporting`、`activeWorkStaleMs`、`pendingPermissions`、`sessions`、`channelAlive` 以及 `status`/`reason`（包含可读的 HTTP 503 `degraded` 响应体）。
- `POST /sessions/catalog`（请求体 `{"workspaces":"all","options":{"sortBy":"recencyAt","archiveState":"active","size":100}}`）：跨全部已注册工作区读取活跃及最近更新会话，获取 `sessionId`、`workspaceCwd`、`displayName`、`hasActivePrompt`、`pendingPromptCount`、`hasRunningBackgroundTasks`、`activeWorkState`、`isWaitingForPermission`、`isWaitingForUserQuestion`、`hasTurnError` 与活跃时间戳。工作区返回 `nextCursor` 时按工作区游标继续翻页（每工作区最多 5 页 / 500 条），所有分页共享同一个 8 秒 catalog 预算；超过页数上限、工作区 `error`、`liveMergeFailed`、`truncated`，或响应结构缺少必需的 `workspaces` 数组时，标记探测不完整，不再把缺失行静默当作空闲。

无需改动 CLI 服务端代码。

### 2. 系统托盘 / 菜单栏（`packages/desktop/src-tauri/src/tray.rs`）

在 `Cargo.toml` 中为 `tauri` 启用 `tray-icon` feature，并在 `setup_app` 阶段使用应用内嵌图标初始化系统托盘。若运行环境不支持系统托盘（如无指示器宿主的 headless Linux，或 Linux 缺少 `libayatana-appindicator3`/`libappindicator3` 导致加载 panic），会捕获并记录错误后优雅降级，不阻断主窗口启动。

#### 运行态展示

- **运行中 · 有活跃任务**：菜单头 `Daemon: Running · N active task(s)`，tooltip `Qwen Code — Running · N active task(s)`，macOS 菜单栏标题显示 `N`。
- **运行中 · 活跃状态未知**：daemon 有响应，但活跃状态上报处于 degraded/不完整；菜单头 `Daemon: Running · activity unknown`，tooltip `Qwen Code — Running · activity unknown`，macOS 菜单栏标题显示 `?`。New Session 仍可用，并继续展示已知的活跃项/溢出提示。
- **运行中 · 空闲**：菜单头 `Daemon: Idle`，tooltip `Qwen Code — Idle`，macOS 菜单栏标题置空。
- **启动中**：菜单头 `Daemon: Starting…`，tooltip `Qwen Code — Starting daemon…`，macOS 菜单栏标题显示 `…`。
- **已停止**：菜单头 `Daemon: Stopped`，tooltip `Qwen Code — Daemon stopped`，macOS 菜单栏标题置空。若最近一次启动失败，tooltip 显示 `Qwen Code — Stopped (<error>)`，菜单并追加一条禁用的 `tray:status-error` 行（错误文本截断）以便在托盘内追溯原因。经过验证的托盘 Stop 会将主窗口导航到 bootstrap 的 `stopped` 界面（`Local daemon stopped`）并显示可用的 Retry 按钮，Retry 即手动停止后的恢复入口。

#### 动态菜单结构

1. 禁用状态头（`Daemon: …`）。
2. 分隔线。
3. **Active Tasks** 分组（存在活跃会话或活跃计数有溢出时显示，最多 5 条；仅从 health 计数得知活跃数、可见列表为空时也显示 `… and M more active`）。等待权限/用户输入的会话在截断前优先排序，其次是运行中/后台/未知活跃项，再按最近时间排序。每条带精简状态前缀（`◆` 等待权限/用户输入，`●` 运行中的回合、后台任务或带 `(unknown)` 后缀的未知活跃状态），标题按 44 个 Unicode 字符安全截断；存在多个工作区时在末尾标注工作区目录名。`activeWorkState: "unknown"` 与 `"unsupported"` 按活跃/不完整处理（fail closed），避免被误列为带 `✓` 的已完成最近会话；`unsupported` 行带 `(unknown)` 后缀。动态菜单文案将 `&` 转义为 `&&`，避免原生菜单层把单个 `&` 当作助记符吞掉。
4. **Recent Sessions** 分组（最多 5 条最近完成/失败的非活跃会话，失败会话带 `✕`，已完成会话带 `✓`）。
5. 快捷控制项：
   - `Open Qwen Code`：取消最小化、显示并聚焦主窗口。
   - `New Session`：聚焦主窗口并触发新建会话（daemon 未运行时禁用）。
   - 运行或启动中显示 `Restart Local Daemon` 与 `Stop Local Daemon`，已停止时显示 `Start Local Daemon`。执行启动操作时会重新检查当前状态，避免旧菜单或尚未关闭的工作区选择器替换正在运行或启动的 daemon。
   - 更新控制：检测到新版本时显示 `Restart and Update to v<version>…`，否则显示 `Check for Updates…`。未配置更新源的构建点击检查时提示 `Desktop updates are not available in this build.`，而不是声称已是最新版。
   - `Quit Qwen Code`：统一进入退出保护闸门。

#### 轮询、去重与点击跳转

- 后台轮询线程每 5 秒刷新一次，并在 daemon 状态变更或更新检查完成后通过条件变量即时唤醒刷新。已注册 daemon 的 health 探测无法读取时，托盘渲染空的 `RunningUnknown` 快照而不是冻结旧快照；最近一次活跃缓存仅保留至 TTL 过期，确保真正卡死的 daemon 仍能在退出/更新时 fail-open。
- 每次刷新构建不可变 `TraySnapshot` 并做 `PartialEq` 比较，仅在内容确实变化时调用 `set_menu` / `set_tooltip` / `set_title`，避免无谓菜单重建与界面闪烁。在 `set_menu` 前先切换 target 映射，避免新菜单已显示但映射仍过期；若 `set_menu` 失败则恢复旧映射。会话菜单项 ID 内嵌无歧义的 `(分区, 工作区身份, 会话 ID)` 元组（工作区 ID，缺失时回退到 cwd）而非列表下标，避免旧菜单事件在刷新后解析到错误会话或工作区。
- 点击任意会话项先聚焦主窗口：若主窗口已处于本地 daemon Web Shell 同源页面，则直接通过 `eval` 派发 `window.dispatchEvent(new CustomEvent('qwen:open-session', { detail: { sessionId, workspaceCwd } }))`（复用 `packages/web-shell/client/App.tsx` 既有监听器）实现无刷新跳转；若主窗口仍在 bootstrap 页面，则导航至 `/session/<encodedId>?workspace=<encodedWorkspaceId>#token=<token>`。
- 点击 `New Session` 聚焦主窗口后，若已在 Web Shell 则派发 `window.dispatchEvent(new CustomEvent('qwen:new-session'))`（在 `App.tsx` 中新增最小监听调用 `createNewSession({ kind: 'inherit', leaveLive: true })`）；否则导航回 Web Shell 根路径。
- 平台交互约定：macOS 左键直接展开菜单（`show_menu_on_left_click(true)`）；Windows 左键单击/双击拉起主窗口、右键展开菜单（`show_menu_on_left_click(false)`）；Linux 由系统托盘指示器托管菜单。

### 3. 更新安装与退出保护闸门（`packages/desktop/src-tauri/src/lifecycle_gate.rs` + `runtime.rs`）

#### 活跃任务探测（三态：空闲 / 活跃 / 未知）

在中断本地 daemon 前，先发起 2 秒超时的 `GET /health?deep=true` 探测（允许读取 HTTP 503 `degraded` 响应体）；需要时再通过独立的 8 秒 catalog 预算（分页共享）请求 `POST /sessions/catalog`（冷缓存目录扫描会超过 2 秒 health 预算）以获取活跃会话标题。探测结果分为三态：

- **空闲**：`status: "ok"`、`activeWorkReporting` 为 `full`（兼容缺失该字段的旧响应）、计数为 0 且所需 catalog 响应完整。
- **活跃**：health 计数或 catalog 行证明存在活跃工作（包括 `health.activeWork` 为 false 但仅有后台任务的会话行）。
- **未知**：daemon 有响应但 `activeWorkReporting` 为 `partial`/`none`、health 状态为 `degraded`（即使带计数）、catalog 请求失败或响应结构异常、单个工作区成员返回 `error`、翻页达到页数上限后仍有 `nextCursor`，或 catalog 带有 `truncated`/`liveMergeFailed`。此时对话框明确告知“无法核实是否有活跃任务”（有计数时报告“至少 N 个”），托盘渲染活跃状态未知，而不是冻结在旧快照。

若 health 请求本身无法读取（网络/鉴权/超时），回退到最近未过期的托盘活跃提示（含未知提示），否则 fail-open，避免真正卡死的 daemon 阻塞更新或退出。只有确实读到的响应才 fail-closed。

#### 优雅停止 Daemon 与退出观测（`runtime.rs`）

`DesktopRuntime::stop_gracefully` 在更新安装或被守卫的退出前优雅停止 daemon，并返回自身观测结果（`NoChild` / `Exited` / `Unverified`），不再轮询 `command_group` 已经回收的 PID：

- **Unix** 向进程组发送 `SIGTERM`，每 50 毫秒调用一次 `try_wait()`，最多等待 5 秒。超时后发送 `SIGKILL`，继续轮询最多 2 秒。两个阶段都需要确认组长已退出且组内没有存活进程。Linux 检查 `/proc` 中的非僵尸进程，其他 Unix 系统使用 `kill(-pgid, 0)`。
- **Windows** 以挂起状态创建 daemon，将它加入关闭时会终止所有成员的 Job Object，再恢复执行。这样最早启动的工作进程也会加入同一个 Job。即使主进程已经退出，停止时仍会终止整个 Job，最多轮询 `QueryInformationJobObject` 2 秒，直到确认 `ActiveProcesses == 0`。
- 每个子进程通过 `OnceLock` 向所有调用方返回首次停止的结果。如果结果为 `Unverified`，清理逻辑会在唤醒等待方之前设置应用级 `stop_unconfirmed` 标记。即使启动清理已经移除了待启动句柄、停止操作返回 `NoChild`，安装程序也会在停止后再次检查这个标记。
- `stop_runtime_gracefully` 合并 runtime 与 pending 的停止观测（`Unverified` 优先），串行化并发优雅停止，并在启动任务的 spawn/pending 登记及 finalize 阶段共享 `graceful_stop_serial` + `runtime_spawn_serial`，避免 spawn 期间误报 `NoChild`、避免优雅停止进行中又启动新 daemon，也避免旧启动任务覆盖新状态的 origin/导航。它会在释放停止闸门前将 `Unverified` 写入 `stop_unconfirmed`。
- 更新安装、托盘 Stop/Restart 及退出均要求已验证结果；遇到 `Unverified` 时更新取消，托盘 Stop/Restart 弹出错误并拒绝启动第二个 daemon，退出则取消并报错而不是可能遗留仍在运行的 daemon。`mark_stop_unconfirmed` 会置位进程级 `stop_unconfirmed`，在用户检查残留进程并重启应用前拒绝后续托盘/bootstrap/Web Shell 启动及更新安装。标记置位后，所有退出入口（托盘/菜单 Quit、`ExitRequested`、非 macOS 关窗）都会被闸门拦住，并要求用户在明确看到可能残留 daemon 的警告后选择 `Quit Anyway`；随后的已验证停止观测可允许退出，不再永久锁死退出入口。

#### 更新安装保护闸门

将 `install_update` 命令、`check_updates_silently` 静默更新与托盘更新入口统一收口至受 `update_in_progress` 原子锁与共享生命周期动作锁保护的 `confirm_and_install_update`，并与托盘 daemon 启动/重启/停止操作互斥：

1. 在流程开始、提交前及抢占 `exit_confirmed` 后若发现 `stop_unconfirmed` 已置位都拒绝更新（抢占后检查失败会回滚该标记）；否则探测活跃任务，存在活跃任务时弹出警告框展示任务数与前 3 个标题（`Install & Restart Anyway` / `Later`）。
2. 用户确认后先执行 `update.download(...)` 完成下载与签名校验，期间保持 daemon 正常运行；网络或验签失败不打断工作。下载完成后再次探测活跃任务；若期间出现新任务且此前未获活跃任务确认，则在提交前再次弹出活跃任务警告。
3. 进入 `update.install(&bytes)` 前原子抢占 `exit_confirmed`（若并发退出已抢占则取消更新），优雅停止 bundled daemon 并要求停止观测为已验证；若为 `Unverified` 或停止任务本身 join 失败，则取消更新且不自动重启 daemon（标记托盘未确认停止错误，并在重启应用前拒绝后续启动与更新），不在可能存活的进程上继续安装。`exit_confirmed` 置位期间，bootstrap/Web Shell 的启动/重启、Conversations 目录变更及托盘 daemon 操作均被拒绝，用户主动关窗及 Cmd+Q/ExitRequested 会被阻止，直到更新完成或回滚。bootstrap/Web Shell 的启动命令与托盘 daemon 控制共享同一生命周期动作锁。
4. 若 `update.install`（或其阻塞任务）在已验证停止后失败，重置 `exit_confirmed = false`，向用户报错，并在此前 daemon 处于运行中或启动中时自动重启恢复；若成功则调用 `app.request_restart()`。

#### 退出与关窗保护闸门

由 `exit_confirmed`（已确认或更新重启直接放行）与 `exit_prompt_open`（防重复弹窗）共同保护：

- 覆盖 `RunEvent::ExitRequested`、托盘 `Quit Qwen Code`、非 macOS 平台的 `WindowEvent::CloseRequested`（macOS 点红叉仍保留隐藏窗口行为），以及 macOS 自定义应用菜单中的 `Quit Qwen Code`（`CmdOrCtrl+Q`），将原先直接 terminate 的默认 Quit 项改走统一闸门。Dock 退出 / 强制退出属于系统级终止，无法取消，但 `RunEvent::Exit` 仍会执行优雅停止。
- 非 macOS 平台上，`exit_confirmed` 置位后 `CloseRequested` 仍会被阻止，避免优雅停止期间二次关窗提前终止进程；`stop_unconfirmed` 置位期间 `CloseRequested` 与 `ExitRequested` 同样会被阻止并转入统一退出闸门进行显式强制退出确认。
- 若 daemon 未运行但 `stop_unconfirmed` 已置位，闸门弹出两按钮警告（`Quit Anyway` / `Cancel`），既不会直接退出也不会永久拒绝；选择 `Quit Anyway` 后记录用户确认，要求本次停止观测为已验证，再允许退出。
- 探测与原生对话框均在 `spawn_blocking` 中执行，避免阻塞主事件循环导致死锁。
- 若 daemon 未运行或活跃任务数为 0：原子抢占 `exit_confirmed`（若并发更新已抢占则更新提交胜出，应用不退出），保存窗口状态，优雅停止 daemon 后 `app.exit(0)`。
- 若存在活跃任务（或活跃状态未知）：有托盘时弹出三按钮原生警告对话框（`YesNoCancelCustom`）：
  - **Keep Running in Tray**：隐藏主窗口，保留 daemon 在托盘继续运行。
  - **Quit Anyway**：置位 `exit_confirmed = true`，优雅停止 daemon 并退出应用。
  - **Cancel**：取消退出，保持窗口不变。
  - 无托盘（或无法隐藏窗口）时使用同一闸门的两按钮对话框（`Quit Anyway` / `Cancel`）。
- 托盘的 `Restart Local Daemon` 与 `Stop Local Daemon` 复用同一活跃任务探测，有活跃任务时弹确认框后才执行停止或重启；bootstrap/Web Shell 的启动命令通过生命周期动作锁与之互斥。

## 验证计划

- Rust 单元测试（`cargo test --manifest-path packages/desktop/src-tauri/Cargo.toml`）：
  - 覆盖活跃任务判定（含 fail-closed 的 `unknown`/`unsupported` 状态）、活跃/最近会话分组、等待优先排序、5 条上限截断、无可见列表时的 overflow 渲染、多工作区标识、菜单助记符转义、未知运行态、UTF-8 安全截断、tooltip/title 格式化及安全事件脚本拼装（`tray.rs`）。
  - 覆盖本地回环 Mock HTTP 服务下的活跃任务探测解析（200/503 degraded、计数、仅有后台任务行、catalog 成员错误、catalog 缺少 `workspaces` 包络、分页成功与翻页上限 unknown、共享超时预算过期、截断标记、慢 catalog 超出 2 秒 health 预算）、三态降级语义、生命周期动作互斥、提交/失败回滚/退出守卫谓词、三按钮结果跨平台解析、托盘初始化 panic 降级及告警/更新/无更新源文案格式化（`lifecycle_gate.rs`、`main.rs`）。
  - 覆盖 Unix 下 `SIGTERM` 优雅退出、超时升级强杀、leader 退出后进程组成员观测与 `NoChild`/`Exited`/`Unverified` 停止观测（`runtime.rs`）。
  - `packages/desktop/scripts/test-release.js` 覆盖停止页面、重试按钮和静态状态点，并检查工作区选择器取消或报错后能否保留较新的运行状态。
- Web Shell 测试（`packages/web-shell`）：TypeScript `typecheck` 及定向 `vitest` 单测验证 `qwen:new-session` 在无 cwd 草稿、回退到受信任 primary workspace 和 standalone 草稿三种情况下均丢弃 Live 上下文（`leaveLive`），同时覆盖 `qwen:open-session`。
- 需在真实 macOS（菜单栏标题角标、左键展开、Cmd+Q 保护与隐藏常驻）及 Windows（托盘左右键区分、NSIS/MSI 更新前释放文件锁）环境补做跨平台实机/CI 验证。
