# 停机 Managed H2 备份

[English](backup-managed-h2.md) | [简体中文](backup-managed-h2.zh-CN.md)

## 边界

备份引擎能流式处理字节，但无法判断 H2 是否停机、需要配套哪些密钥。`packages/serve/src/backup/managed.ts` 将存储诊断模块接到引擎。不含 CLI、调度、OSS、在线数据库、MySQL 或工作区备份。

## 契约

- 先停服务。导出持有启动锁，检查 H2 锁和回环监听，拒绝中断的重置，并在完成前复核源文件身份及变化。这些检查不能排除任意外部写入者。
- `exportManagedBackupStream` 仅输出来源为 `managed` 的 `managed/{database/managed.mv.db,state.json,storage-meta.json,backup-manifest.json}`。诊断模块复制私有便携快照，按 1 MiB 分块读取数据库，完成或取消后移除快照。总量上限为 1 TiB（内存接口为 256 MiB）。状态含密钥，须保护临时存储并使用加密引擎。
- 将未经筛选的完整恢复流和已有的私有空目录传给 `importManagedBackupStream`。暂存和恢复全程持有同一把启动锁。要求四个文件齐全且唯一、迭代器完整结束、长度与 SHA-256 匹配、状态和 H2 元数据有效。通过后才发布暂存备份并复用诊断模块的回滚逻辑。校验失败清除暂存；提交失败可能在 `backups` 下保留恢复副本。须为备份和恢复后的数据库同时预留磁盘空间。发布不保证崩溃原子性。

## 验收与后续

`managed.test.ts` 须验证合成字节和密钥经引擎往返、超过内存上限的流式传输、拒绝占用中的存储、损坏及延迟失败、中断释放锁和元数据提交失败后回滚活动文件。同时运行诊断模块与引擎测试。CLI 接入前仍需另验真实 Java/H2 重启及加密记录可读性。
