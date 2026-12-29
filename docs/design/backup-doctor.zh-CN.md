# 只读备份诊断

[English](backup-doctor.md) | [简体中文](backup-doctor.zh-CN.md)

## 问题与范围

`list` 认证清单但不检查引用数据，`restore` 会写文件。运行 `qwen backup doctor --from LOCATION --repository-id ID --key-file KEY`，沿用目录或 OSS 凭据检查可见的已提交快照，不发布、修复、删除或暂存明文。

## 设计

`backup.ts` 复用私密文件校验、打开仓库和 OSS 脱敏。`backup-doctor.ts` 枚举候选 ID，不把它们当可信摘要，且只依赖引擎的 ID 枚举与流式恢复两个入口，因此无需真实仓库也能验证结论。串行耗尽 `BackupService.restoreStream` 的两层迭代，由引擎认证每份清单、每块数据和最终摘要。只保留 ID 和计数，不积累载荷。单个失败后继续。列举失败、空仓库、检查失败或疑似中断均不得成功退出。JSON 区分仓库完整性与应用重启（始终未测试），不输出载荷、对象路径或原始传输错误。

Linux 通过 `/proc/self/fd` 固定目录描述符并逐级拒绝链接。只在指定仓库发布位置检查 `.pending-<uuid>`，指定 `--restore-parent DIR` 时检查直属 `.qwen-restore-XXXXXX` 目录和 `INCOMPLETE` 标记。扫描起点按词法规范化，尾部斜杠、重复分隔符和 `.` 仍指同一目录；相对路径与 `..` 段在命令层先行拒绝，不开始校验工作，扫描器再拒绝文件系统根。只有在 HOME 可解析时才把叶子目录与 HOME 比较，避免不可用的 HOME 把健康仓库判成失败。只统计线索：并发操作可能呈现相同状态。绝不推断可安全删除。明确报告不支持的扫描（含 OSS 发布残留）。不证明孤儿对象、历史缺失、原子清单视图、恢复策略或 Managed H2 启动能力。不改格式，无待决问题。

创建进程被杀可能留下已发布块，却没有清单或暂存名。仅在完整列举后，排除所有已见 ID（包括清单不可读者）。仅对 Linux 目录仓库，统计未见 ID 的非空 `objects/<snapshotId>` 目录，要求仅含文件名为 32 位小写十六进制的单链接普通块文件。`publication.orphanCandidates` 只报告数量，不列路径；列举不完整为 `unknown`。含临时文件、未知条目或链接的目录不计入。候选可能仍活跃或已中断，阻止成功退出但不改变快照完整性。OSS 仍不支持。

快照校验在所有平台运行，但残留扫描仅在 Linux 上实现并验证（逐级通过 `/proc/self/fd` 固定描述符）。在非 Linux 上两处扫描均报告 `unsupported-platform` 且不否决 `ok`，与发布残留报告 `unsupported-oss` 一致：检查不可用是披露而非发现，JSON 与退出码不会互相矛盾；起点不安全或列举不完整仍然 fail closed。`OssBackupStorage.list` 忽略候选标志，因为 OSS 分页本就没有可跳过的逐项常规文件检查。

## 验收

断网、临时 HOME、模拟 OSS，验证正常快照、末块损坏与可读快照共存、凭据错误、列举不完整、链接和暂存线索。断言失败非零退出、夹具不变、无远程写入且不泄密。
