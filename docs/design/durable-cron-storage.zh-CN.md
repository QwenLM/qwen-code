# 持久化定时任务的存储

[English](durable-cron-storage.md) | [简体中文](durable-cron-storage.zh-CN.md)

## 存储位置

为避免清理或备份排除 `tmp/` 时丢失任务，将 `scheduled_tasks.json` 及可选的 `.deletions` 文件存入 `<runtime>/cron/<project-hash>/`。沿用 `Storage.getRuntimeBaseDir()` 对工作区和 `QWEN_RUNTIME_DIR` 的处理。继续使用 `getProjectHash(projectRoot)`，避免 `sanitizeCwd` 将 `a/b` 与 `a-b` 等路径映射到同一个目录。

两把锁和写入暂存文件仍在 `tmp/<project-hash>/`。如果独立挂载导致原子重命名失败（`EXDEV`），则在目标文件所在目录暂存并重试。

## 升级

先停止旧版写入进程，保留 `tmp/` 直到各项目加载过一次。首次访问时，在原有更新锁内重新检查目标文件。新任务文件即使内容为 `[]` 也优先，防止已删除的任务重新生效。若新文件不存在，先校验旧任务，补齐缺失的删除记录，再按原始字节写入任务文件。各自写入成功后才移除对应的旧文件。中断后重试时可复用已迁移的删除记录。损坏的任务文件保留在原处供修复。

## 验证

使用自定义运行目录和两个项目，验证首次操作即删除、并发更新、迁移中断和 `EXDEV`。移除 `tmp/` 并在原项目路径重启后，验证项目隔离、运行历史、删除版本号和重新获取锁的行为。
