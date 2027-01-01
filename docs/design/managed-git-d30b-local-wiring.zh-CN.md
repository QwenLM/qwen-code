# D30b-1：受监督本地 Git 命令生产装配

[English](managed-git-d30b-local-wiring.md) | [简体中文](managed-git-d30b-local-wiring.zh-CN.md)

## 边界

D30b-1 在 D30a（`WorkspaceGitCapabilities`）、D28（`WorkspaceGitMutations`）与 D29（`LocalGitSupervisor`、`WorkspaceGitWitness`、`WorkspaceGitLocalRunner`）之上完成本地 Git 检出的 Spring Bean、提供方工厂、服务准入和配置说明装配。不依赖任何 Clone 专属类、选项、定时任务或网络中继；未接入独立作业处理方时，Clone 操作保持返回 `409 workspace_git_unsupported`。不新增路由、OpenAPI 契约、数据库迁移或全局写开关。

## 装配与准入

`ManagedWorkspaceGitConfiguration` 注册单一 `WorkspaceGitService` 同时实现 `WorkspaceGitCapabilities` 与 `WorkspaceGitCommands`，并保证检出停止见证空安全且与 `cloneJob()` 日志条目严格隔离。`ManagedLocalGitConfiguration` 经 `RuntimeProviderRegistry` 对接选中的 `local-process` 工厂（`LocalRuntimeProviderFactory`）。

检出命令要求：

- Linux `local-process` 为 Broker 配置 `cgroup-root`，为 Git 监督器单独委派专用的 `git-cgroup-root`。两个目录都必须使用规范绝对路径，且不能相同或互相嵌套。缺少 Git 专用目录或目录重叠时，检出命令和提示保持关闭，Broker 继续使用原有目录。
- 整文件系统只读 `private-rootfs`（含非符号链接 `/checkout` 挂载点）、已验证恢复、`session` 隔离、与镜像分离的独占创建根，且未启用物理进程池、外部伴随、本地目录导入、额外挂载或 SSH。
- 精确配置 `git-index-context`（完整绑定摘要）、`git-index-physical`（物理键小写 SHA-256 十六进制）、`git-index-actor` 以及逗号分隔且无重复的 `git-index-operations` 允许列表，必须包含 `preview`（引用写入还须包含 `refs`；`switchBranch` 仅在工作区级显式 opt-in 时可用，见 [D76](managed-git-d76-switch-wiring.zh-CN.md)，永不含 `clone`）。
- 执行器与日志停止验证共用同一 `WorkspaceGitWitness`，拒绝自证执行器（`runner == verifier`），并核验各启用操作族的 Worker v1 能力。

配置、提示与检出命令均取执行器操作和 `WorkspaceGitCapabilities.ALLOWED_OPERATIONS` 的交集。各工作区独立保存不可变提示快照，不能用作授权凭证。执行时用户、目录、绑定摘要和物理身份仍须匹配。
发现接口按默认目录生成提示，符合准入条件的已创建工作区默认目录为 `.`。对子目录（如 `src`）的授权仅适用于该目录的直接请求，根目录摘要不显示这些提示。

服务端复用 `WorkspaceGitLocalRunner.REF_WRITES` 和 `requireCapabilities`，使准入与执行遵循同一套规则。执行器对检出目录和 `.git` 均核对当前与旧版身份。派发前拒绝时，编排器先调用 `cancel` 再索取 `notDispatched` 证明；`proof` 仅读取见证状态。

发现调用遇瞬时故障时降级为空提示；直接命令在围栏内复验授权与挂载版本，并保留 `workspace_busy` 与瞬时 I/O 503 等可重试拒绝，不误判为不支持或撤权。因私有 LOCAL 提供方无法隔离链接工作树，Session 工作树命令保持禁用。

## 供 Clone 分层使用的稳定接口

为保持 Spring Bean 依赖无环并避免重复实现隔离与日志装配，D30b-1 暴露三处稳定扩展接缝，由后续 **D30b-2** Clone 装配切片消费（分支 `feat/managed-git-d30b-2`）：

- `LocalRuntimeProviderFactory.requireGitIsolation(ManagedAgentSettings)`：包级本地运行时隔离检查，返回 Git 专用 cgroup 根目录，由本地工厂传给监督器。
- `ManagedWorkspaceGitConfiguration.JobStopVerifier`：可选 `@FunctionalInterface`，仅处理 `WorkspaceGitJournal` 中 `entry.cloneJob()` 条目（缺省返回 `false`，绝不回退检出 `StopVerifier`）。
- `ManagedWorkspaceGitConfiguration.JobCommands`：可选 `@FunctionalInterface`，仅处理 `WorkspaceGitService` 的 `clone*` 操作（缺省返回 `409 workspace_git_unsupported`，接入不会开启检出面）；D30b-2 提供该 Bean 及 `JobStopVerifier`。

## 验证

在 D36 窗口执行 `ManagedLocalGitConfigurationTest`、`ManagedWorkspaceGitConfigurationTest`、`WorkspaceGitProjectionTest`、`ManagedWorkspaceGitControllerTest`、`WorkspaceGitLocalRunnerTest`、`WorkspaceGitMutationsTest`、`ModuleArchitectureTest`、`SurfaceRegistryGateTest`、`ClassSizeRatchetTest`、`StarterHostTest`、双 Checkstyle 门禁、SpotBugs、Java 编译后的配置参考校验以及 Linux 真实隔离端到端验收。
在 Linux 上同时运行 Git 探测和另一个工作区的托管 Runtime，确认两者分别位于各自配置的根目录下，且清理 Git 进程后 Runtime 仍正常运行。
