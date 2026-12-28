# Managed Agent OpenAPI 布局

[English](managed-openapi-layout.md) | [简体中文](managed-openapi-layout.zh-CN.md)

## 决策

契约原为 1,047,710 字节，距 1 MiB 仅余 866 字节。这是内联内容阈值，并非 OpenAPI 限制；`scripts/check-contract-open-prs.js` 支持更大的文件。保留所有描述和引用关系，同时将文档控制在阈值以内。仅含标量的短对象若能放进 80 列则写成单行，再运行仓库 Prettier。较大结构保持展开。重新展开这些叶子对象会消耗节省的空间。

## 验证

版本门禁比较去除首尾空白的文本，因此仅将 `info.version` 从 `1.181.0` 升至 `1.181.1`。两份文档均须拒绝重复键，在内存中恢复旧版本后比较全部解析数据。要求 WebShell 生成结果逐字节一致，消费端测试、格式及版本检查通过。结果为 949,086 字节。后续 API 变更须重新测量体积并单独升版。
