# CI 测试构建跳过 gzip 体积估算

[English](2026-12-13-ci-vite-size-reporting.md) | [简体中文](2026-12-13-ci-vite-size-reporting.zh-CN.md)

[一次 Linux 构建](https://github.com/QwenLM/qwen-code/actions/runs/49111085557/job/151073948601) 中，Web Shell 应用、组件库、转录页和 Insight 共输出 564 条 gzip 体积估算。CI 使用其产物，但没有用这些估算执行体积门禁。

通过现有测试构建标记关闭 Vite 压缩体积报告，保持代码压缩、分块警告、制品压缩和发布构建不变。需要估算数据时仍可使用常规构建。

验证测试构建重建时四次估算均消失、常规构建保留报告，且两种模式产物一致。需对比缓存未命中情况相同的运行后才能判断耗时变化。撤销配置开关即可恢复估算。
