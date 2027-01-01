# 只读备份保留预览

[English](backup-prune-preview.md) | [简体中文](backup-prune-preview.zh-CN.md)

## 目标与契约

`list --stats` 能统计已发布快照，但不展示保留规则的效果。在 `backup.ts` 新增 `qwen backup prune --dry-run --keep-last N --from <directory|oss://bucket/prefix> --repository-id <id> --key-file <file>`。复用现有的仓库打开与私有文件检查，OSS 仍需 `--oss-region` 和 `--oss-credentials-file`。必须显式传入一次 `--dry-run`（也可明确赋字面值 `true`）和一个从 1 到 `Number.MAX_SAFE_INTEGER` 的规范十进制整数。拒绝重复、歧义及多余参数。没有 `--apply`，不新增存储接口，不改变 list、status 或 doctor。

## 策略与限制

`backup-prune.ts` 使用 `listStats()` 完整认证后按从旧到新排列的结果（同毫秒并列按与 locale 无关的 ID 码位升序），并反向遍历以按从新到旧输出（同毫秒并列按 ID 码位降序）。保留最近 N 份以及边界时刻的所有并列快照；ID 仅用于稳定输出顺序。另外分别保留 `BACKUP_SOURCES`（`packages/serve/src/backup/sources.ts`：`global`、`user-memory`、`project-memory`、`sessions` 和 `managed`）中每个来源的最新时刻全部快照；该常量通过 `Exclude<BackupSource, 'managed'>` 约束写入端 `add()` 的普通来源类型，并通过 `'managed' satisfies BackupSource` 绑定 Managed 写入端与校验端的字面量，使标签不会静默漂移。单独保护最后一份纯普通数据快照：即使两者都包含上下文或记忆，带会话的快照和 Managed 快照都不能将其挤掉。这些保护可能使保留数量超过 N。

分页失败、已列出的清单缺失或无效、来源未知、Managed 与其他来源混合或时间异常时，整次失败，不输出部分报告。要求时间戳符合写入端规范的 UTC 毫秒格式，晚于 Unix 纪元且不晚于预览时钟。本地策略错误（`PreviewPolicyError`）携带出错的 `snapshotId`，在 OSS 上也会向操作者展示（包括未来时间或非规范时间戳）；而存储/传输及已列出清单读取错误在 OSS 上仍保持通用脱敏，避免泄露凭据。枚举不是原子操作，无法发现未被列出的清单。

输出一个 JSON 对象，包含 `dryRun: true`、`keepLast`、`kept` 和 `candidates`（逐项含 `snapshotId`、`logicalBytes`）、`dataBlocksVerified: false` 和警告。空仓库返回两个空数组。不读取数据块，不恢复、写入或删除。逻辑大小不代表实际可释放空间或 OSS 计费，也不保证候选可安全删除。

## 验收

测试严格解析、混合历史、与 locale 无关的并列排序、时钟异常、目录只读不变性（无 `putIfAbsent` 写入、仓库指纹不变）及整次失败。使用合成目录快照和模拟 OSS，验证预览只发元数据 GET，并核对 OSS 上本地策略错误的展示与存储错误的脱敏。断网验证打包入口、数据块不可读及清单损坏场景，确认仓库指纹不变。无待定决策。
