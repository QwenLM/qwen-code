# 托管 Git D12a：索引操作与观测

[English](managed-git-d12-index.md) | [简体中文](managed-git-d12-index.zh-CN.md)

## 范围与前提

只读 Worker 无法预测或验证索引写入。仅迁移 `packages/serve/src/managed-git/index/` 下的 G8 引擎和测试。不改能力注册、bootstrap、HTTP、UI 或环境策略。本层不能独立验证检出边界：集成层必须授权，沿用上游路径与配置检查核实精确的规范化检出及 Git 元数据，并全程独占。不得直接使用客户端路径调度。拒绝位于 `root` 外的元数据（包括外部链接工作树）。默认使用 `/usr/bin/git` 和 `PATH=/usr/bin:/bin`；仅可信调用方可在上下文提供绝对路径 `gitExecutable`，请求数据不得指定。

## 审阅与执行

`run({root,signal}, input)` 返回 `{operation,data}`，其中 `data.v = 1`。`preview` 将 `previewId` 绑定到分支、HEAD、逻辑索引、本地身份建议、文件版本和暂存补丁。重命名两端分开处理。拒绝不支持的配置、冲突或游离状态、链接和托管路径。限制为 256 条变更路径、16 MiB 工作文件和 Git 每个输出流 2 MiB。

独占下重新计算并要求 `expectedHead` 和 `previewId`。`stage` 只使用所选整文件的已验证版本快照（含模式和删除），不重新打开路径。`unstage` 只从 HEAD 恢复所选索引项。`commit` 要求完整非空文本补丁、消息、显式一次性身份和以 UTC 纪元秒表示的 `commitTime`。只提交暂存树，不隐式暂存或写配置；有条件地更新 HEAD。非法输入、冲突与取消分别返回状态为 400、409 和 503 的错误。

## 预计算与结算

`plan(ctx,{phase,input,commitTime?})` 仅接收变更字段，仅提交时在 `input` 外传时间。`run` 在输入内使用相同时间。执行前持久化 `prepare` 的 `before` 和 `intended`。在私有索引和对象目录模拟，以原对象库为备用读取源，不推进引用。拒绝无变化的计划。证实停止后，`actual` 用原请求重新观测，不要求预览仍有效。比较 HEAD 和全部五项摘要：符号分支、逻辑索引、所选文件、引用和本地配置。仅凭 HEAD 无法证明成功。隔离、停止证明和未知结果处理仍由集成层负责。

## 验收

只在一次性仓库运行真实 Git。检查过期确认、暂存期间漂移、混合变更、字面路径、配置拒绝、不完整补丁和重复提交。逐项验证预演期间索引字节、对象清单、引用和 reflog 不变；执行后的观测必须符合预测并能识别后续漂移。
