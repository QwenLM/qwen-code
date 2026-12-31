# 延迟加载 Managed 启动器的 legacy 前门

[English](managed-only-lazy-serve.md) | [简体中文](managed-only-lazy-serve.zh-CN.md)

## 边界

`managed-local-serve.ts` 在 managed-only 模式下跳过 legacy 预热和启动，却为同步校验工作区导入 `run-qwen-serve.ts`。即使只有独立的 Hosted Harness 进程需要该模块，启动器也会依赖它。

## 决策

把校验器原样移到双方已使用的 `serve-option-validation.ts`，与错误类放在一起。保留原有具名导出，`RunHandle` 仅作类型导入。启动器入口只选择一次运行时：仅混合模式等待 legacy 模块导入，早于获取状态或创建子进程。复用该模块在 Java 启动期间预热并启动前门。保持校验顺序、重启检查、鉴权、清理和纯 legacy 行为。不改参数解析、Harness 或 JVM 默认值。

## 验证

用模拟子进程覆盖两种模式、工作区失败、沙箱路径转换、重启与关闭。检查分块打包图，并以服务启动前被拒绝的工作区观察真实 CLI 加载。要求 managed-only 启动器已加载的块中不再包含 legacy 实现，混合模式仍能访问它。允许保留共享依赖；内存和耗时影响有待后续验证，不作为验收条件。
