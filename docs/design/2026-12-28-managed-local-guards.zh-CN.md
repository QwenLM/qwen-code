# Managed local 启动和更新防护

[English](2026-12-28-managed-local-guards.md) | [简体中文](2026-12-28-managed-local-guards.zh-CN.md)

## 问题和范围

开发迁移写入共享 MySQL 后，正式版可能无法启动。外部脚本固定 npm 版本也可能让重启回到旧版。仅保护 Managed local，不改写脚本、修改 launchd、修复 Flyway 或静默切库。

## 决策

- 开发模式或未固定摘要的显式 runtime 连接 `qwen_managed_agent` 时，在打开状态前拒绝。请使用独立库和数据目录，或明确设置 `QWEN_MANAGED_LOCAL_ALLOW_SHARED_DB=1`。H2 不变。
- 直接从受管 npm 版本目录启动的 CLI 走已有手动更新流程。稳定入口选择特定版本不算固定入口。
- 在 Spring 启动前用实际 JAR 迁移资源检查 MySQL，不在外部 manifest 重复维护版本。原准入仍是最终裁决。仅确定的未来迁移不兼容或校验和不匹配阻断重试。私有目录下的 `startup-blocker.json` 绑定数据库目标和 JAR 指纹。外部修复后删除它重试；更换 JAR 自动重试。没有预检的旧 JAR 保持原校验。外部管理器仍可能重启 Node。

## 验收

测试受保护库和隔离库、手动和正常更新、未来不兼容及兼容迁移、校验和错误、相同条件阻断重试及换 JAR 恢复。阻断记录不存凭据或日志片段。
