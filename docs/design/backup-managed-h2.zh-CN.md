# 停机 Managed H2 备份

[English](backup-managed-h2.md) | [简体中文](backup-managed-h2.zh-CN.md)

## 边界

备份引擎能流式处理字节，但无法判断 H2 是否停机、需要配套哪些密钥。`packages/serve/src/backup/managed.ts` 将存储诊断模块接到引擎。CLI 入口由[备份 CLI 的停机 Managed H2 模式](backup-cli-managed.zh-CN.md)提供，仍不包含调度、OSS、在线数据库、MySQL 或工作区备份。

## 契约

- 先停服务。导出持有启动锁，检查 H2 锁和回环监听（`javaPort`、`harnessPort` 以及存在时的 `internalPort`，流式传输前后各检查一次），拒绝中断的重置，并在完成前复核源文件身份及变化。这些检查不能排除任意外部写入者。
- `exportManagedBackupStream` 仅输出来源为 `managed` 的 `managed/{database/managed.mv.db,state.json,storage-meta.json,backup-manifest.json}`。诊断模块复制私有便携快照，按 1 MiB 分块读取数据库，完成或取消后移除快照。在启动锁内，导出开始时还会清理被强杀进程遗留的 `portable-<YYYYMMDDTHHMMSSZ>-<hex>` 导出快照（与 UUID 命名的 `portable-<uuid>` 恢复备份区分）；流式传输中途崩溃仍可能临时占用一份副本，直到该目录下一次导出时被清除。总量上限为 1 TiB（内存接口为 256 MiB）。状态含密钥，须保护临时存储并使用加密引擎。
- 将未经筛选的完整恢复流和已有的私有空目录传给 `importManagedBackupStream`：目标必须位于所有 Git 工作树之外，规范路径不得含 `;`。在 Git 祖先检查上，恢复刻意比启动器启动更严格：拒绝一切 Git 祖先（含 `HOME` 或 `~/.qwen` 等 ambient 根，因为启动器只对自有 ambient 豁免写 `.gitignore`，便携恢复没有该保护）。在启动锁内、写入暂存字节前，先执行 `validateGitAncestors` 与 H2 `;` 路径检查，全部通过后才把目录权限设为 `0700`，因此被拒目标保持原权限且为空目录。控制 JSON 以 fatal UTF-8 加 `ignoreBOM: true` 解码，使 BOM 与启动器一致地被 `JSON.parse` 拒绝。随后要求四个文件齐全且唯一、迭代器完整结束、长度与 SHA-256 匹配、状态和 H2 元数据有效；暂存阶段核对控制文件哈希，发布改名后由 `restoreUnderLock` 在改动活动数据库前做完整目录校验。能干净回滚到空活动目录的失败会清除本次 `backups/` 内容，使同一目录可直接重试；只有回滚残留或无法清除的恢复副本才会保留在 `backups` 下。须为备份和恢复后的数据库同时预留磁盘空间。发布不保证崩溃原子性。

## 验收与后续

`managed.test.ts` 须验证合成字节和密钥经引擎往返、超过内存上限的流式传输、拒绝占用中的存储（含导出前或导出途中在 `internalPort` 启动的监听）、不安全的恢复目标、含 BOM 或损坏的控制文件及延迟失败、中断释放锁和元数据提交失败后回滚活动文件。同时运行诊断模块、状态与引擎测试。本地 Linux 容器验证还在 H2 存储上启动了真实 `managed-local` Spring Boot 服务，通过 `qwen backup create --managed-data-dir` 停机备份导出、用 `qwen backup restore --managed-data-dir` 恢复后，在其上启动第二个服务达到 `db=UP`。通过已鉴权服务接口读取业务加密记录，以及在 macOS/Windows 上运行，仍为后续检查项。
