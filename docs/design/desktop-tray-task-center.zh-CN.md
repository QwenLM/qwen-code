# Desktop 系统托盘实时任务中心与生命周期保护闸门

[English](desktop-tray-task-center.md) | [简体中文](desktop-tray-task-center.zh-CN.md)

## 目标

将 Qwen Code Desktop 升级为常驻菜单栏 / 系统托盘的实时任务中心：随时可见本地 bundled `qwen serve` daemon 运行态与活跃任务数，支持从托盘直接一键定位到任意活跃或最近会话，并在自动更新、应用退出及手动重启/停止 daemon 时对进行中的任务提供保护确认与优雅停机。

## 非目标

- 在现有只读路由已能提供完整信号的前提下，不新增 daemon HTTP 接口，也不修改 `packages/cli/src/serve/daemon-status-health.ts`。
- 不额外构建自定义 WebView 托盘弹窗，沿用操作系统原生托盘菜单，保持低内存占用与跨平台一致性。
- 托盘任务中心仅面向 Desktop 自身托管的本地 bundled `qwen serve` daemon，不覆盖远端 daemon。

## 架构设计

### 1. 复用现有只读 Daemon 接口

Desktop Rust 壳体复用现有本地回环地址与 Bearer Token（`Authorization: Bearer <token>`）读取状态：

- `GET /health?deep=true`：读取 daemon 就绪态、`activePrompts`、`activeWork`、`pendingPermissions`、`sessions` 与 `channelAlive`。
- `POST /sessions/catalog`（请求体 `{"workspaces":"all","options":{"sortBy":"recencyAt","archiveState":"active","size":20}}`）：跨全部已注册工作区读取活跃及最近更新会话，获取 `sessionId`、`workspaceCwd`、`displayName`、`hasActivePrompt`、`pendingPromptCount`、`hasRunningBackgroundTasks`、`activeWorkState`、`isWaitingForPermission`、`isWaitingForUserQuestion`、`hasTurnError` 与活跃时间戳。

无需改动 CLI 服务端代码。

### 2. 系统托盘 / 菜单栏（`packages/desktop/src-tauri/src/tray.rs`）

在 `Cargo.toml` 中为 `tauri` 启用 `tray-icon` feature，并在 `setup_app` 阶段使用应用内嵌图标初始化系统托盘。若运行环境不支持系统托盘（如无指示器宿主的 headless Linux），记录错误并优雅降级，不阻断主窗口启动。

#### 运行态展示

- **运行中 · 有活跃任务**：菜单头 `Daemon: Running · N active task(s)`，tooltip `Qwen Code — Running · N active task(s)`，macOS 菜单栏标题显示 `N`。
- **运行中 · 空闲**：菜单头 `Daemon: Idle`，tooltip `Qwen Code — Idle`，macOS 菜单栏标题置空。
- **启动中**：菜单头 `Daemon: Starting…`，tooltip `Qwen Code — Starting daemon…`，macOS 菜单栏标题显示 `…`。
- **已停止**：菜单头 `Daemon: Stopped`，tooltip `Qwen Code — Daemon stopped`，macOS 菜单栏标题置空。

#### 动态菜单结构

1. 禁用状态头（`Daemon: …`）。
2. 分隔线。
3. **Active Tasks** 分组（存在活跃会话时显示，最多 5 条；超出时追加禁用提示 `… and M more active`）。每条带精简状态前缀（`◆` 等待权限/用户输入，`●` 运行中的回合、后台任务或带 `(unknown)` 后缀的未知活跃状态），标题按 44 个 Unicode 字符安全截断；存在多个工作区时在末尾标注工作区目录名。`activeWorkState: "unknown"` 按活跃处理（fail closed），避免被误列为已完成最近会话。动态菜单文案将 `&` 转义为 `&&`，避免原生菜单层把单个 `&` 当作助记符吞掉。
4. **Recent Sessions** 分组（最多 5 条最近完成/失败的非活跃会话，失败会话带 `✕`，已完成会话带 `✓`）。
5. 快捷控制项：
   - `Open Qwen Code`：取消最小化、显示并聚焦主窗口。
   - `New Session`：聚焦主窗口并触发新建会话（daemon 未运行时禁用）。
   - 本地 Daemon 控制：运行中/启动中显示 `Restart Local Daemon` 与 `Stop Local Daemon`；已停止时显示 `Start Local Daemon`。
   - 更新控制：检测到新版本时显示 `Restart and Update to v<version>…`，否则显示 `Check for Updates…`。
   - `Quit Qwen Code`：统一进入退出保护闸门。

#### 轮询、去重与点击跳转

- 后台轮询线程每 5 秒刷新一次，并在 daemon 状态变更或更新检查完成后通过条件变量即时唤醒刷新。
- 每次刷新构建不可变 `TraySnapshot` 并做 `PartialEq` 比较，仅在内容确实变化时调用 `set_menu` / `set_tooltip` / `set_title`，避免无谓菜单重建与界面闪烁。仅在 `set_menu` 成功后提交 target 映射；会话菜单项 ID 内嵌会话 ID 而非列表下标，避免旧菜单事件在刷新后解析到错误会话。
- 点击任意会话项先聚焦主窗口：若主窗口已处于本地 daemon Web Shell 同源页面，则直接通过 `eval` 派发 `window.dispatchEvent(new CustomEvent('qwen:open-session', { detail: { sessionId, workspaceCwd } }))`（复用 `packages/web-shell/client/App.tsx` 既有监听器）实现无刷新跳转；若主窗口仍在 bootstrap 页面，则导航至 `/session/<encodedId>?workspace=<encodedWorkspaceId>#token=<token>`。
- 点击 `New Session` 聚焦主窗口后，若已在 Web Shell 则派发 `window.dispatchEvent(new CustomEvent('qwen:new-session'))`（在 `App.tsx` 中新增最小监听调用 `createNewSession({ kind: 'inherit', leaveLive: true })`）；否则导航回 Web Shell 根路径。
- 平台交互约定：macOS 左键直接展开菜单（`show_menu_on_left_click(true)`）；Windows 左键单击/双击拉起主窗口、右键展开菜单（`show_menu_on_left_click(false)`）；Linux 由系统托盘指示器托管菜单。

### 3. 更新安装与退出保护闸门（`packages/desktop/src-tauri/src/lifecycle_gate.rs` + `runtime.rs`）

#### 活跃任务探测

在中断本地 daemon 前，先发起 2 秒超时的实时探测（`GET /health?deep=true`）；若检测到活跃任务，继续请求 `POST /sessions/catalog` 提取最多 3 条活跃会话标题展示在确认弹窗中。若实时探测失败，优先回退到最近一次未过期的托盘活跃快照提示；若无活跃提示则 fail-open，避免卡死的 daemon 阻塞更新或退出。

#### 优雅停止 Daemon 与 PID 退出确认（`runtime.rs`）

新增 `DesktopRuntime::stop_gracefully`：

- **Unix**：向子进程组发送 `SIGTERM`（`command_group::UnixChildExt::signal`），每 50ms 轮询 `try_wait()` 最长 5 秒；超时升级为 `SIGKILL`（`child.kill()`）+ `wait()`。
- **Windows**：终止进程组 Job Object（`child.kill()`）并等待 completion port 与进程句柄收割（`child.wait()`）。
- **PID 退出轮询确认**：进程收割后再向操作系统轮询确认 PID 已彻底消失（Unix 下 `libc::kill(pid, 0)` 返回 `ESRCH`；Windows 下 `OpenProcess` + `WaitForSingleObject`），最长 2 秒，确保安装器替换文件前已释放全部文件锁。

#### 更新安装保护闸门

将 `install_update` 命令、`check_updates_silently` 静默更新与托盘更新入口统一收口至受 `update_in_progress` 原子锁与共享生命周期动作锁保护的 `confirm_and_install_update`，并与托盘 daemon 启动/重启/停止操作互斥：

1. 探测活跃任务；若存在活跃任务，弹出警告框展示任务数与前 3 个标题（`Install & Restart Anyway` / `Later`）。
2. 用户确认后先执行 `update.download(...)` 完成下载与签名校验，期间保持 daemon 正常运行；网络或验签失败不打断工作。下载完成后再次探测活跃任务；若期间出现新任务且此前未获活跃任务确认，则在提交前再次弹出活跃任务警告。
3. 进入 `update.install(&bytes)` 前原子抢占 `exit_confirmed`（若并发退出已抢占则取消更新），优雅停止 bundled daemon 并轮询确认 PID 退出释放文件锁；若 PID 退出校验未通过则取消更新并恢复 daemon，不在存活进程上继续安装。`exit_confirmed` 置位期间，bootstrap/Web Shell 的启动/重启、Conversations 目录变更及托盘 daemon 操作均被拒绝，用户主动关窗及 Cmd+Q/ExitRequested 会被阻止，直到更新完成或回滚。
4. 若停止或 `update.install` 失败（含阻塞任务 join 失败），重置 `exit_confirmed = false`，向用户报错，并在此前 daemon 处于运行中或启动中时自动重启恢复；若成功则调用 `app.request_restart()`。

#### 退出与关窗保护闸门

由 `exit_confirmed`（已确认或更新重启直接放行）与 `exit_prompt_open`（防重复弹窗）共同保护：

- 覆盖 `RunEvent::ExitRequested`、托盘 `Quit Qwen Code` 以及非 macOS 平台的 `WindowEvent::CloseRequested`（macOS 点红叉仍保留隐藏窗口行为）。
- 探测与原生对话框均在 `spawn_blocking` 中执行，避免阻塞主事件循环导致死锁。
- 若 daemon 未运行或活跃任务数为 0：原子抢占 `exit_confirmed`（若并发更新已抢占则更新提交胜出，应用不退出），保存窗口状态，优雅停止 daemon 后 `app.exit(0)`。
- 若存在活跃任务：弹出三按钮原生警告对话框（`YesNoCancelCustom`）：
  - **Keep Running in Tray**：隐藏主窗口，保留 daemon 在托盘继续运行。
  - **Quit Anyway**：置位 `exit_confirmed = true`，优雅停止 daemon 并退出应用。
  - **Cancel**：取消退出，保持窗口不变。
- 托盘的 `Restart Local Daemon` 与 `Stop Local Daemon` 复用同一活跃任务探测，有活跃任务时弹确认框后才执行停止或重启。

## 验证计划

- Rust 单元测试（`cargo test --manifest-path packages/desktop/src-tauri/Cargo.toml`）：
  - 覆盖活跃任务判定（含 fail-closed 的 `unknown` 状态）、活跃/最近会话分组与 5 条上限截断、overflow 计数、多工作区标识、菜单助记符转义、UTF-8 安全截断、tooltip/title 格式化及安全事件脚本拼装（`tray.rs`）。
  - 覆盖本地回环 Mock HTTP 服务下的活跃任务探测解析、缓存降级、生命周期动作互斥、三按钮结果跨平台解析与告警文案格式化（`lifecycle_gate.rs`）。
  - 覆盖 Unix 下 `SIGTERM` 优雅退出、超时升级强杀与 PID 退出轮询验证（`runtime.rs`）。
- Web Shell 测试（`packages/web-shell`）：TypeScript `typecheck` 及定向 `vitest` 单测验证 `qwen:new-session` 与 `qwen:open-session` 事件行为。
- 需在真实 macOS（菜单栏标题角标、左键展开、Cmd+Q 保护与隐藏常驻）及 Windows（托盘左右键区分、NSIS/MSI 更新前释放文件锁）环境补做跨平台实机/CI 验证。
