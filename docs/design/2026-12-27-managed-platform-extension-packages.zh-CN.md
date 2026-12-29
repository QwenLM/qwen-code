# Hosted Session 中的平台 Hook 与 MCP server

[English](2026-12-27-managed-platform-extension-packages.md) | [简体中文](2026-12-27-managed-platform-extension-packages.zh-CN.md)

状态：[平台扩展包](#2-平台扩展包)和[内网开关](#3-访问内网的-http-hook)已实现。[chart 的外部模式](#1-chart-支持外部-worker)推迟。本文内容都还没有在真实部署上运行过。

## 问题

嵌入 Managed Agent 的平台，通常会给每个 Session 都带上自己的 Hook 和 MCP server。在本地 daemon 中，它们来自设置文件。Hosted Session 不读取设置文件，因此平台需要另一种交付方式。

四种类型都必须可用：`command` Hook、`http` Hook、stdio MCP server 和 HTTP MCP server。它们必须在调用方不提出要求的情况下进入每个 Session，调用方也不能把它们去掉。

用仓库的 Helm chart 部署时，目前做不到：

- chart 只提供 `local-process` Runtime。它只能在一个节点上运行一个 server 副本，升级前还要先关闭所有带工具的 Session。
- 在 Linux 上，该 Runtime 运行扩展包或 `command` Hook 时，需要可写的 delegated cgroup v2。容器中的 cgroup 默认只读。
- chart 没有用于 Worker manifest、扩展包和工具发布的配置项。

## 现状

现有两条路线。

| 路线                                                                     | Session 如何获得                                                      | 适用性                                                                             |
| ------------------------------------------------------------------------ | --------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Worker manifest（`QWEN_MANAGED_HOOK_CONFIG`、`QWEN_MANAGED_MCP_CONFIG`） | 由 AgentDefinition 固定某个条目。每个条目写明唯一的租户和 Workspace。 | 不合适。Workspace 在运行时创建，平台无法提前列出。`command` Hook 仍然需要 cgroup。 |
| [扩展包](2026-10-24-managed-extension-packages.zh-CN.md)                 | 按 Workspace 发布，创建 Session 时用 `extensionPins` 选择。           | 合适。一个包可以携带全部四种类型，修订版本不可变，凭据保存在加密设置中。           |

外部 Worker 以 `developer-process-group` 模式运行扩展包，不需要 cgroup（[设计](2026-11-22-external-workspace-extension-execution.zh-CN.md)）。

默认选择机制目前只支持 Skill（[设计](2026-11-18-managed-skill-defaults.zh-CN.md)）。它不能满足平台 Hook 的需要，原因有三个：

- 目录只接受 `skill` 类型的引用。
- 导入使用调用方的权限。调用方不是 Workspace operator，或者不在 `allowed-actors` 中时，得到的 Session 没有默认项，也没有报错。
- 调用方传 `extensionPins: []` 就会关闭默认项。

## 决策

把平台的 Hook 和 MCP server 做成扩展包交付，并在外部 Worker 上运行。这包括四个部分，每个部分都可以单独交付。

### 1. chart 支持外部 Worker

推迟到有独立 chart 部署需要时再做。把 server 嵌入自己 Java 应用的平台不使用 chart。它通过自己的 `ExternalRuntimeClient` bean 启动 Worker，因此不需要 provider URL。

需要时，增加 `runtime.mode`，取值为 `local`（默认，即当前行为）和 `external`。在 `external` 模式下，chart 会：

- 设置 `external-workspace` provisioner，包括 provider URL、provider ID，以及来自 Secret 的 token；
- 启用 Workspace 文件和 Shell、扩展包、`developer-process-group` 模式的扩展执行，以及工具发布；
- 不创建 Runtime PVC，不设置节点亲和性，并允许多个 server 副本；
- 缺少 provider URL、发布存储或扩展包存储时，在渲染阶段失败。

部署方仍需提供三样东西：

- **provider 服务。** 它实现现有的 `provision`、`observe` 和 `reattach` 调用，并负责启动 Worker。按照 [provider 设计](2026-10-23-external-runtime-provider.zh-CN.md)的决定，它不放在本仓库中。
- **对象存储**，用于保存工具输出。
- **扩展包归档的共享存储。** server 有多个副本时，每个副本必须读取同一个目录，否则部署方必须提供 `ExtensionArchiveStorage` bean。

### 2. 平台扩展包

已实现。平台扩展包由一份部署级列表指定。每个新 Session 都会获得这些包。

- **来源。** `qwen.managed-agent.extensions.platform-packages-file` 指定一个 JSON 文件，其中列出包归档及其确切修订版本。server 只在启动时读取一次，列表无效时无法启动。嵌入方也可以用 `ManagedPlatformPackageSource` bean 提供同样的列表，它会取代文件。
- **权限。** 导入以部署的身份执行，而不是调用方的身份。调用方的权限只针对调用方自己的 pin 检查，因此普通用户无需扩展管理权限即可获得平台扩展包。调用方不能导入平台扩展包，也不能修改它的设置，有扩展管理权限的操作员也不行。
- **设置。** 扩展包的设置（例如凭据）按 Workspace 加密存储，pin 会写明设置的修订版本。部署通过文件（例如来自 Secret）提供这些值，导入时先把它们保存到 Workspace，再固定 pin。值变更后会产生新的设置修订版本，并进入新 Session。
- **选择。** 无论调用方选择了什么，包括空列表，都会加上平台 pin。创建时，调用方对同一扩展 ID 的 pin 会被拒绝。两类 pin 都计入现有的 32 个上限。合计超出时不创建 Session，也不会为了腾出位置而丢弃任何 pin。
- **后续变更。** 修改 Session 扩展的请求带的是完整的新列表。它必须原样重复该 Session 的每一个平台 pin。缺少某个平台 pin，或者指向另一个扩展包修订版本或设置修订版本时，请求会以 409 拒绝。用户仍可用现有的 MCP 设置在自己的 Session 中停用单个 MCP server，Hook 不受影响。
- **失败。** 平台扩展包无法导入时，不创建 Session。工具 profile 不能运行扩展时，同样不创建 Session。Session 悄悄缺少平台 Hook，正是本设计必须避免的故障。
- **子 Agent。** 带有平台扩展包的 Session 没有子 Agent，也不会向模型提供启动子 Agent 的工具。如果允许，本地和 SSH Worker 上的内置子 Agent 启动时不带父 Session 的扩展包，执行工具时就不会触发平台的 Hook。等内置子 Agent 能继承父 Session 的扩展包后，可以放开这项限制。
- **升级。** 新修订版本只进入新 Session。已有 Session 保持开始时的修订版本，与目前所有扩展包一致。

没有配置列表时，行为不变。

### 3. 访问内网的 HTTP Hook

已实现。`http` Hook 的目标是私有、链路本地或共享地址时，Worker 会拒绝执行。扩展包中的 Hook 总是失败即拦截，因此这次拒绝会拦住该 Hook 所保护的操作。回环地址始终允许。地址只在发送请求之前检查一次，如果主机名的 DNS 结果在这期间发生变化，请求仍可能到达本应拒绝的地址。因此无论是否打开下面的开关，真正的边界都必须是 Worker 的网络策略。

在 Worker 的环境中设置 `QWEN_MANAGED_HOOK_ALLOW_PRIVATE_NETWORK=true`，会对该 Worker 上的所有 `http` Hook 解除这项限制。`169.254.169.254`、`100.100.100.200` 和已知的元数据主机名始终拒绝；其他元数据地址（例如 AWS 的 `169.254.170.2` 和 `fd00:ec2::254`）必须由 Worker 的网络策略拦截。不在拒绝范围内的地址（例如 Oracle Cloud 的 `192.0.0.192`）从来不会被拒绝，因此即使不打开开关也要由网络策略拦截。HTTP MCP server 从来没有这项限制。

开关属于 Worker，而不属于扩展包，因为 Workspace operator 可以发布扩展包，但不应能为它们开放网络。曾考虑过允许主机列表，最终没有采用：同一个 Worker 上的 Shell 命令和 HTTP MCP server 本来就能访问网络策略允许的任何地址，因此这样的列表并不构成边界。

### 4. 验收

外部 Worker 的设计记录了 Skill 脚本、MCP 工具和 `command` Hook 的一次成功运行。`http` Hook 和失败恢复没有记录。迁移真实流量之前，要在外部 Worker 上用平台扩展包运行以下矩阵。运行环境必须是流量将来所在的环境。对嵌入 server 的平台来说，就是它自己的预发环境。

| 场景                               | `command` Hook | `http` Hook | stdio MCP | HTTP MCP |
| ---------------------------------- | -------------- | ----------- | --------- | -------- |
| 放行或成功                         | 必须           | 必须        | 必须      | 必须     |
| Hook 拦截，或工具返回错误          | 必须           | 必须        | 必须      | 必须     |
| 超时，之后下一个 Turn 正常         | 必须           | 必须        | 必须      | 必须     |
| 运行中取消                         | 必须           | 必须        | 必须      | 必须     |
| Worker 空闲时重启，之后下一个 Turn | 必须           | 必须        | 必须      | 必须     |
| Worker 在运行中被杀掉              | 必须           | 必须        | 必须      | 必须     |

最后两行指的是 Worker 进程原地重启：仍在同一个容器中，使用原启动文档和原 endpoint，并保留扩展包缓存。最后一行的执行结果按设计可以保持未知。运行必须证明该 Turn 可以取消，并且 Session 之后仍可使用。此后该 Session 无法关闭，这是[已知限制](managed-external-reattach.zh-CN.md)。

平台也可能为了节省资源而暂停或删除空闲容器。平台必须把尚未结束的 Turn 视为正在使用。两种情况不同：

- **暂停。** Worker 恢复后必须使用原启动文档、原 endpoint 和原扩展包缓存。这样它就是“Worker 空闲时重启”这一行，矩阵必须用真实的暂停来运行。
- **删除。** 这就是失去容器，见下文。

失去容器是另一种情况。server 不会自行恢复：

- **容器已消失。** server 不会自行启动替代者。嵌入方证明容器已终止后，可以[结清原绑定](2026-11-21-external-binding-settlement.zh-CN.md)。这要求 Workspace 空闲，并且存储登记为 ephemeral。目前还没有运行记录证明带平台扩展包的 Session 之后能在新的 Worker 上使用工具。
- **容器在工具运行时被强制终止并重启。** 该调用的结果会一直未知。取消无法结束该 Turn，同一 Worker 上的其他 Session 也无法启动工具。

验收运行必须记录容器丢失的频率、用户看到的现象，以及平台如何清理。只应在 Worker 上没有工具正在执行时替换容器。

## 适用范围

平台扩展包不依赖 Worker 的类型。本地和 SSH Worker 也能运行，但在 Linux 上需要 delegated cgroup。这里选择外部 Worker，是因为容器默认没有这个条件。

有两项限制是有意为之，以后可以用可选字段放开，不影响已有配置：

- **整个部署共用一份列表和一组设置值。** 不同租户需要不同 Hook 或凭据的宿主不在支持范围内。
- **不豁免不能运行扩展的 Session，** 例如只有文件工具的 Session。从严开始是安全的方向：如果以后才收紧规则，依赖“Session 可以没有平台 Hook”的部署就会受到破坏。

本地 CLI 和 `qwen serve` 不在范围内。

## 顺序

1. 内网开关。已完成。
2. 平台扩展包。已完成。
3. 在嵌入方平台的预发环境中，用它的真实扩展包运行验收矩阵。
4. chart 的外部模式，仅在有独立部署需要时才做。

## 约束与风险

- **隔离较弱。** `developer-process-group` 停止的是已登记的进程组。离开进程组的子进程（例如使用 `setsid`）可能存活。对平台自己维护的 Hook 和 MCP server 来说可以接受。它不是运行不可信代码的沙箱。
- **内存。** 每个 stdio MCP 连接会额外保留一个约 44 MB 的 Node 启动进程（[测量](2026-10-19-mcp-stdio-containment.zh-CN.md)）。
- **首个 Turn。** 扩展包在第一次模型调用之前安装。使用平台真实扩展包时的耗时还没有测量。
- **SSH Worker。** 它在启动时清除所有 `QWEN_MANAGED_*` 变量，因此内网开关在那里不生效。
- **影响面。** 一个有问题的平台扩展包会让整个部署无法创建新 Session。新修订版本要先发布到预发部署，并保留上一个归档，以便列表可以指回去。

## 验收标准

- 没有扩展权限的用户创建 Session 且不传 `extensionPins`，平台的 Hook 和 MCP server 在首个 Turn 中可用。
- 传 `extensionPins: []` 或带上调用方自己的扩展包时，结果相同。
- 去掉平台扩展包的请求被拒绝。
- 平台扩展包缺失或导入失败时，不创建 Session。
- 没有配置列表时，创建 Session 的行为与之前相同。
- 第 4 节的矩阵有运行记录，工具运行时容器被强制终止的情况也有结果记录。
- 如果平台会暂停或删除空闲容器，同一个 Session 的下一个 Turn 必须能重新使用它的 Hook 和工具：暂停后在原 Worker 上，删除后在新的 Worker 上。
- chart 增加外部模式时：`runtime.mode: local` 渲染出的 manifest 与之前相同。

## 待定问题

- 平台删除空闲容器之后，上述结清方式是否足以让带平台扩展包的 Session 在新的 Worker 上继续？它要求存储登记为 ephemeral。如果平台以其他方式登记存储，就需要单独设计。
- 平台目前是否已经自己为 Session 选择扩展包？如果是，应由这份列表取代原来的选择，因为调用方对平台扩展包的 pin 会被拒绝。
