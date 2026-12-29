# 纯 Managed 模式显式注册工作区

[English](managed-only-workspace.md) | [简体中文](managed-only-workspace.zh-CN.md)

## 问题与范围

此前 `qwen serve` 和 `qwen daemon start` 在 `--managed --managed-only` 模式下都拒绝 `--workspace`，用户必须手动注册。支持重复指定已有目录的绝对路径，不启动旧 daemon，不导入启动目录或历史。

## 设计与约束

若文件系统解析结果与 CLI 规范路径指向不同目录，则拒绝该路径。工作区 ID 按幂等键复用，不根据其他调用者的显示名称或相对目录匹配。

- `packages/serve/src/managed-local-frontdoor-options.ts` 只保留显式输入。`managed-local-serve.ts` 在启动服务栈前校验全部路径，按规范路径去重并拒绝嵌套。双轨校验不变。
- 保留默认工作区初始化和独立的通道配置。与 `managed-local-channels.ts` 共用签名 `workspaces/create` 准入，由 Java 决定目录策略和路径复用。网关启动前逐个注册，拒绝即中止，不回退；已注册项保留，可安全重试。

## 后台启动与重启

`support/commands/daemon.ts` 按前台规则校验并转发显式路径，不改变调用者的 cwd，不选择主工作区。`managed-local-gateway.ts` 将规范路径单独写入 `daemon-discovery.ts` 的 `managedOnlyWorkspaces`。`daemon-managed.ts` 只回放该列表：旧记录无此字段，其 `startupWorkspaces` 指向内部存储。停服前再次校验，Java 准入仍在新进程启动后执行。验证从另一目录重启、目录丢失时旧进程存活，以及旧记录不回放目录。

## 验收与待决问题

验证 CLI 解析、非法输入在拉起进程前失败、两个目录加重复项跨启动复用、省略参数、不监听旧服务及通道默认值不变。前台启动无待决问题。
