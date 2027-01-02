# EXTERNAL 会话文本快照（A1-1）

[English](managed-external-text-snapshot.md) | [简体中文](managed-external-text-snapshot.zh-CN.md)

## 边界

预览只能证明可读，不能证明可提交。ManagedUserMessagePolicy 规范化普通附件，ManagedAgentService 控制附件能力，QwenHostedHarnessConnector 将内容转给 SDK。三者均未协商此引用。公开输入、能力、OpenAPI、上传和 Hosted 保持不变。文件正文不得拼入普通提示词。

## 内部契约

ExternalTextReferences 只接受一个封闭映射：相对会话工作目录的 `path`、`scopeRevision` 和 `sha256`（后两者均为 64 位小写十六进制）。租户、操作者和会话单独来自可信上下文。I/O 前后检查提交策略。WorkspaceFileStore 和 WorkspaceFilePreview 在派发前要求私有 EXTERNAL 所有权、有效绑定和匹配版本，读取后复核。校验返回路径、文件名、UTF-8 文本（1–24576 字节）、长度及摘要。绑定变化、无效文本或离线均拒绝，不回退。

解析和重试都是非事务入口：必须在 SQL 事务之外运行，事务已激活时拒绝。入队前冻结所选文本和身份。重试时在相同授权主体及当前作用域下复用不透明快照，不重新读路径。内容变化后重新解析必须失败。不设全局缓存，不写队列。公开提交前仍需定义 Hosted 结构化消费、原子准入和 JdbcManagedUserMessageStore 持久化命令重放；不得使用记录默认序列化持久化快照。本切片不覆盖进程重启重放。

## 验收

ExternalWorkspaceGitTest 使用 H2 和模拟传输验证严格输入、权限、绑定变化、离线、字节上限、稳定重试和普通输入拒绝。运行 ModuleArchitectureTest 和 ClassSizeRatchetTest。不宣称真实 Worker 或 Hosted 投递已验证。
