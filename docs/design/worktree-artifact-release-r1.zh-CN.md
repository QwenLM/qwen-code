# 工作树构建产物释放（R1）

[English](worktree-artifact-release-r1.md) | [简体中文](worktree-artifact-release-r1.zh-CN.md)

## 问题与边界

关联 Git 工作树在不再活跃后可能仍保留可丢弃的构建产物。现有 C1 storage preview 仍是只读观测 API，本设计不修改它。R1 增加显式的“预览后确认”释放操作；不删除工作树、不检查任意仓库、不增加 Hibernate，也不引入调度器。

R1 仅支持 **Linux 主机**：所有者进程核验需要扫描 `/proc/<pid>/cwd`，以证明删除构建产物前没有宿主进程仍在使用该关联工作树。在非 Linux 主机（macOS 和 Windows）或开启 execution sandbox 时，守护进程不广播条件能力 `workspace_git_worktree_artifact_release`，Web Shell 据此隐藏释放入口而不展示必然失败的按钮。非 Linux 主机上直接调用释放路由会按 fail-closed 原则返回 `409` 及 `blockReason: 'worktree_process_unknown'`；沙箱守护进程则把这些未列入允许清单的释放路由按不支持的操作拒绝。macOS/Windows 的跨平台所有者进程探测留待后续切片实现。

## 范围

R1 仅覆盖未开启 execution sandbox 的 Linux 主机上，Git 列出的关联工作树中的 `dist` 和 `packages/*/dist` 条目。操作通过以下接口提供：

- `POST /workspaces/:workspace/git/worktrees/artifacts/release/preview`
- `POST /workspaces/:workspace/git/worktrees/artifacts/release`

守护进程仅在 Linux 主机且未开启 execution sandbox 时广播条件能力 `workspace_git_worktree_artifact_release`。SDK 通过 `WorkspaceDaemonClient` 暴露这两个操作，Web Shell Git 工作树对话框仅在该能力存在时展示释放控件，并呈现预览、确认、过期、阻断、错误和成功状态；同时在预览、确认和执行进行中禁用行上的释放触发按钮，防止正在进行的确认或执行反馈被覆盖丢失。

## 设计

路由通过 `resolveTrustedRuntime()` 解析所选工作区，并使用当前仓库列表与 ownership 串行化语义。主工作树、bare/prunable/locked 工作树、登记为工作区所有的工作树、有活跃会话的工作树、仍有所有者进程的工作树、存在 Git 操作或 index lock 的工作树、状态脏或未知的工作树、Git 身份不一致的工作树，以及任何无法证明安全的候选项都会被拒绝。

只有满足以下条件的候选项才可删除：它是所选工作树内的普通非符号链接文件或目录，位于同一文件系统挂载点，经 Git ignore 且未被跟踪，并且没有被可丢弃路径策略保护。预览记录文件指纹、Git 身份、运行时和代次，并在五分钟后过期。执行会重新检查所选运行时、代次、身份、ownership 和指纹，然后只删除计划中的候选项。计划只能成功执行一次；首次成功释放后再次执行会明确返回空操作。

预览是只读的。候选目录不能位于嵌套 Git 检出或挂载点下。确认面板同时展示目标工作树和产物的相对路径。执行时在首次删除前比对所有候选根目录及其子项，并在扫描后再次检查新注册的工作区、会话及占用进程。

执行使用与工作树 remove 相同的 strict mutation middleware 和 repository turn，并以当前仓库 serialization 与 `takePruneTurn()` 为键。普通移除在获得执行权后检查工作树状态，包括被 Git 配置隐藏的未跟踪文件。

Wire 响应使用 `blockReason` 表示阻断检查和过期计划。过期执行返回 `blockReason: 'release_plan_stale'`；Web Shell 同时兼容 HTTP 错误 envelope 中的 `body.code` 和 `body.blockReason`，两者都存在时按 stale block reason 识别。

## 验证

- Serve 路由测试使用规范化路径（`realpathSync`）的临时 Git 仓库，将依赖 Linux `/proc` 的成功路径与并发测试限定在 Linux 运行，同时跨平台覆盖平台守卫与非 Linux fail-closed（`409 worktree_process_unknown`）行为，并验证预览不修改文件、执行、重复执行、计划变化拒绝、tracked 和符号链接保护、活跃会话保护、Git 操作与锁保护，以及关闭代次行为。
- 能力契约测试验证 `workspace_git_worktree_artifact_release` 注册、Linux 广播与非 Linux/execution sandbox 省略、协议文档一致性以及 Managed parity 条目。
- SDK 测试验证所选工作区 URL 构造、请求体、阻断结果类型、HTTP 冲突响应体，以及旧 daemon 的 404 行为。
- Web Shell 测试验证按能力控制释放入口显隐、`confirming`/`executing` 期间禁用行触发器、仅预览、加载/错误状态、阻断原因、二次确认、成功、stale `blockReason`，以及释放不会调用工作树删除。
- 运行定向 Serve、SDK 和 Web Shell 测试，然后运行根 `typecheck` 和必要的包构建。不使用 4170，也不扫描真实用户仓库。

## 验收标准

1. Release 路由与当前 C1 worktree preview 和当前 remove 路由并列注册，不能替换任一现有路由。
2. Release 与 remove 复用当前 repository serialization/ownership 语义。
3. 不引入 A1-A5 的 storage scan、dashboard、trend、retention 或 `DaemonGitWorktree.storage` API。
4. 预览绝不修改检出内容，执行不能删除 tracked、符号链接、跨挂载点或任何无法证明安全的内容。
5. `workspace_git_worktree_artifact_release` 仅在未开启 execution sandbox 的 Linux 主机上广播；非 Linux 主机 fail-closed，Web Shell 在能力缺失时隐藏释放入口。
6. SDK 类型和 Web Shell 接线暴露 Release 契约，并处理 stale `blockReason` 及确认/执行期间的行触发器禁用。
