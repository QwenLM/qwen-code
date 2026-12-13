# Rust 会话目录 sidecar 位图与目录指纹（W10）

[English](rust-catalog-sidecar-mask-and-dir-fp.md) | [简体中文](rust-catalog-sidecar-mask-and-dir-fp.zh-CN.md)

2026-12-13 · 已实现，跨平台验证待完成。

## 问题与范围

冷页 50 条会话通常每行探测五类元数据文件，而目录扫描已经枚举过文件名。无 watcher 时（包括 macOS），数千次独立元数据读取还会与其他 daemon I/O 争用 libuv 线程池。目标是降低两项成本，不改变会话响应、排序、recency 或归档归属。

## 存在性提示

在现有 `scan-catalog` 遍历中按 ASCII 小写 ID 聚合位图，不额外打开文件。仅大小写不同的 ID 可能导致多探一次。各位依次为 PR（1）、worktree（2）、artifacts（4）、goal（8）、ledger（16）。worktree 快照也置 2，包括时间戳/PID 和旧标签变体。零表示确认缺失。不安全 ID、回退条目和旧版程序不提供提示。

仅 daemon 目录请求 `includeSidecarMask`。按摘要对象身份维护弱映射，避免 `sidecarMask` 进入响应。仅在该快照的 watcher 健康时使用。已有 worktree 投影仍须重验。行级、worktree、转录或标题事件清除提示；worktree 事件保留旧投影以应对写入不完整。冷扫期间最多暂存 256 个脏 ID，溢出则清除全部提示。未指定 ID 的 reconcile 清除全部提示。增量刷新产生的新行无提示。15 秒行缓存到期也清除提示，避免 watcher 静默漏报后无法恢复。直到收到事件或重新校验前，文件系统并非原子快照。

快照文件名本身有歧义：生产方会把该位挂在完整前缀、剥离时间戳/PID 后的 stem 以及首个点之前的 stem 三个键上，从而同时覆盖旧版 `<id>.<tag>.worktree-snapshot.*` 与带点 ID。因此 watcher 对这三个 id 全部清除提示。多清一次只多一次探测；漏清则会让陈旧位保留到看门狗到期。

## 目录指纹

默认达到 64 个相关文件（`QWEN_DIR_FINGERPRINT_MIN_FILES`）后，仅标准谓词的采集和全量校验使用 `dir-fingerprint`。采集仍先读取名称以判断阈值；校验使用上次计数。目录时钟已稳定且未变、无需强制校验时，保留仅核对文件名的 JS 路径。

目录使用跟随链接的 `stat`，条目并行 `lstat`，匹配排除 `.ledger.jsonl` 的 `.jsonl` 和 `.title.json`。返回目录设备、inode 和时钟，以及名称、inode、大小和时钟元组。与 Node 一样分别将秒和纳秒转换为毫秒。保留 `missing`、`stat_failed` 和 `oversized`（超过 50,000）状态。非 UTF-8 名称和非 Unix 构建返回 `unsupported`。程序不可用、输出不支持或执行失败时回退 JS，取消仍向上传播。小目录的进程启动与 JSON 解析成本可能超过收益。

相关性判定先按原始文件名字节完成，再做 UTF-8 校验，与 JS 谓词逐条对齐，因此一个编码异常的无关文件名不会禁用整个目录的卸载能力。畸形载荷被拒绝但不使程序退役。helper 路径按目标解析一次并在其存在期间缓存；禁用开关仍每次实时读取，缺失的 helper 仍会重试，以便更新后就地启用。

## 验收

- 分别检查各位、空行、新建 PR 和 worktree 文件、冷扫中写入、行缓存到期、watcher 失败及缺失位图。比较真实 50 行启用和禁用提示时的输出及打开次数。
- 对比原生与 Node 元数据，包含悬空符号链接。验证追加、新建、删除、目录替换、自定义谓词及程序回退。确认原生全量校验不在 JS 逐文件取属性。
- 执行 Rust 单测、含 Windows 的五目标检查，比较预编译摘要和重建行为。PR 中记录交错 A/B 实测和平台限制。
