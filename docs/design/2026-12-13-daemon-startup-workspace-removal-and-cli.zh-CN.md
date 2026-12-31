# Daemon 启动工作区运行时移除、UI 禁用原因提示与 CLI 管理命令

[English](2026-12-13-daemon-startup-workspace-removal-and-cli.md) | [简体中文](2026-12-13-daemon-startup-workspace-removal-and-cli.zh-CN.md)

- **日期：** 2026-12-13
- **状态：** 已实现

## 问题背景

尽管 `qwen serve` 已实现运行时移除工作区的能力（`DELETE /workspaces/:workspace`、`workspace_runtime_removal`），但仍有三处面向用户的缺口导致工作区管理显得“支持新增、不支持删除”：

1. **通过 `--workspace` 传入的次级启动工作区被锁定为不可移除（`removable: false`）。** 当 daemon 以多个 `--workspace` 参数启动时——即便相同目录已写入持久化工作区注册文件——所有次级工作区仍返回 `removable: false`，调用 `DELETE /workspaces/:workspace` 会返回 `409 static_workspace_removal_forbidden`。一旦启动参数占满 `maxRegisteredWorkspaces` 上限，运维或用户无法在不重启 daemon、不中断活跃会话的情况下腾出名额。
2. **Web Shell 对不可移除的工作区静默隐藏删除入口。** 侧边栏工作区菜单（`WorkspaceMenu`）和 Workspaces 总览表（`WorkspacesOverviewPanel`）在 `!ws.primary && ws.removable === true` 不成立时直接不渲染移除按钮，用户无从得知为何无法移除，容易误判为功能缺失。
3. **CLI 缺少 `qwen daemon workspace` 子命令。** 用户可以通过 `qwen daemon` 启动、停止、重启和关联 daemon，但无法在命令行中列出、添加或移除运行中 daemon 的工作区，只能手工拼装 HTTP 请求。

## 目标

- 放开所有非 `primary` 的 `--workspace` 启动工作区通过 `DELETE /workspaces/:workspace` 进行运行时移除，完整保留现有的排空（drain）、活跃资源检查、强制移除（`force`）与持久化清理保障。
- 在运行时新增或移除工作区后同步更新 `daemon-<port>.json` 发现记录，使 `qwen daemon restart` 不会复活已移除的启动工作区，也不会把动态新增的工作区固化进 `startupWorkspaces`。
- 在 `/capabilities` 的工作区条目和 `DELETE /workspaces/:workspace` 的响应中增加增量字段 `startup?: boolean`，供 Web Shell 与 CLI 提醒使用外部 `--workspace` 启动脚本的用户。
- 在 Web Shell 侧边栏菜单和 Workspaces 总览表中，对不可移除工作区（如 `primary`）展示带明确原因的禁用态移除入口，而非静默隐藏。
- 新增 `qwen daemon workspace list`、`qwen daemon workspace add <path>` 与 `qwen daemon workspace remove <workspace>` CLI 命令。

## 非目标与范围边界

- 本次不放开运行时移除 `primary` 主工作区，也不做无主工作区 daemon 重构。`WorkspaceRegistry`、持久化分桶路径（`~/.qwen/daemon/workspaces/<primary-sha256>.json`）以及 legacy 无前缀路由仍锚定在唯一 `primary` 运行时上。
- 不自动修改外部启动脚本、systemd unit 或 launchd plist；当被移除的工作区来自 `--workspace` 时，由界面与 CLI 明确提示用户自行同步启动参数。
- 内部 `live-conversation` 运行时根本无法通过 `DELETE /workspaces/:workspace` 寻址：`resolveManagedRuntime` 丢弃内部运行时、路径选择器也会跳过，因此 DELETE 返回 `400 workspace_mismatch`。保留的 `removable !== true` 守卫使调用方构造的 `removable: false` 运行时仍停在 `409 static_workspace_removal_forbidden`。

## 方案设计

### 1. 后端与发现记录同步

- **将 `startup` 来源属性与 `removable` 策略解耦：**
  - 在 `WorkspaceRuntime` 与 `WorkspaceEntry` 均新增 `readonly startup?: boolean`（`packages/cli/src/serve/workspace-registry.ts`）；信任策略热重载由 `workspace-trust-reconciler` 经 `activateReplacement` 调用 `buildRuntime`（`startup: entry.startup`）保持透传。
  - 在 `packages/cli/src/serve/run-qwen-serve.ts` 中，显式 `--workspace` 条目初始化为 `startup: true` 且 `removable: index > 0`（主工作区仍为 `removable: false`，次级启动工作区变为 `removable: true`）。仅来自持久化恢复的次级工作区为 `startup: false, removable: true`；内部 `live-conversation` 为 `startup: false, removable: false`。
  - 启动写入发现记录时，`startupWorkspaces` 改为依据 `workspace.startup` 过滤，而不再依据 `!workspace.removable`。
- **运行时同步发现记录：**
  - 在 `packages/cli/src/serve/daemon-discovery.ts` 新增 `updateDaemonDiscoveryWorkspaces`，原子重写 `daemon-<port>.json` 中的 `workspaces` 与 `startupWorkspaces`，并保留其余字段不变。
  - 在 `runtimeAdded`（非内部运行时）时刷新发现记录的 `workspaces`，不把动态工作区写入 `startupWorkspaces`。
  - 在 `completeDrain`（已提交的运行时移除）时从发现记录的 `workspaces` 与 `startupWorkspaces` 中同时移除该目录，确保 `qwen daemon restart` 不会再次回放已移除的启动工作区。
  - 记录成员身份统一经共享辅助函数 `discoveryWorkspaceCwds` 读取，它使用 `listEntries()`（已注册，含 `draining`）而非 `list()`（仅活跃）。另一个工作区排空期间触发的同步不得把它抹掉：持久化才是移除的提交点，提交点之前失败的移除会回滚排空，该工作区仍属已注册。
  - 一旦关闭流程清空 `discoveryRecordPath`（或处于不写发现记录的 `hosted-harness` 模式），绝不重新创建发现文件。
- **增量协议字段：**
  - 在 `CapabilitiesEnvelope.workspaces[]`（`packages/cli/src/serve/routes/capabilities.ts`、`packages/cli/src/serve/types.ts`）和 `DaemonWorkspaceCapability`（`packages/sdk-typescript/src/daemon/workspace-capability.ts`）上新增可选字段 `startup?: boolean`（仅在为 `true` 时输出），并纳入 `/capabilities` 的 ETag 缓存键。
  - 在 `DELETE /workspaces/:workspace` 的 `200` 响应体（`packages/cli/src/serve/routes/workspace-management.ts`）及 `DaemonWorkspaceRemovalResult`（`packages/sdk-typescript/src/daemon/workspace-removal-types.ts`，并由 `packages/sdk-typescript/src/daemon/types.ts` 再导出，使两个公共子路径保持可解析）中新增 `startup?: boolean`（仅在为 `true` 时输出）。
  - `DELETE /workspace-registrations/:id` 的 `restartRequired` 调整为 `active && runtime?.removable === true && !runtime?.startup`，因为仅遗忘持久化记录并不会去掉外部显式传入的 `--workspace` 参数。

### 2. Web Shell UI

- **以明确禁用态替代静默隐藏：**
  - 为 `WorkspaceMenuActions`（`packages/web-shell/client/components/sidebar/WorkspaceMenu.tsx`）新增 `removeDisabledReason?: string`。当缺少 `actions.remove` 但存在 `actions.removeDisabledReason` 时，渲染禁用的“移除工作区”菜单项，并在菜单项内以弱化副文本及 `title` 显示原因（保证移动端触控无 hover 时也清晰可见）。
  - 在 `packages/web-shell/client/components/workspaces/useWorkspaceRemoval.ts` 提供共享辅助函数，保证 `WebShellSidebar.tsx` 不突破 diff 级 TS 文件体积预算，同时在启用 `workspace_runtime_removal` 时为 `primary` 及不可移除行传入 `removeDisabledReason`。
  - 在 `packages/web-shell/client/components/workspaces/WorkspacesOverviewPanel.tsx` 中，当启用 `workspace_runtime_removal` 时，为不可移除行渲染禁用的移除图标按钮，并通过 tooltip 与 `aria-label` 说明不可移除原因；外层 span 同时作为 Popover 触发器（禁用按钮设为 `pointer-events-none`，点按落到 span），触控用户点按即可看到原因文本。
- **移除确认弹窗中的启动项提示：**
  - 在 `packages/web-shell/client/components/workspaces/WorkspaceRemovalDialog.tsx` 中，当 `candidate.startup === true` 时展示提示：移除后会立即卸载且不再由 `qwen daemon restart` 恢复；若外部脚本或服务固定传入了 `--workspace`，重启前请同步更新。
- **已提交移除的告警分级：** 当移除已提交但发现记录写入失败（`discoveryRecordWarning`）时，侧边栏与 Workspaces 总览表经可选 `onWarning` 回调上抛，App 以 `warning` 级 toast 呈现；未注入 `onWarning` 时回退到既有 `onError`，避免把成功操作报成失败。
- **多语言同步：** 在全部 Web Shell 语言包（`en`、`zh-CN`、`zh-TW`、`ru`、`ar`）中同步新增对应文案键。

### 3. CLI `qwen daemon workspace`

- 新增 `packages/cli/src/commands/daemon-workspace.ts` 并在 `packages/cli/src/commands/daemon.ts` 注册至 `daemonCommand`：
  - `qwen daemon workspace list [--port <port>] [--token <token>] [--json]`
  - `qwen daemon workspace add <path> [--port <port>] [--token <token>] [--name <displayName>] [--no-persist] [--json]`
  - `qwen daemon workspace remove <workspace> [--port <port>] [--token <token>] [--force] [--json]`
- 目标 daemon 解析读取 `resolveDaemonDiscoveryDir()`，并在处理 `--port` 之前先过滤本 PID 命名空间中进程已死的记录（须存活**且**启动时间匹配）。来自本进程无法寻址的命名空间的记录会被保留（其存活性无法证明），因此这类过期记录仍需要 `--port`；不存在偏好排序。鉴权令牌优先级为 `--token` > `QWEN_SERVER_TOKEN` > `readDaemonToken`，且环境凭证只发给身份校验通过的 bearer daemon。
- `remove` 同时接受工作区 ID 或本地路径（自动规范化相对路径与符号链接），在遇到 `409 workspace_busy` 时输出活跃资源计数并提示 `--force`，在移除 `startup: true` 工作区时向 stderr 输出 `--workspace` 启动参数同步提醒（走 stderr，因此 `--json` 调用方同样收到），并在响应带 `discoveryRecordWarning` 时输出告警。裸名称若指向已存在的本地目录，则按路径解析，因此在父目录执行 `qwen daemon workspace remove my-repo` 与 `./my-repo` 等效；裸名称若无对应目录（或指向文件）则仍按工作区 ID 处理。

## 设计决策与理由

- **保留路由层 `if (runtime.removable !== true)` 守卫：** 不直接删掉路由守卫，而是在 `run-qwen-serve.ts` 将次级启动项设为 `removable: true`，既释放 `--workspace` 次级项，又继续保护 `live-conversation` 和嵌入式显式只读运行时。
- **同步 `daemon-<port>.json` 而非引入 tombstone 文件：** 直接维护运行中发现记录的 `startupWorkspaces`，零新增持久化格式即可保证 `qwen daemon restart` 语义一致；外部启动脚本则通过显式提示由操作者掌控，不暗中覆盖命令行参数。
- **禁用菜单项内联显示原因：** 移动端 Web Shell 无法触发桌面 hover tooltip，将禁用原因直接呈现在禁用项内部可同时兼顾桌面端与移动端可读性。

## 约束与风险

- **文件体积门禁：** 仓库的 TS 门禁已改为 diff 级——超过 5,000 行的生产文件在单个 PR 内最多净增 +30 行。本 head 实测 `run-qwen-serve.ts` 为 11,968 行、净增 +21，`WebShellSidebar.tsx` 为 11,358 行、净增 2，前者才是紧张的一侧。新增逻辑拆分到 `daemon-discovery.ts`、`daemon-identity.ts`、`useWorkspaceRemoval.ts`、`workspaceOverviewModel.ts` 与 `daemon-workspace.ts`。
- **外部进程管理器重启：** 若用户通过 systemd 或固定脚本持续传入 `--workspace <已移除路径>`，下次经外部管理器重启仍会重新注册该工作区；Web Shell 确认弹窗与 CLI stderr 均对此给出明确提示。

## 验证计划与验收标准

- **后端单元与集成测试：**
  - 次级 `--workspace` 启动项在 `/capabilities` 返回 `removable: true, startup: true`，且启动时出现在 `daemon-<port>.json` 的 `startupWorkspaces` 中。
  - `DELETE /workspaces/:workspace` 可移除次级启动项（返回 `200` 且含 `startup: true`），同步清理重叠的持久化注册，并更新 `daemon-<port>.json` 从 `workspaces` 与 `startupWorkspaces` 中同时移除。
  - `primary` 仍返回 `removable: false, startup: true`，调用 `DELETE` 返回 `409 primary_workspace_removal_forbidden`。
  - 动态新增工作区仅更新 `daemon-<port>.json` 的 `workspaces`，不加入 `startupWorkspaces`。
  - 信任热重载保留 `startup: true`。
  - 提交点之后发现记录写入失败（重试一次仍失败）时，移除响应带 `discoveryRecordWarning: true`；写入成功则不带该字段。
  - 已提交移除的重试收敛（例如快照历史写入失败返回 500 后的重试）在首次 drain 报告发现记录写失败时仍返回 `discoveryRecordWarning: true`。
  - 另一工作区处于 `draining` 时新增工作区触发同步，该工作区仍保留在 `workspaces` 中；且当移除在持久化提交点之前失败并回滚后，它依然存在于记录中。
- **Web Shell 单元测试：**
  - 启用 `workspace_runtime_removal` 时，侧边栏 `WorkspaceMenu` 对 `primary`（及不可移除项）渲染带原因的禁用态移除项；未启用该能力时隐藏。
  - `WorkspacesOverviewPanel` 在启用 `workspace_runtime_removal` 时对 `primary` 与不可移除行渲染带无障碍原因提示的禁用移除按钮。
  - `WorkspaceRemovalDialog` 在 `candidate.startup === true` 时展示启动参数提示，否则不展示。
- **CLI 单元测试：**
  - 覆盖 `qwen daemon workspace list / add / remove`（含 `--json`、`--force`、`--no-persist`、`--name`、busy 409 提示、startup 提醒、过期发现记录过滤与令牌优先级），以及裸目录名解析并配未知名称与裸文件两条负向控制。
- **仓库门禁：** `npm run build`、`npm run typecheck`、`ts-file-size-ratchet`、`check-test-file-size`、定向 Vitest 套件、ESLint 与 Prettier 全部通过。
