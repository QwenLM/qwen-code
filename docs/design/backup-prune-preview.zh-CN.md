# 只读备份保留预览

[English](backup-prune-preview.md) | [简体中文](backup-prune-preview.zh-CN.md)

## 目标与契约

`list --stats` 能统计已发布快照，但不展示保留规则的效果。在 `backup.ts` 新增 `qwen backup prune --dry-run [--keep-last N] [--keep-daily N] [--keep-weekly N] [--keep-monthly N] --from <directory|oss://bucket/prefix> --repository-id <id> --key-file <file>`。复用现有的仓库打开与私有文件检查，OSS 仍需 `--oss-region` 和 `--oss-credentials-file`。必须显式传入一次 `--dry-run`（也可明确赋字面值 `true`），并至少指定 `--keep-last`、`--keep-daily`、`--keep-weekly`、`--keep-monthly` 之一；每个已传入的保留参数必须只出现一次，且为 1 到 `Number.MAX_SAFE_INTEGER` 的规范十进制整数。在打开存储或访问 OSS 之前拒绝重复、缺失、0、负数、非整数、超范围、歧义及多余参数。没有 `--apply`，不新增存储接口，不改变 list、status 或 doctor。

## 策略与限制

`backup-prune.ts` 使用 `listStats()` 完整认证后按从旧到新排列的结果（同毫秒并列按与 locale 无关的 ID 码位升序），并反向遍历以按从新到旧输出（同毫秒并列按 ID 码位降序）。所有已启用的保留规则取并集；ID 仅用于稳定输出顺序：

- `--keep-last N`：保留最近 `N` 份快照以及边界时刻的全部同毫秒并列快照。
- `--keep-daily N`：确定性 UTC 日桶（`YYYY-MM-DD`），按时间倒序取最近 `N` 个有快照的日桶（跳过无快照的空日），每桶保留最新时刻及其全部同毫秒并列快照。
- `--keep-weekly N`：确定性 UTC ISO-8601 周桶（`YYYY-Www`，周一至周日，以该周周四所在的 UTC 年份作为 ISO 周年，因此 `2026-12-31` 与 `2027-01-01` 同属 `2026-W53`，`2024-12-30`、`2024-12-31` 与 `2025-01-01` 同属 `2025-W01`），按时间倒序取最近 `N` 个有快照的 ISO 周桶，每桶保留最新时刻及其全部同毫秒并列快照。
- `--keep-monthly N`：确定性 UTC 月桶（`YYYY-MM`，含闰年 2 月如 `2024-02-29`），按时间倒序取最近 `N` 个有快照的月桶，每桶保留最新时刻及其全部同毫秒并列快照。

同时完整保留 `BACKUP_SOURCES`（`packages/serve/src/backup/sources.ts`：`global`、`user-memory`、`project-memory`、`sessions` 和 `managed`）中每个来源的最新时刻全部快照；该常量通过 `Exclude<BackupSource, 'managed'>` 约束写入端 `add()` 的普通来源类型（写入端 `add()` 内的标签比较由该参数类型检查）；校验端、健康检查、恢复白名单与预览检查中的来源标签比较字面量均以 `satisfies BackupSource` 绑定（清单 schema 仍接受任意标签），使这些比较点在标签改名时触发编译错误。并单独保护最后一份纯普通数据快照：无论快照包含多个来源还是仅含会话，带会话的快照和 Managed 快照都不能将其挤掉（即使两者都包含上下文或记忆）。这些保护与全部已启用规则取并集，可能使保留数量超过配置上限。

分页失败、已列出的清单缺失或无效、来源未知、Managed 与其他来源混合或时间异常时，整次失败，不输出部分报告。要求时间戳符合写入端规范的 UTC 毫秒格式，晚于 Unix 纪元，且不晚于枚举完成后采样的预览时钟。晚于列举开始时刻的行（枚举期间刚发布的快照，或较小跨机时钟超前）会被接受并在 `warning` 末尾追加时钟偏差提示（给出受影响总数并列出前 10 个 `snapshotId`），而晚于枚举后采样时钟的时间戳（超出枚举窗口的时钟超前）仍以 `PreviewPolicyError` 失败。本地策略错误（`PreviewPolicyError`）携带出错的 `snapshotId`，在 OSS 上也会向操作者展示（包括未来时间或非规范时间戳）；而存储/传输及已列出清单读取错误在 OSS 上仍保持通用脱敏，避免泄露凭据。枚举不是原子操作，无法发现未被列出的清单。

输出一个 JSON 对象，包含 `dryRun: true`、仅已启用的策略字段（`keepLast`、`keepDaily`、`keepWeekly`、`keepMonthly`）、`kept` 和 `candidates`（逐项含 `snapshotId`、`logicalBytes`）、`dataBlocksVerified: false` 和 `warning`（适用时含带受影响 `snapshotId` 的时钟偏差提示）；单传 `--keep-last` 时与既有单规则 JSON 结构及行为完全一致。空仓库返回两个空数组。不读取数据块，不恢复、写入或删除。逻辑大小不代表实际可释放空间或 OSS 计费，也不保证候选可安全删除。

## 验收

测试全部四项保留参数的严格解析、混合历史、跨年 ISO 周（`2026-12-31`/`2027-01-01` 与 `2024-12-30`/`2025-01-01`）、闰年 2 月（`2024-02-29`）、空桶跳过、四规则组合并集、同毫秒并列、与 locale 无关的并列排序、来源与纯普通数据保护、时钟异常、目录只读不变性（无 `putIfAbsent` 写入、仓库指纹不变）及整次失败。使用合成目录快照和模拟 OSS，验证预览只发元数据 GET，并核对 OSS 上本地策略错误的展示与存储失败的脱敏。在断网非 root Linux 容器中验证数据块不可读、清单损坏及仓库指纹不变场景。无待定决策。
