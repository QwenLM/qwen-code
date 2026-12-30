# 工作树构建产物释放（R1）

[English](worktree-artifact-release-r1.md) | [简体中文](worktree-artifact-release-r1.zh-CN.md)

## 问题与边界

关联 Git 工作树在不再活跃后可能仍保留可丢弃的构建产物。现有 C1 storage preview 仍是只读观测 API，本设计不修改它。R1 增加显式的“预览后确认”释放操作；不删除工作树、不检查任意仓库、不增加 Hibernate，也不引入调度器。

## 范围

R1 仅覆盖 Git 列出的关联工作树中的 `dist` 和 `packages/*/dist` 条目。操作通过以下接口提供：

- `POST /workspaces/:workspace/git/worktrees/artifacts/release/preview`
- `POST /workspaces/:workspace/git/worktrees/artifacts/release`

SDK 通过 `WorkspaceDaemonClient` 暴露这两个操作，Web Shell Git 工作树对话框展示预览、确认、过期、阻断、错误和成功状态。

## 设计

路由通过 `resolveTrustedRuntime()` 解析所选工作区，并使用当前仓库列表与 ownership 串行化语义。主工作树、bare/prunable/locked 工作树、登记为工作区所有的工作树、有活跃会话的工作树、仍有所有者进程的工作树、存在 Git 操作或 index lock 的工作树、状态脏或未知的工作树、Git 身份不一致的工作树，以及任何无法证明安全的候选项都会被拒绝。

只有满足以下条件的候选项才可删除：它是所选工作树内的普通非符号链接文件或目录，位于同一文件系统挂载点，经 Git ignore 且未被跟踪，并且没有被可丢弃路径策略保护。预览记录文件指纹、Git 身份、运行时和代次，并在五分钟后过期。执行会重新检查所选运行时、代次、身份、ownership 和指纹，然后只删除计划中的候选项。计划只能成功执行一次；首次成功释放后再次执行会明确返回空操作。

预览是只读的。执行使用与工作树 remove 相同的 strict mutation middleware 和 repository turn，并以当前仓库 serialization 与 `takePruneTurn()` 为键。这样可保留主干当前的 remove/仓库 ownership 语义，同时不改变 C1 storage preview。

Wire 响应使用 `blockReason` 表示阻断检查和过期计划。过期执行返回 `blockReason: 'release_plan_stale'`；Web Shell 同时兼容 HTTP 错误 envelope 中的 `body.code` 和 `body.blockReason`，两者都存在时按 stale block reason 识别。

## 验证

- Serve 路由测试使用临时 Git 仓库，验证预览不修改文件、执行、重复执行、计划变化拒绝、tracked 和符号链接保护、活跃会话保护、Git 操作与锁保护，以及关闭代次行为。
- SDK 测试验证所选工作区 URL 构造、请求体、阻断结果类型、HTTP 冲突响应体，以及旧 daemon 的 404 行为。
- Web Shell 测试验证仅预览、加载/错误状态、阻断原因、二次确认、成功、stale `blockReason`，以及释放不会调用工作树删除。
- 运行定向 Serve、SDK 和 Web Shell 测试，然后运行根 `typecheck` 和必要的包构建。不使用 4170，也不扫描真实用户仓库。

## 验收标准

1. Release 路由与当前 C1 worktree preview 和当前 remove 路由并列注册，不能替换任一现有路由。
2. Release 与 remove 复用当前 repository serialization/ownership 语义。
3. 不引入 A1-A5 的 storage scan、dashboard、trend、retention 或 `DaemonGitWorktree.storage` API。
4. 预览绝不修改检出内容，执行不能删除 tracked、符号链接、跨挂载点或任何无法证明安全的内容。
5. SDK 类型和 Web Shell 接线暴露 Release 契约，并处理 stale `blockReason`。
