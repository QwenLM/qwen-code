# 备份与灾难恢复

[English](./backup-recovery.md) | [简体中文](./backup-recovery.zh-CN.md)

使用 `qwen backup` 创建加密快照，无需启动守护进程。可以指定另一块磁盘上的目录，也可以使用阿里云 OSS 前缀。**已经丢失数据？** 不要运行 `init`。找回原密钥、仓库 ID 和位置，按下文设置变量，直接[列出快照并恢复](#恢复到新目录)。

## 确定备份范围

普通快照至少需要一个符合条件的非空文件。它不是主目录的完整副本。设置、登录凭据、日志、工作区文件和 Managed 数据需要另行备份。

- **全局指令**：默认备份 Qwen 主目录中的 `QWEN.md` 和 `AGENTS.md`。全局设置中的 `context.fileName`（用户或系统设置；忽略工作区设置）会替代默认值。只能使用不带路径的 `.md` 文件名（扩展名不区分大小写），以 ASCII 字母或数字开头，之后仅含 ASCII 字母、数字、点、下划线或连字符。`notes/team.md` 这样的名称会使普通的 `qwen backup create` 失败（`Unsupported context.fileName for backup`）；若使用 `--backup-config`，同一设置还会导致守护进程启动失败（`Unsupported context.fileName for --backup-config`）。请先修正全局设置。
- **记忆**：递归收集记忆根目录中 `memories/` 和 `projects/<key>/memory/` 下的 `.md` 文件，以及运行时根目录中 `imported-project-memory/<64 lowercase hex digits>/` 下的 `.md` 文件。每棵记忆目录树都跳过顶层 `archive/` 目录（不区分大小写），但不排除隐藏笔记。记忆或会话目录树内的符号链接文件和子目录会被跳过、不会跟随；只有全局指令文件和符号链接形式的顶层 `memories/` 根目录允许跟随链接。若目录路径段以点或空格结尾、任一路径段超过 255 字节，或已收集的文件/目录路径段包含 `<`、`>`、`:`、`"`、`\`、`|`、`?`、`*`、控制字符，或是 Windows 保留名（不区分大小写，如 `CON`、`PRN`、`AUX`、`NUL`、`COM1`–`COM9`、`LPT1`–`LPT9`），整个快照都会以 `Invalid backup path` 失败，且报错不指出具体文件名。路径经 Unicode NFC 归一化并转大写后发生冲突（如 Linux 上 `notes.md` 与 `Notes.md` 并存）会报 `Conflicting backup paths`。请先改名或移走这些项目。检查全局指令和 `memories/` 根目录的符号链接，其指向的内容可能被纳入。
- **会话**：默认关闭。启用后，收集所选运行时根目录下各项目中符合条件的普通会话记录，包括 `projects/<key>/chats/<id>.jsonl` 和 `projects/<key>/chats/archive/<id>.jsonl`，不限于当前项目。内容**不脱敏**。跳过空记录文件和识别为 Managed 的记录文件。

手动创建时依次使用 `QWEN_RUNTIME_DIR`、绝对路径或以 `~` 开头的全局 `advanced.runtimeOutputDir`、`QWEN_HOME` 或 `~/.qwen`，不使用工作区设置来确定历史记录根目录。若未设置 `QWEN_RUNTIME_DIR` 且全局 `advanced.runtimeOutputDir` 是相对路径（如 `.qwen-runtime`），手动命令会直接报 `Runtime output directory is not configured` 失败，而不会继续回退。定时任务传入主工作区目录及其合并后的设置调用 `resolveSessionRuntimeBaseDir`，因此相对路径的 `advanced.runtimeOutputDir` 会相对该工作区目录解析，而不是报错。相对路径值或主工作区自身的设置因此可能使手动备份与定时备份指向不同根目录。两者都不会遍历所有独立的运行时根目录。在两边环境中设置同一个绝对路径的 `QWEN_RUNTIME_DIR` 可统一范围。`QWEN_CODE_MEMORY_BASE_DIR` 只覆盖记忆根目录，未设置时记忆根目录跟随运行时根目录。

## 准备仓库

以下 Bash 示例使用 POSIX 路径，请替换为实际值。使用不含符号链接或 `..` 的规范绝对路径，先创建私有父目录。密钥、调度配置和 STS 凭据必须**分开**保存在工作区、数据根目录、日志目录和备份仓库之外的普通文件中。文件归运行账户所有，权限设为 `0600`，链接数为一，每个文件不超过 64 KiB。不要把秘密值写入命令参数、日志或 Git。

使用 OSS 或定时备份时，请检查恢复密钥、STS 凭据和调度配置文件的路径。从文件的父目录到文件系统根目录，每一级目录都必须归运行账户或 root 所有。组或其他用户可写的目录必须设置 sticky 位。初始化 OSS 仓库时，`init --generate-key` 会在创建文件或访问 OSS 前检查密钥路径。

`init --generate-key` 在 POSIX 上创建新的私有 **32 字节二进制密钥**，不会覆盖已有文件。若已有 32 字节二进制密钥，省略 `--generate-key`；不要使用口令、十六进制或 Base64 文本。初始化时省略 `--repository-id` 可随机生成 ID，也可像示例一样指定唯一的 32 位小写十六进制 ID。后续命令均使用返回的 `repositoryId`。

**创建快照前**，记下位置、地域（如适用）和 ID，并在本机和仓库之外安全保管密钥的离线副本。即使初始化失败，也要保留已生成的密钥。新密钥无法恢复旧快照。保留包含 `repository.json` 在内的整个 `qwen-code/<repositoryId>/` 目录树，不能只保存快照清单。

### 指定目录

先挂载目标磁盘并创建可写目录。不要使用文件系统根目录、用户主目录本身，也不要与数据根目录互相包含。挂载的共享存储必须支持硬链接和稳定的文件标识。

```bash
target=/mnt/backup/qwen
opts=(--repository-id 0123456789abcdef0123456789abcdef --key-file /srv/private/disk.key)
qwen backup init --to "$target" --generate-key "${opts[@]}"
```

若无法创建硬链接，先解决文件系统问题。不要复用已有的仓库目录，即使它是空的。如果初始化留下了仓库目录，请保留现场并换用新 ID。复用已生成的密钥时不要再传 `--generate-key`。

### 通过 CLI 使用阿里云 OSS

阿里云 OSS 目标需要 POSIX 主机，因为密钥文件和 STS 文件必须通过属主 UID 检查（`process.geteuid`）。选择从未开启过版本控制的私有 Bucket。版本控制已启用或已暂停时均拒绝写入，操作期间不要更改。账户和 Bucket 必须允许通过默认公网端点访问数据（注意中国内地地域的限制），这不要求开放公共读权限。使用 `oss://bucket/prefix`，前缀非空、不超过 906 字节且不以斜杠结尾。每段使用字母、数字、`_` 或 `-`，首字符之后还允许使用点。

临时 STS 凭据只授予检查 Bucket 版本控制、列举仓库前缀以及读写其中对象的权限，不授予删除权限。将以下 JSON 私密保存为 `/srv/private/sts.json`，用实际临时值替换占位符。凭据过期后先更新再重试；STS 不能替代恢复密钥。

```json
{
  "accessKeyId": "EXAMPLE_ONLY",
  "accessKeySecret": "EXAMPLE_ONLY",
  "securityToken": "EXAMPLE_ONLY"
}
```

```bash
target=oss://example-backup/archive
opts=(--repository-id fedcba9876543210fedcba9876543210 --key-file /srv/private/oss.key
      --oss-region cn-hangzhou --oss-credentials-file /srv/private/sts.json)
qwen backup init --to "$target" --generate-key "${opts[@]}"
```

每个仓库只初始化一次。后续每次操作都从**同一个**示例中设置 `target` 和 `opts`，仅在使用 OSS 时保留两个 OSS 参数。正式依赖该存储前，先做一次恢复演练。

## 创建快照

以下两条普通备份命令二选一，第一条不含会话，第二条包含会话。检查 JSON 结果中的 `sources`、`excluded` 和 `fileCount`，记下 `snapshotId`。

```bash
qwen backup create --to "$target" "${opts[@]}"
```

```bash
qwen backup create --to "$target" "${opts[@]}" --include-sessions
```

每个会话文件只读取初始长度内的内容。完整的末条记录即使没有换行符也会保留。因写入中断而残缺的末条记录及之后追加的内容不纳入快照。完整记录无效或原有内容被改写可能导致快照失败。单条会话记录不能超过 8 MiB，单个快照最多包含 10,000 个文件（还受总大小和清单大小预算限制）。超过上限会以 `Oversized session record` 或 `Backup source exceeds snapshot limits` / `Backup exceeds snapshot limits` 失败，在移走或缩减超限文件之前重试无效。其他报错请暂停写入后重试。各文件并非在同一时刻截取，也不保证一轮对话已结束。

### 离线备份 Managed H2

完成或取消工作，交由原所有者处理结果不明的操作，关闭会话，停止[本地 Managed](./managed-local-serve.zh-CN.md) 和所有数据库使用者。导出期间保持停机。传入实例的数据目录，而非数据库文件。不要绕过锁，也不能与 `--include-sessions` 一起使用。

```bash
qwen backup create --to "$target" "${opts[@]}" --managed-data-dir /srv/managed
```

这份独立的 `managed` 快照包含 `database/managed.mv.db`、私有 `state.json`、`storage-meta.json` 和备份清单。不包含普通数据、工作区内容或 MySQL。导入的项目和其他文件系统状态需另行保存；MySQL 请使用数据库原生备份工具，并保留配套的 Managed 目录。为 `backups/` 下的临时私有数据库副本预留空间。不要用系统生成的 `portable-*` 命名方式存放自己的副本，后续导出可能清理遗留副本。

## 恢复到新目录

在可信恢复主机上重新指定原仓库和密钥。若设置损坏导致无法列举或恢复，请将 `QWEN_RUNTIME_DIR` 显式设为运行时目录的绝对路径。同时检查标准输出和标准错误：

```bash
qwen backup list --from "$target" "${opts[@]}"
```

出现 `Skipping unreadable backup manifest: <id>` 时，即使退出码为 0，结果也可能不完整。如果存在清单但全部不可读，列举会失败。保留仓库并排查权限或损坏问题。列举只验证清单，不能证明每个数据块都可读——[只校验仓库而不恢复](#只校验仓库而不恢复)会逐块验证。

根据 `createdAt` 和 `sources` 选择事故前已知可用的快照。替换下方的示例**快照** ID，不要填仓库 ID。先在活动数据和仓库之外准备一个已存在的私有父目录，并使用规范的绝对父路径（不含符号链接或 `..`）。目标目录本身**必须不存在**，空目录也不行。Managed 恢复还要求目标位于**所有** Git 工作区之外（比守护进程启动时更严格），且不能是主目录或 Qwen 主目录本身；路径中不能包含 `.git` 路径段、`;` 或 `GIT_CEILING_DIRECTORIES` 使用的路径列表分隔符（POSIX 下为 `:`，Windows 下为 `;`），首尾也不能有空白。Managed 恢复成功后目标目录权限设为 `0700`。每次恢复只选一种模式：

```bash
qwen backup restore 11111111111111111111111111111111 --from "$target" "${opts[@]}" --to /srv/drill/files
```

```bash
qwen backup restore 22222222222222222222222222222222 --from "$target" "${opts[@]}" --managed-data-dir /srv/drill/managed
```

两种模式都在目标旁的 `.qwen-restore-*` 中暂存解密文件。检查成功 JSON 中的 `publication`。`atomic-no-replace` 在支持 `/usr/bin/python3` 和 `renameat2` 的 Linux 系统上一次性发布整个目录。`exclusive-non-atomic` 会在标准错误中告警，并独占创建目标后写入；中断可能留下不完整文件和暂存区中的 `INCOMPLETE` 标记。

**中断或出现清理告警后**，把所有残留当作明文限制访问，尤其是 Managed 身份和密钥。即使没有标记，也不要使用中断的目标或暂存副本。换一个新目录重试。人工删除前先核实残留内容，不要手动删除仓库对象。

1. 对照列表核对返回的 `snapshotId`、`sources` 和 `fileCount`，抽查代表性内容。失败时尝试更早的快照或另一份独立副本。
2. 对普通文件，先审阅指令和会话。停止写入并保留当前文件，再按需把已审阅的文件复制回各自根目录：全局指令文件放回 Qwen 主目录；`memories/` 和 `projects/<key>/memory/` 放回记忆根目录；`imported-project-memory/` 和 `projects/<key>/chats/` 放回运行时根目录。即使通过 `QWEN_CODE_MEMORY_BASE_DIR` 将记忆根目录设在别处，它们也共存在同一个恢复目录树中。恢复会话无需额外参数。恢复不会自动合并到活动数据中。
3. 对 H2，保持原实例离线。先用兼容运行时在隔离环境中一起验证恢复的状态和数据库，再切换启动器的 `--managed-data-dir`。不要同时运行同一身份的两个副本。定期重复演练。

## 只校验仓库而不恢复

```bash
qwen backup doctor --from "$target" "${opts[@]}"
```

它把仓库暴露的每个快照（包括清单不可读、被 `list` 跳过的那些）所引用的每一块数据，按恢复校验流程完整读一遍，且不写任何东西：不修复、不删除、不落盘恢复。退出 0 且 `"ok": true` 表示所有快照都端到端通过认证。退出 1 有多种成因，其中与快照有关的那一类由 `integrity` 说明；`failedSnapshotIds` 只在确有快照失败时列出损坏的快照——空仓库与仅有残留发现时它是空数组，列举提前停止时它只含停止前已看过且确实失败的那些。空仓库、清单不可读、摘要不符或列举不完整，绝不会报告健康。`verified` 是通过认证的快照数；`applicationRestart` 始终是 `"not-checked"`，所以校验不能证明应用能启动，通过认证的快照仍可能含当前 `restore` 拒绝的条目，历史缺失也无法被发现。`scope` 随每次报告一同输出，说明本次运行覆盖与未覆盖什么。不可用的 `--restore-parent` 同样退出 1，但只给消息、完全没有报告——见下文。

再加 `--restore-parent DIR`——承载恢复目标的目录，也就是 `--to` 或 `--managed-data-dir` 的父目录——可同时报告**该目录下**中断的恢复暂存。恢复目标不可能位于仓库之内，所以仓库那一侧只报告发布残留。该父目录必须已存在且是规范目录：相对路径、含 `..`、不存在或不是目录、或是符号链接，都会在读取任何东西之前被拒绝，只给消息、不产生报告——与密钥错误或运行时根未配置（`QWEN_RUNTIME_DIR`，见上文 `list` 一节）形态相同，请读 stderr。文件系统根与你家目录本身则在报告之内被拒绝：`restoreResidue: "unsafe"`，附一行 stderr，退出 1。

两个残留臂要么是计数对象、要么是字符串。`publicationResidue` 报告 `candidates`——发布者可能仍持有的暂存名，加上 `objects/` 下名字形如快照 ID 却不是目录的条目（没有任何清单引用它）——以及 `orphanCandidates`（快照 ID 从未出现在列举中、且只含单链接块的目录）；`restoreResidue` 报告 `candidates` 与 `incompleteMarkers`。所以 `publicationResidue.candidates` 非 0 的含义是「仓库里有东西看起来像中断的发布」，不一定是 `.pending-*` 文件：请先看两个计数再决定去翻什么。残留扫描仅在 Linux 可用，本该扫描的那一臂在其他平台报告 `"unsupported-platform"`；但参数与位置检查在前，所以被拒的起点在任何平台都仍是 `unsafe`、OSS 的发布侧仍 `"unsupported-oss"`。发布残留还额外要求目录仓库；`restoreResidue` 在不传 `--restore-parent` 时是 `"not-requested"`，传了就对任何位置形态（目录或 OSS）扫描，因为那一臂从不接触 provider。起点被拒是 `"unsafe"`、没跑完是 `"incomplete"`，两者都没有计数；没跑完的那一侧还会丢弃它已数到的计数，而报告与 stderr 都不说明原因，所以读不动的分量、已消失的分量、以及树中间设计上拒绝跟随的符号链接（重试永不变好）只能靠自己查看目录树来区分。

计数只是线索，可能来自仍在进行的操作，绝不等于可安全删除；孤立计数是下限，空的、混合的或含硬链接的残留目录不会被报告。请把计数与 0 比较而不是用 `>`，因为快照列举提前停止时 `orphanCandidates` 会变成字符串 `"unknown"`，而 `"unknown" > 0` 为假。

## 定时备份普通数据到目录

默认不调度。在可信的单用户 POSIX 主机上私密保存 `/srv/private/schedule.json`。下例使用已初始化的目录仓库。若目标是已初始化的 OSS 仓库，请使用该仓库的 `repositoryId` 和 `keyFile`，将 `type` 设为 `"oss"`，并将 `directory` 替换为 `bucket`、`region`、`prefix` 和 `credentialsFile`。Managed 数据库需手动备份。仅对获准保存对话的目标将 `includeSessions` 设为 `true`。

```json
{
  "targets": [
    {
      "id": "disk",
      "name": "Daily disk",
      "type": "directory",
      "directory": "/mnt/backup/qwen",
      "repositoryId": "0123456789abcdef0123456789abcdef",
      "keyFile": "/srv/private/disk.key",
      "intervalMinutes": 1440,
      "includeSessions": false
    },
    {
      "id": "cloud",
      "name": "Hourly OSS",
      "type": "oss",
      "bucket": "example-backup",
      "region": "cn-hangzhou",
      "prefix": "archive",
      "credentialsFile": "/srv/private/sts.json",
      "repositoryId": "fedcba9876543210fedcba9876543210",
      "keyFile": "/srv/private/oss.key",
      "intervalMinutes": 60,
      "includeSessions": false
    }
  ]
}
```

**目录与 OSS 并行调度：** 上例每天备份到[指定目录](#指定目录)，每小时备份到 [OSS](#通过-cli-使用阿里云-oss)。请先初始化两个仓库，或移除不用的目标。每个目标都要与上文各自的 `target` 和 `opts` 对应。各目标首次运行后，分别设置对应变量，执行 `qwen backup list --from "$target" "${opts[@]}"` 核对各仓库的快照。

- 对于 `oss://example-backup/archive`，`prefix` 只填 `archive`。前缀须为 1–906 个 ASCII 字节，以 `/` 分隔，每段非空且匹配 `[a-zA-Z0-9_-][a-zA-Z0-9_.-]*`。守护进程仅在启动时读取调度配置。前缀无效、内联凭据或指定 `endpoint` 字段都会导致整份调度配置无法启用。仅支持默认公网 HTTPS 端点，不跟随重定向。
- 在 STS 凭据到期前通过外部流程续期，替换 `credentialsFile` 指向的私有 JSON 文件并保持原权限。每次 OSS 任务都会重读该文件，无需重启。保留各仓库原有的恢复密钥，不要随 STS 凭据一起轮换。
- 启动后，各目标失败时会在各自的下一个周期独立重试。STS 过期导致的 `Backup target cloud: Backup failed` 不会阻止 `disk` 运行。请检查凭据有效期、前缀权限和 `GetBucketVersioning` 权限。桶必须从未启用过版本控制。

从独立工作区以默认 profile 和回环地址绑定启动非沙箱的本地[守护进程](./qwen-serve.zh-CN.md)，在启动时显式传入[配置参数](./qwen-serve-config.zh-CN.md)：

```bash
qwen serve --hostname 127.0.0.1 --backup-config /srv/private/schedule.json
```

调度要求 `--profile default`（默认值），不能与 `--join`、`--local-control`、`--managed-only`、`--managed-web-config`、`--agent-host-server`、`--experimental-managed-runtime-worker`、`--experimental-managed-runtime-url` 或非回环 `--hostname` 同时使用，也不支持任何环境变量回退。该参数在**任何重启后都不会保留**：`qwen daemon restart` 会将其恢复为默认值，更新触发的自重启也会通过 `stripBackupConfigArgs` 有意从新进程参数中剔除 `--backup-config`。每次重启或升级后都要带 `--backup-config` 重新启动 `qwen serve`，并用 `qwen backup list` 确认出现新时间戳；缺少该参数时调度会静默停止。

使用唯一 `id`（1–64 个 ASCII 字母、数字、`_` 或 `-`）、非空白 `name`（1–80 个字母、数字、空格、`_` 或 `-`），`intervalMinutes` 为 1 到 35791 的整数。就绪后等待一个完整周期才首次运行。同一目标繁忙时跳过当次触发。如需立即备份，请先手动创建快照，周期过后再用 `list` 确认出现新时间戳。

### 处理告警

- 无效的私有 `--backup-config` 文件或含不支持文件名的全局 `context.fileName` 会阻止守护进程启动（`Invalid or inaccessible private --backup-config file` 并附固定类别（如 `Unsafe private directory` 或 `Invalid configuration format`） 或 `Unsupported context.fileName for --backup-config`）。出现 `Invalid or duplicate backup schedules disabled` 时检查 ID、名称和周期。出现 `Backup failed` 时检查挂载、空间、权限、密钥、ID 和源文件稳定性。出现 `Backup cancelled` 或 `Backup shutdown timeout` 时核对最后发布的快照，不要假定成功。
- `Backup target disk: Possible backup source loss` 会阻止发布。相较最近一次普通快照，非会话来源消失、要求包含会话但原有会话全部消失、文件数减少**超过 50%** 或总字节数减少**超过 70%** 都可能触发。统计时排除会话；若两份快照都有会话，还会比较包含会话的总量。
- 暂停调度，检查挂载、根目录、环境和误删情况后再重试。手动 `create` **不执行**该检查，可能改变比较基准。保留完好的快照。失败的任务可能留下没有已发布清单的加密块，请监测容量，不要仅凭对象存在就判断备份成功。`publicationResidue.orphanCandidates` 计数的是快照 ID 从未出现在列举中、且只含单链接块的 `objects/<snapshotId>` 目录——它只是中断任务可能留下的东西的子集，是下限而非空间可回收的证明——见[只校验仓库而不恢复](#只校验仓库而不恢复)。
