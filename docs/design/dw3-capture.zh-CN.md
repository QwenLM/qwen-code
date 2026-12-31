# S14：另存已成功完成的临时工作流

[English](dw3-capture.md) | [简体中文](dw3-capture.zh-CN.md)

## 问题与来源

CLI 有 `/workflows`，没有 `/workflow save`。后台详情按 `s` 使用 `entry.script`。Web 任务状态没有脚本，`readSavedWorkflow` 解析当前定义，不是执行版本。日志、工具输入、结果、`sourceRef` 和 `scriptPath` 都不能证明当时执行的字节。

## 设计与边界

- `tasksSnapshot.ts` 和 `workflow-history.ts` 仅标记源码可用性，不暴露代码。仅归属当前会话、有源码且成功的未命名运行符合条件。逐次按会话过滤响应，保留项目共享历史原样。调用方 UUID 忽略大小写，其他 ID 精确匹配。
- 在 ACP 协议、桥、Serve REST 和 ACP HTTP/WS、SDK、CLI 扩展 `workflow-action`。`preview-run` 仅返回源码和摘要，`save-run` 必须带 `capture: { name, digest }`。两者要求绑定会话的客户端，沿用活跃会话所有者、信任、重置、迁移保护和运行变更锁。SSH 和执行沙箱不声明另存能力。CLI 再次检查归属和状态，依次检查注册表、校验过的同 ID 快照，最后仅查归属会话中尚未落盘的历史。可见的用户和祖先工作流也保留其名称。不读脚本路径、不上传脚本、不执行、不改变授权。
- `TasksStatusMessage` 仅在交互详情挂载 `WorkflowCapture`。显示完整源码、目标位置和内嵌密钥提醒。要求新名称和显式确认。复核摘要后调用 core `saveWorkflowScript`，仅项目级、不覆盖。成功后刷新命令。不复制参数、凭据、日志或结果。源码中写死的密钥无法可靠识别，若有应取消。
- 不做 S9 通用写入、不改 S11 列表和恢复。旧端没有源码信号时无入口。缺少归属、源码、预览过期和重名均拒绝保存。

## 验收与开放问题

验证注册表和快照身份、源码变化、拒绝和重复写入、保存字节、取消与切换会话。用 Chromium 检查窄屏深色和桌面浅色。无 S9 前置依赖；编辑或脱敏源码不在本片范围。
