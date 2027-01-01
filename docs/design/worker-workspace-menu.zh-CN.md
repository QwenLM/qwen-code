# 个人 Worker 工作区操作

[English](worker-workspace-menu.md) | [简体中文](worker-workspace-menu.zh-CN.md)

## 问题与决策

空远程工作区缺少管理菜单，会话 Git 发现无法读取外部存储。在 `ManagedWorkspaceNavigation` 保留新建任务，增加可访问菜单，提供绑定路径、复制、重命名和确认移除。无会话也能看到分支与变更文件数、打开只读 Diff。不可用时说明原因，不显示为干净工作树。

## 边界

通过 `worker-gateway-client`、已认证的 managed-local 代理、Gateway 和所属 Worker 处理。租户、操作者和绑定由服务端解析。仅在绑定根目录进行有界状态与差异读取，不回退本机。以 Java 工作区可见性和所有权为准。名称跨客户端持久化。拒绝不安全的移除，保留历史，绝不删除远程文件。不涉及 Git 写入或部署。

## 兼容与恢复

先部署 Gateway、Java 和代理，再更新界面。代理在每个工作区操作（`/git` 与 `/manage`）上检查 `X-Qwen-Workspace-Management` 并在调用 Java 前向旧 Gateway 返回 `501`，并在变更请求上转发绑定修订号。Worker Git 读取使用本地 10 秒预算，不把跨机器绝对时间戳 `expiresAt` 与本地时钟比较；跨机器超时由 Gateway relay 定时器负责。两端不共享事务。当存储仍存在未 `RELEASED` 的运行时绑定或占用的 slot 时，移除会拒绝（`409`）。`workspace` 隔离（`isolationClass: 'workspace'`）的外部工作区使用共享绑定：它不会因空闲被回收，只随存储 fence 退役，而同步移除不做这一步；这类工作区在运维释放绑定前无法移除。默认 `session` 隔离的会话关闭后不受影响。两个存储也不会跨存储回收孤儿：若 Gateway 存储整体丢失或回滚到绑定之前，Java 仍会列出该 ACTIVE 外部工作区，但本地绑定已不存在，菜单不再出现，通用托管移除又拒绝外部存储 ID；这类记录需要运维清理。若 Java 已移除工作区而 Gateway 同步中断，用户显式重新添加同一目录时会补完移除并重试一次；当重加请求失败且存在这种残留绑定时，代理也会通过 Gateway 的离线墓碑删除清理该残留。列表查询保持只读。重命名失败时可按目标名称重试。移除会停用旧 ID。重新添加同一目录时保留物理标识，递增注册修订号并派生新工作区 ID。旧引用不能修改新绑定，原会话历史也不会挂到新工作区。首次注册沿用原 ID 格式。不要通过移除旧绑定来启用 Git：升级 Worker 后，在添加工作区中再次选择原目录以记录目录身份。可见行共享两个状态读取名额，个人 Worker 工作区会跳过托管 Git 能力探测。`workspace/git/1` 单次最多返回 256 KiB，仅支持绑定根目录拥有独立 `.git` 目录的检出，支持 files 与 reftable 两种引用后端及 sha1/sha256 对象格式。状态统计通过流式计数 NUL 分隔符（`ls-files --others`）在独立的 32 MiB 流上限内统计未跟踪文件，因此未跟踪文件很多的目录也能给出准确计数；已跟踪文件的 porcelain 原文使用独立的 16 MiB 内部读取预算，而序列化响应仍限制在 256 KiB 内。只读 Diff 在响应预算内最多预览 128 个未跟踪文件，并对未进入预览的其余条目在末尾附上省略数量说明（包括超出 128 个预览名额的条目、嵌套仓库等目录项、git 无法安全表示的文件名、未跟踪的符号链接与硬链接、超出剩余预算的文件，以及非 UTF-8 文本内容；这些条目都不会被打开）。已跟踪文件的硬链接、不安全的索引路径，或已跟踪补丁超出 256 KiB 响应预算时，仍返回 409 拒绝整份预览，不会被静默省略。读取时直接校验关键 `.git` 元数据而不遍历松散对象，并通过私有临时 git-dir 覆盖层执行 `status`、`diff` 和未跟踪列举使扫描后替换 `.git/config` 或注入工作区 filter 属性都无法触发 clean/smudge filter 执行。覆盖层的 Worker 自有 `config` 只携带 5 个比较参数白名单（`filemode`、`symlinks`、`ignorecase`、`precomposeunicode`、`autocrlf`），`info/attributes` 在保留仓库原有规则后追加 `* -filter`（以最高优先级清空 `filter` 同时保留仓库 `-diff` 渲染提示；外部 diff/textconv 命令保持禁用且从不读取 `diff.*` 配置）。屏蔽 `core.hooksPath`，并在严格离线模式下支持 partial clone（`GIT_NO_LAZY_FETCH=1` 且禁用远程协议），同时继续拒绝外部执行或路径逃逸配置、符号链接和 alternates。Gateway 的存储注册与 materialize 都使用按绑定身份派生的服务端幂等键（`pw-storage-...` 与 `pw-workspace-...`），因此部分失败后的重试或重加无论使用何种客户端 key 都能收敛。当 `pw-workspace-<32位十六进制>` materialize 回放携带了变化的显示名时，Java 仅在其他摘要输入与原 receipt 完全一致且调用方仍是 ACTIVE 工作区 OWNER 时接受，且回放绝不改写 `display_name`，而是返回 `ma_workspace` 当前的显示名（包含显式重命名结果），Gateway 写入新本地行时也使用该返回值，使迟到的重试收敛到最新名称而不回滚改名。普通键与非匹配键格式保持严格的 `idempotency_conflict` 语义。Gateway 对旧绑定补登 `markerId` 在单个 SQLite 事务内完成，保留并发改名结果，并对已移除绑定返回 `409 workspace_changed` 拒绝复活。Worker 在运行 `status` 或 `diff` 前还会用 `ls-files --cached -z` 校验全部已缓存索引路径符合工作区相对路径规则，防止伪造的 `..` 索引项越界读取仓库外文件；`HEAD` 与 `info/attributes` 也通过禁止跟随符号链接的文件句柄读取。该校验沿用受限的输出上限，索引清单超过上限时会直接失败而不会跳过校验。对 Java 侧已移除的工作区执行移除时，即使 Gateway 行已不存在也幂等返回 `200`。

登记时，即使旧客户端的键已丢失，Java 也能在身份字段全部一致的前提下恢复任意注册修订版已提交的存储并为确定性键补记回执；若该存储已物化，则幂等收敛到既有工作区。Java 在租户锁内核对提供方、物理键、修订号、别名、路径、隔离模式、所有者和恢复设置，全部匹配后才为稳定的 Worker 键记录回执。Shell 支持能力单独同步，恢复时保持不变。若有不匹配，Java 返回 409。直连 Java 的 Gateway 会在保存本地绑定前停止。代理对所有修订号都使用与 Gateway 相同的存储登记键和工作区创建键。仅当修订号大于 1 且 Java 明确返回 `alias_conflict` 时，代理才会保留原登记数据并使用旧版 Serve 的存储键重试一次。代理必须等 Java 确认存储登记后才能创建工作区。创建工作区时，仅在别名和存储身份相同且请求者拥有 OWNER 角色时，才可认领已有的 ACTIVE 工作区。

需要区分已确认移除和普通 404 时，代理会在查询中设置 `includeRemoved`，包括 Gateway 仍保留旧记录时的移除重试。普通查询仍隐藏已移除的工作区。导入和恢复事件刷新选择器并保留草稿。Worker 按解析后的 Git 状态路径检查差异，每次重命名只计一次，普通文件替换父目录时将原先受跟踪的子文件视为已删除。

Worker 的 `diff` 与 Serve 的 `readWorkspaceGit` 都会拒绝链接计数 `nlink !== 1` 的已跟踪普通文件。Serve 在读取后重新检查目标文件，若文件发生变化或不再符合读取条件，则丢弃预览。numstat 行数统计仍可能计入被隐藏路径。两种 Worker 协议都能区分 Git 返回的非 UTF-8 已跟踪文件名。版本 1 将无法按 UTF-8 解码的非 ASCII 字节序列按字节写成小写十六进制的 `~xHH`，文件名中恰好匹配转义格式的波浪号写成 `~x7e`。客户端将返回的路径原样传给 `diffFile`。在 POSIX 系统上，预览这类字节路径需要 `xargs -0` 将原始参数传给 Git。Worker 仍要求分支名、日志与补丁正文使用 UTF-8。绑定会记录所绑定目录的身份（`markerId`，由设备号、inode 与创建时间派生）；若远端目录被重建导致身份变化，Gateway 会以 `409 workspace_changed` 拒绝静默重绑，Git 读取也会报失败，此时移除该工作区并重新添加同一目录即可记录新身份。

Serve 拒绝读取符号链接形式的 `config` 或 `info/attributes`，也拒绝读取超过 256 KiB 的 `info/attributes`。Serve 的 `readWorkspaceGit` 在预检后所有 git 命令均通过私有临时 git-dir 覆盖层执行，其 `config` 与 `config.worktree` 来自单次禁止跟随读取的副本并对覆盖层副本做键扫描，`info/attributes` 追加 `* -filter`，且覆盖层命令将 `GIT_COMMON_DIR` 指向覆盖层；链接工作区保留 `commondir` 与 `reftable` 链接，因此普通仓库与链接工作区在预检后替换实时 `.git/config` 都无法加载 filter 驱动。

共享的 Java EXTERNAL Git 路径使用 Worker Git 协议版本 1；Serve 管理的工作区菜单端点则通过一个按「缺少 `protocolVersion`」分派的独立 legacy Worker 处理器保留原有请求形状，使通用托管 Git 读取与工作区菜单同时可用。

仅在移除成功且未查看会话时清除对应的选中项，列表缺项也可能由分页导致。临时 Git 配置通过 Git 规范化布尔比较参数，并保留特殊的 `core.autocrlf=input` 模式。

## 验收

测试空行、键盘、窄屏、复制、取消、刷新、错误和离线节点；用临时 Git 仓库验证变更，拒绝跨用户访问与忙碌工作区移除。检查旧服务兼容性与本地操作不变。
