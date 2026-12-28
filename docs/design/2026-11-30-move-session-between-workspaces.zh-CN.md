# 在 Workspace 之间移动会话

[English](2026-11-30-move-session-between-workspaces.md) | [简体中文](2026-11-30-move-session-between-workspaces.zh-CN.md)

状态：提议

## 问题

一个 daemon 可以服务多个 workspace，每个会话只属于其中一个。用户在错误的
workspace 里开始了对话，或者工作转移到了另一个仓库时，没有办法把对话带过去。
只能手动把上下文复制到新会话，或者继续在错误的目录里工作。

## 现状

- 每个 workspace 有自己的 runtime（bridge 和 agent 子进程）。会话的 transcript
  和 sidecar 存放在该 workspace 的 project 目录
  `~/.qwen/projects/<sanitized-cwd>/chats/` 下。
- 持久化会话是否属于某个 workspace，由 transcript **首条记录**的 `cwd` 决定
  （`sessionBelongsToCurrentProject`），另有两个兜底：位于该 workspace 下的
  worktree 路径，以及可选的 runtime status 文件中哈希到该 workspace 的
  `workDir`。因此把 transcript 文件复制到另一个 project 目录后，那里既不会列出
  也无法加载它。
- `POST /session/:id/cd` 在会话自己的 runtime 内修改 live 会话的工作目录。
  对非主 workspace，它被限制在该 workspace 根目录内，且从不改变归属或存储。
- `POST /session/:id/worktree-handoff` 在同一 workspace 的不同 checkout 之间
  移动会话，始终在一个 runtime 内。
- 归档（`POST /sessions/archive`）是移动会话文件最接近的先例：仅在空闲时关闭
  live 会话（`requireAgentClose`、`requireIdle`），获取 daemon writer lease，
  并在归档写锁下移动 transcript 和所有 sidecar。
- TUI `/cd <dir>` 命令会迁移当前会话，并把 transcript 和 sidecar 移到新目录的
  project 目录（`Config.relocateWorkingDirectory`）。它不改写首条记录；被移动的
  会话之所以仍能在新目录恢复，是因为交互式 UI 开启了 runtime status 文件，其
  `workDir` 随移动更新。daemon（ACP）会话从不开启该文件，所以只搬文件会让会话在
  新 workspace 中不可见。

## 目标

- 用户可以把空闲会话从 workspace A 移动到 workspace B。移动后，会话只在 B 中
  列出和恢复，工具在 B 的根目录运行，历史、标题、目标、PR 绑定和其他 sidecar
  一并迁移。
- Web Shell 在会话操作菜单中提供「移动到 workspace…」，也支持将侧栏会话拖到
  workspace 标题上。
- daemon 以一个任何客户端都能调用的路由提供该操作。
- TUI 继续使用已能移动会话的 `/cd`，不新增 TUI 命令。

## 非目标

- 移动忙碌的会话：有进行中的 turn、待处理的权限请求、运行中的后台任务、
  side task 或挂接的子会话。
- 移动绑定 worktree 的会话、managed 引擎会话、虚拟 subagent 会话、已归档会话、
  Channel 会话、有定时任务的会话，或内部 / SSH workspace 的会话。Channel 绑定
  和定时任务仍指向源 workspace。
- 在不同 runtime 存储根目录之间移动含已保存网页版本的会话。网页快照在各自的
  runtime 根目录下保存和读取。
- 移动含上传附件的会话。每个 workspace 都有各自的附件存储。
- 跨文件系统迁移。两个 workspace 之间的 transcript 和 sidecar 目录必须支持
  同一文件系统内的 rename。
- 改写历史。早先 turn 中提到的文件路径仍指向 A。引用 A 中文件的 checkpoint、
  rewind 和 file-history 状态不会以可用形式迁移。
- 复制（在 A 中保留原会话）。那是跨 workspace 的 fork，属于另一个功能。

## 设计

### Daemon 路由

`POST /session/:id/move`，请求体 `{ "cwd"?: string, "targetCwd": string }`。

- `cwd` 指明会话所在的 workspace，用法与 `POST /session/:id/load` 完全相同，
  无论会话是否 live；省略时表示主 workspace。会话不在该 workspace 中时返回
  `404`。
- `targetCwd` 必须解析为已注册、活跃、受信任、非内部、非 SSH、且不是源的
  workspace。其他情况一律使用现有错误码（`workspace_mismatch`、
  `untrusted_workspace`、`workspace_runtime_unavailable`）关闭式失败，绝不回落
  到主 workspace。
- 活跃的 Live Voice 会话以 `409 live_session_active` 拒绝，与删除和归档的拒绝
  方式一致。
- 成功时返回所选的 `sessionId` 和目标 `workspaceCwd`。移动多条会话时，
  `movedSessionIds` 列出包含所选会话在内的所有已移动 ID。客户端可以用
  `POST /session/:id/load` 在 B 中重新打开之前选中的子会话。

归属分类：该路由跨越两个 persisted-workspace 作用域。它修改源归属方的存储和
目标 workspace 的存储，持有两个 runtime 的 generation guard，并在每个文件系统
步骤前断言两者仍然开放。

### 步骤

1. 解析源 runtime S，并将目标路径精确匹配到受信任的已注册 runtime T。虚拟
   subagent、内部和 SSH 情况返回 `400 unsupported_action`。移动请求不会启动内部
   runtime。目标与源相同则返回 `400 invalid_target`。
2. 按 `parentSessionId` 遍历源工作区未归档的会话列表和在线会话，找出所选会话
   及其所有下级。上级、同级、已归档及其他工作区的会话保持原位。
   通过归档协调器独占锁定整组 ID，使 load、归档、删除或 handoff 都无法
   交错执行。解析旧会话 id 的实际文件名。关闭 live 会话前，检查会话类型、定时任务、
   Channel 来源、不同 runtime 根目录间的已保存网页版本、源工作区上传的附件、
   跨文件系统存储以及目标端冲突。
3. 用 `{ requireAgentClose: true, requireIdle: true }` 逐个关闭在线会话。
   任一成员忙碌就取消整组移动。即使后续关闭失败，先前关闭的会话仍会向
   客户端发送正常的会话关闭事件。
4. 按固定的 ID 顺序取得 S 的写租约。若下级会话集合发生变化则拒绝移动。
   在定时任务存储的写锁下再次检查绑定，复查附件后只调用一次
   `SessionService.moveSessionsToProject`。
   - 在归档写锁下复查源会话是否可移动及目标端是否冲突。如果目标已有 transcript
     或该会话的 subagent 目录，则在发布前返回
     `409 session_move_conflict`。如果 T 使用独立的 writer lock 目录，则先获取
     T 的 writer lease。
   - 以仅所有者可读写的临时文件写入 T 的 transcript。将首条可读记录的 `cwd` 设为
     T 的根目录，原样复制其余字节，保留源文件的修改时间。用归档和移动共用的身份
     扫描器验证改写后的记录可读。同步文件并检查 lease 和源文件身份后，发布文件且
     保留已存在的目标文件。
   - 发布并同步全部目标记录后再删除源记录，直到最后一条删除成功前，保留
     已删除源文件的临时硬链接。失败时先恢复源文件，再清理对应的目标副本。
     进程崩溃可能留下需要手动处理的重复记录。
   - 之后与归档一样以尽力而为、失败告警的方式，移动归档路径已知的所有 active
     sidecar（PR、goal、prompt ledger、title、branch、artifact summary、
     prompt-time）以及 subagent transcript 目录，丢弃 runtime status 文件，并
     删除 S 中的分组条目（分组和置顶按 workspace 存储，因此会话在 B 中处于未分组
     状态）。
     file-history 备份继续按会话 id 存放在全局目录下。留在源中的有：project 临时目录
     中的后台 shell 输出、截断的工具输出和 checkpoint，以及 workflow 运行记录。
     归档的 sidecar 搬迁函数被泛化为接收源和目标 service，归档与移动共用它。
5. 使两个 runtime 的会话列表失效，并为两个 workspace 发出会话列表变更事件。

transcript 是身份文件：它在从 S 消失之前先写入 T，因此崩溃最坏只会让会话在两处
都可见，绝不会两处都消失。之后的移动会拒绝这种重复（`target_exists`）。

与归档一样，transcript 已经移动之后的失败（sidecar 或分组清理时失去 writer
lease）会对一次已经发生的移动返回错误。客户端无论成败都会刷新两个列表，因此会话
显示在它实际所在的位置。

### 工作区共用会话目录

同级的「星河」和「月海」等目录名经过字符替换后，可能对应同一个项目目录。
沿用该目录即可读取旧会话，无需迁移。两个不同的工作区共用目录时，目标冲突检查
只放行文件名完全匹配的活跃源会话及其子代理目录。已归档的副本和额外的大小写
变体仍会阻止移动。

每个会话只获取一次归档写锁。整组归属、写租约和文件身份校验通过后，逐个推进
归档代次，原子替换会话记录并清除旧运行状态。用临时硬链接保留可能需要恢复的
原文件。任一替换或状态清理失败时，按相反顺序恢复此前的改动，包括旧会话依赖的
运行状态。整组成功后再更新工作目录标记，清除源工作区的分组和置顶记录。其余附属
文件和子代理会话记录留在原处。若进程在两次替换之间崩溃，同组会话可能分散在两个
工作区。

按工作区读取会话时，复用缓存页、游标或快照前都要检查当前归属。移动后只有目标
工作区能读取和继续该会话。移回时，两个工作区的其他会话都应保持原样。

### 恢复中断的移动

以下步骤仅适用于存在两份独立会话记录的情况。如果两个工作区共用会话目录，
请将唯一的活跃会话文件留在原处。

停止 daemon 和所有可能写入这两个 workspace 的 CLI 进程。在各 workspace 的
`<runtime storage>/projects/<project-id>/chats/` 目录中找到 active
`<session-id>.jsonl`。确认移动确实中断、之后两份副本都未被使用，并且两份
transcript 只有首条可读记录的 `cwd` 不同。如果有任何一项无法确认，保留两份
副本以便排查。

仅将目标 transcript 移到会话存储目录之外的私有备份位置。源 transcript 还在，
所以 workspace sidecar 仍归源端，因为移动流程会在 unlink 源 transcript 之后
才迁移这些文件。删除会话可能回收两份副本共享的已保存网页和文件历史，也可能删除
该工作区的附件。

如果 daemon 崩溃，等待 transcript 的归档写锁过期（从最后一次刷新算起 60 秒）。
移动操作会拒绝接管崩溃 daemon 留下的会话写入锁。保持所有写入进程停止，检查两个
存储根目录中的 `<runtime storage>/tmp/session-writer-locks/<session-id>.lock`。
会话 ID 的大小写以 transcript 文件名为准。
只有确认锁中的会话 ID、主机和进程身份对应执行这次移动且已退出的 daemon，才将该
锁文件移入私有备份。归属无法确认时，保留锁和副本以便排查。

重启 daemon，重试原来的移动。确认目标端可以加载会话并读取已保存的网页后，再移除
备份。

### 为什么改写首条记录

另一种做法是写一个 `workDir` 指向 B 的 runtime status 文件，即 TUI 依赖的兜底。
但该文件还带有进程 id，存活检查会把 daemon 的进程 id 当成该会话正在运行的归属
方。改写首条记录的 `cwd` 走的是主归属规则，所有读取方（会话列表、加载、PR 扫描、
用量历史）无需新的 sidecar 就能一致。

### Web Shell

- 会话操作菜单（侧栏行菜单和触屏操作面板）新增「移动到 workspace…」，仅当
  注册了不止一个符合条件的 workspace 时显示。它打开其他受信任、活跃 workspace
  的选择器。
- 用户可以直接把允许移动的侧栏会话拖到另一个 workspace 的标题上。只有有效目标
  会高亮，松开后执行与在选择器中点击目标相同的移动操作。松开在其他会话行上或
  取消拖动时，会话留在原处。移动被拒绝时，选择器会打开并显示错误，用户可以重试。
- 移动和引用的权限互相独立。拖到输入框仍然插入引用，拖动 workspace 标题仍然
  用于排序。两种操作都沿用各自的可用条件。
- 成功后会话从 A 的列表消失并出现在 B 中。如果它是当前打开的会话，Web Shell
  切换到 B 并通过现有的打开会话路径在那里加载它。
- 错误在选择器内显示；忙碌会话显示本地化的「请等它结束」提示，其他拒绝显示
  daemon 给出的原因。行上显示有运行中工作时，该操作处于禁用状态。
- 所有文案走 i18n。

### SDK

`DaemonClient.moveSession(sessionId, { targetCwd, workspaceCwd? })`，其中
`workspaceCwd` 以 `cwd` 发送，返回 `{ sessionId, workspaceCwd, movedSessionIds? }`。
会话使用 ACP 时，该方法仍通过 daemon REST 调用。

## 交付

1. core `moveSessionTo`、daemon 路由、SDK 方法、协议参考和本设计。
2. Web Shell 菜单项和选择器。

## 风险

- 部分失败的移动：上述顺序加上对 T 中文件的清理，使会话在 S 中仍可恢复。在
  最终 rename 和 unlink 之间崩溃会留下一个重复，但它是可见的而不是丢失的。
- 大 transcript：改写首条记录会把整个文件复制一次。移动由用户发起，复制是流式
  的，不会整体缓冲。
- 提示上下文：会话早先的 turn 指向 A。在 B 中加载会按 B 的根目录重建 system
  instruction。在 E2E 运行中（会话首个 turn 在 A 中运行 `pwd`，移动到 B 后加载并
  再次提问），shell 工具在 B 中运行，模型也说出 B 是它的工作目录，因此不额外注入
  提示。若发现模型仍把 A 的上下文当作当前上下文，可以在 B 中的第一个 prompt 注入与
  `/cd` 相同的工作目录变更提示（`addWorkingDirectoryChangedContext`）。

## 验证

- 单元测试（core）：移动成功，首条记录被改写、transcript 其余部分逐字节一致、
  修改时间保留、title sidecar 和 subagent transcript 被迁移；对已归档、绑定
  worktree、目标中已存在以及未知的会话拒绝，且存储不变。不改写首条记录的负向
  对照会让目标列表为空。隔离中断移动留下的目标 transcript，再重试移动，
  可以保留已保存的网页。移动成功或回滚后，延迟启动的 TUI 恢复过程无法重建
  已被移除的 transcript。
- 路由测试（daemon，两个 workspace）：非主 workspace 的会话移动到主 workspace，
  且只请求源 bridge 关闭它；忙碌的 live 会话返回 `session_busy` 且存储不变；源
  自身、未注册目录和不受信任的目标都被拒绝，且不触碰任何 workspace。
- Web Shell：菜单操作以源和目标调用路由，两个列表刷新，打开的会话在目标中重新
  打开，错误在选择器中显示，没有 `session_move_v1` 时隐藏该操作。
- E2E（真实 daemon，两个 workspace）：忙碌拒绝、空闲移动、在 B 中加载并通过
  shell 工具运行 `pwd` 输出 B 的根目录、移回、已归档拒绝。

## 验收标准

- 移动后会话只在 B 中列出和加载，工具调用在 B 的根目录运行。
- 标题、目标、PR 绑定和 prompt 历史在移动后保留。
- 每种拒绝情况都不改变两个 workspace 的存储。
- 拖动折叠的父会话，两个子会话在 B 中仍嵌套显示。已打开的子会话跟随切换。
  任一下级会话忙碌时，整组保留在源工作区。
- Web Shell 可以从操作菜单移动会话，也可以将会话拖到 B 的标题上。若该会话正
  打开，则跟随切换到 B。验证拖到 A 或不符合条件的 workspace 时不发送移动请求。

## 待定问题

- 同一仓库的情况（A 和 B 是同一仓库的不同 checkout）是否保留 PR 绑定？本提议
  保留，因为绑定指向的是仓库而不是目录。
