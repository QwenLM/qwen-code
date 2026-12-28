# 目录备份 CLI

[English](2026-12-26-backup-cli-directory.md) | [简体中文](2026-12-26-backup-cli-directory.zh-CN.md)

## 问题与范围

[目录引擎](2026-12-26-backup-engine-directory.zh-CN.md) 已能保存加密快照，但用户还需要在 Qwen 主目录丢失后自行恢复。本增量注册 `qwen backup`，仅支持手动目录操作。不包含 OSS、调度或原地恢复；Managed H2 使用[备份 CLI 的停机 Managed H2 模式](backup-cli-managed.zh-CN.md)中的独立 `--managed-data-dir` 模式。不改引擎和仓库格式。

## 命令与密钥保管

- 只有 `init --to DIR --key-file KEY [--generate-key] [--repository-id ID]` 初始化仓库。DIR 必须是与数据根分离的已有绝对目录。请保存返回的 32 位小写十六进制 ID，并另行安全保存 32 字节私有二进制密钥的副本。丢失密钥将无法恢复。
- 未指定 `--generate-key` 时须提供已有密钥。生成依赖 POSIX 属主检查，以 `0600` 独占创建；即使后续初始化失败也会保留已写入的密钥，但在写入密钥之前生成失败时会删除本次创建的空文件，使同一路径可直接重试。KEY 必须是数据根和仓库外的绝对路径。标准输出仅返回 JSON，警告写入标准错误，不输出密钥内容。
- 普通 `create --to DIR [--include-sessions]`、`list --from DIR` 和 `restore SNAPSHOT --from DIR --to NEW` 均须提供 `--key-file KEY --repository-id ID`（Managed H2 在 `create` 或 `restore` 中用 `--managed-data-dir` 替代普通来源或 `--to` 目标）。列举时单独报告不可读清单。用户记忆目录 `memories/` 为符号链接时，其实际目标目录也属于保护范围，不能用于存放密钥、备份仓库或恢复结果。只能恢复到保护根之外的新绝对目录，检查后再手动复制回去。`restore` 报告实际恢复的来源 `sources` 和文件数 `fileCount`（旧快照可能含有当前采集器已排除的文件），而 `create` 的 `excluded` 报告本次采集器过滤掉的内容。

## 采集与发布

`streamBackupFiles` 读取 `qwenHome` 下的全局上下文文件（设置中的 `context.fileName` 或默认的 `QWEN.md` 与 `AGENTS.md`；上下文文件为符号链接时读取实际目标文件）、记忆根（`memories/`、`projects/<key>/memory/` 以及 `runtimeRoot/imported-project-memory/<64位十六进制标识>/`）和仅显式请求时的会话及归档日志。记忆目录遵循核心 `listTrustedMemoryMarkdownFiles` 规则：采集所有子目录（包括点开头目录）和 `.md` 文件（包括 `MEMORY.md`、点开头的 `.md` 文件与嵌套 `imported/` 主题），按不区分大小写规则跳过顶层 `archive/`，并跳过记忆根内部的符号链接和非 Markdown 状态文件（硬链接的普通文件按索引路径逐一采集）。与核心用户作用域扫描一致，用户级 `memories` 根为符号链接（dotfiles 布局）时会解析到规范目标目录，但其内部链接仍被跳过。符号链接形式的数据根（`QWEN_HOME`、`runtimeRoot`、`memoryRoot`）在扫描前用 `realpath` 规范化。恢复的 `project-memory` 路径仅限 `projects/<key>/memory/...` 与 `imported-project-memory/<64位十六进制>/...`。记忆根和会话根分别默认使用运行时根。拒绝空数据、路径冲突和检测到的来源变化；对上报 inode 为 0 的卷拒绝身份校验。

采集与恢复使用相同的全局上下文文件名规则（`isGlobalContextBackupPath`）。文件须直接位于 `qwenHome`，文件名以 ASCII 字母或数字开头，其他字符仅限 ASCII 字母、数字、点、下划线和连字符，扩展名 `.md` 不区分大小写。上下文文件数量受快照总预算限制。普通 `create` 会报告不支持的非空配置项并停止，而 Managed `create` 不备份上下文文件并忽略 `context.fileName`。采集前会记录已存在文件的实际路径和身份，复制后会重新确认配置路径指向同一文件。恢复时保留快照中的文件名和大小写，不依赖当前的 `context.fileName`。读取设置时使用 `workspaceTrusted: false`，忽略工作区设置。

如果原有设置文件损坏，请将 `QWEN_RUNTIME_DIR` 设为实际运行时目录。这样 `list`、`restore` 和 Managed `create` 可以跳过读取设置。普通 `create` 仍须读取设置才能确定采集范围。

会话因可能包含敏感数据而须显式启用。会话文件在交付给引擎前，第一遍扫描按核心 `isManagedFirstRecord` 规则检查完整记录并跳过 Managed 日志（不占用文件数、字节或清单预算），使新建快照的 `excluded: ["Managed"]` 成立；对应的运行时资源目录绝不采集。第一遍扫描校验 UTF-8 JSONL、会话身份以及核心共享的 `RECORD_TYPES` 类型白名单，与核心会话读取器一样跳过空行并允许省略 `version`。完整末行无论是否以换行符结尾都按相同规则处理。采集器会略去尚未写完的末行，遇到格式错误、会话 ID 不匹配或任何一行超过 8 MiB 时则拒绝创建快照。大小限制也适用于未写完的末行。第二遍扫描流式输出已通过校验的前缀，同时核对第一遍前固定的原始字节范围（`[0, stat.size)`）摘要；第一遍期间或之前的并发追加会被容忍且不占用预算，而两遍之间的改写或缩减会通不过摘要/身份校验。来源文件统一通过核心的 `openNoFollow`（`nonBlocking: true`）打开，在 Windows 缺少 `O_NOFOLLOW` 时由该 helper 的 lstat/open/fstat 身份回退兜底。没有任何完整记录的会话文件（如核心首次写入前创建的空文件）会被跳过且不占用预算，而格式错误、会话 ID 不匹配或超限的完整记录则会被拒绝。这不是跨文件事务快照。

使用 `createStream` 和 `restoreStream`，不走 256 MiB 内存路径。完整消费两层迭代器并回读核对暂存文件后才发布。Linux 下用隔离的 `/usr/bin/python3` 调用 `renameat2` 禁止覆盖。不支持时降级为非原子的独占创建和复制：发出警告，复制中断时在暂存区保留 `INCOMPLETE` 标记，须换新目录重试。手工清理前检查残留。请使用可信父目录，身份检查不能消除文件系统竞态。

## 验收与后续

往返超过 256 MiB 的数据，来源丢失后比对恢复字节，验证会话须显式启用，拒绝错误密钥、损坏快照和已有目标。启用异常减少保护重开真实仓库：来源消失、重建为空或骤减时必须保留上次健康快照，数据补足后应成功。这验证引擎保护路径，不给手动创建增加限制。调度和孤立对象清理另行处理。
