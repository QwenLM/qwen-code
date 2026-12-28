# Managed Agent OpenAPI 布局

[English](managed-openapi-layout.md) | [简体中文](managed-openapi-layout.zh-CN.md)

## 决策

本拉取请求基线的契约为 1,050,326 字节。堆叠基线引入的 `ManagedAgentApiContractTest.openApiDocumentFitsGitHubInlineContentLimit` 要求其保持在 1,048,576 字节以下；GitHub 默认 Contents API 也在该体积停止返回内联内容（`encoding: none`）。保留所有描述和引用关系，同时将文档控制在该上限以内。仅含标量的短对象（值为字符串、含负数的数字、布尔值或 null）若折叠后整行（含尾随逗号）不超过 80 列，则写成单行，再运行仓库 Prettier；Prettier 也会合并折叠后可放下的数组，因此部分数组同样变为单行。较大结构保持展开；重新展开这些叶子对象会消耗节省的空间。

## 验证

版本门禁比较去除首尾空白的文本，因此仅将 `info.version` 从 `1.182.0` 升至 `1.182.1`。两份文档均须拒绝重复键，在内存中恢复旧版本后比较全部解析值及原始词法单元。要求 WebShell 生成结果逐字节一致，消费端测试、格式及版本检查通过。结果为 950,568 字节，距 1,048,575 字节上限余 98,007 字节，且不再有符合规则却仍展开的纯标量对象。后续 API 变更须重新测量体积并单独升版。
