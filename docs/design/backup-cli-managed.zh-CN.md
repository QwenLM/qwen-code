# 备份 CLI 的停机 Managed H2 模式

[English](backup-cli-managed.md) | [简体中文](backup-cli-managed.zh-CN.md)

## 范围

现有目录 CLI 处理普通数据。接入[停机 H2 适配器](backup-managed-h2.zh-CN.md)，不混合来源。不支持在线备份、MySQL、OSS 或原地恢复。

## 决策

- 两条命令都需传入 `--repository-id ID --key-file KEY`，与[目录 CLI](2026-12-26-backup-cli-directory.zh-CN.md) 一致。创建 Managed 快照时，`excluded` 列出 `context`、`memories` 和 `sessions`。
- 两条命令都拒绝解析后首尾带空白字符的 `--managed-data-dir` 路径，因为启动器会去掉参数首尾的空白，可能打开另一个实例。路径中间允许有空格。两条命令同时应用启动器的 H2 路径形状规则（不含 `;`、`:` 等路径列表分隔符或 `.git` 段）。`create` 还要求源路径为规范路径（不含符号链接组件），因为启动器在打开前会对其规范化；恢复目标则继续通过现有路径形状校验拒绝符号链接路径。
- Managed 快照绝不包含上下文文件，因此 `context.fileName` 校验仅限普通模式，绝不阻止 Managed 备份。普通 `create` 仍会在发布前拒绝不支持的 `context.fileName` 配置项。Managed `create` 仅在未设置 `QWEN_RUNTIME_DIR` 时读取设置；设置了 `QWEN_RUNTIME_DIR` 时不读设置即可解析数据根，因此设置文件损坏也不会阻碍恢复。恢复从不依赖当前上下文文件名。
- 导出、导入均校验 Managed 状态，包括运行时凭据密钥。该密钥随状态加密备份，不是单独保存的私有 32 字节恢复密钥。POSIX 下恢复目录权限为 `0700`，状态文件为 `0600`。
- 先停止 Managed。随后 `backup create --to REPO --managed-data-dir SOURCE` 在启动锁下仅流式导出 Managed 数据。使用绝对路径，仓库和恢复密钥须在 SOURCE 外。拒绝 `--include-sessions`。
- `backup restore ID --from REPO` 必须二选一：普通数据用 `--to NEW`，H2 用 `--managed-data-dir NEW`。仅后者将完整流交给带锁导入器校验和回滚。NEW 必须为 Git、Qwen 数据根和仓库外的新绝对目录，并在创建暂存目录前通过与导入器一致的 H2 路径形状校验（不含 `;`、平台路径分隔列表符如 `:`、`.git` 段），确保原子发布也不会接受启动器拒绝的路径。
- 在 NEW 同级私有暂存，不覆盖发布。无法原子发布时，独占创建 NEW 并从快照重新带锁导入。为两次导入留足空间，保护含密钥的临时副本。中断后检查残留并换目录重试，切勿用不完整输出启动。

## 验收

用打包 CLI 往返比对数据库字节和状态，并在断网 Linux 容器中备份恢复真实 `managed-local` Spring Boot H2 存储，将恢复后的存储启动至 `db=UP`。拒绝忙碌源、跨模式恢复和已有目标。确认不支持的 `context.fileName` 或（设置 `QWEN_RUNTIME_DIR` 时的）损坏设置不阻碍 Managed 创建。两种发布路径均只统计一次，返回 `snapshotId`、`publication`、`sources` 和 `fileCount`，不含 `excluded`。已鉴权业务记录接口检查仍为独立的后续工作。
