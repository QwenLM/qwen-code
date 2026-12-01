# Managed Agent 业务接入验收示例

[English](2026-11-26-managed-agent-extension-loading-example.md) | [简体中文](2026-11-26-managed-agent-extension-loading-example.zh-CN.md)

> **状态：** 三条必过主线与四个本地 Inline 辅助场景现已在本机 Docker 环境下全部端到端通过：
> - `external-files`：通过（9.41s，2 个 Session × 2 轮会话，共享外部 Worker 驻留及关闭／删除），报告位于 `.qwen/e2e-tests/managed-agent-example/qwen-ma-example-13326-778574/`；
> - `external-shell`：通过（15.52s，2 个独立 Session × 2 轮会话，含审批门控前台 `run_shell_command`、`tool-publication`、文件字节核验与排空关闭／删除），报告位于 `.qwen/e2e-tests/managed-agent-example/qwen-ma-example-650-784695/`；
> - `packaged-skill-suite`：通过（5.08s，采用上游 `#18114` 外部 Workspace Worker 的 `developer-process-group` 模式与预注册 `AgentDefinition`，完成真实 `ManagedExtensionSource` 编译、显式版本升级 `1.1.0`、幂等冲突拒绝、原生 Pin 激活、`external-worker-1` 容器内真实直接 Skill／Suite Skill／stdio MCP 调用、幂等重放与完整 v2 关闭／删除），报告位于 `.qwen/e2e-tests/managed-agent-example/qwen-ma-example-19614-794742/`；
> - 四个本地 Inline 辅助场景（`single-session`、`skill-loading`、`agent-definition`、`harness-tools`）：全部通过，报告位于 `.qwen/e2e-tests/managed-agent-example/qwen-ma-example-7167-800095/`。
>
> `external-shell` 现已可直接在 `dev/managed-agent` 上运行（`#18829` 已合入，合并后所有权加固见 PR #18850），而 `packaged-skill-suite` 当前依赖 PR #18847（Fixes #18833，外部扩展 Worker 上的预注册 `AgentDefinition` 准入、共享 `workspace` 隔离与 MCP 关闭恢复）。外部 Worker 上的 `developer-process-group` 监督已注册进程组且不依赖宿主 Linux cgroup v2（`cgroup.kill`），但不等同于 `linux-cgroup` 进程树隔离；完整独立镜像验收（`EXAMPLE_BUILD=1`）及必需 CI profile 仍为独立验收项。

## 目标

Example 是 `qwen-managed-agent-spring-boot-starter` 的一个小型 Spring Boot 消费方，不替代控制面，也不提供 UI。它让业务宿主在正式接入前，拥有一套可重复的验收测试，不要求 MQ、OSS 或外部模型凭据。

三条必过的主线使用刻意分离的部署 profile：

1. `external-files`：`external-workspace` 与 `hosted-workspace-external-files/1`、独立的官方 Workspace Worker、真实文件读写，以及两个 Session、每个两轮会话的关闭／排空／清理证据；
2. `external-shell`：`external-workspace`（`session` 隔离）、`hosted-workspace-external-shell/1` 与本地 `ToolPublicationObjectStore` SPI Bean 支撑的 `tool-publication`，验证审批门控前台 `run_shell_command`、文件读写、stdout 发布以及两个独立外部 Worker Session 之间的顺序接管；
3. `packaged-skill-suite`：`external-workspace` 与 `developer-process-group` 模式下的 `hosted-workspace-shell/1`（`#18114`），覆盖真实 `ManagedExtensionSource` 编译、明确包版本选择、精确原生 Package Pin 与摘要、预注册 `AgentDefinition`、在外部 Worker 容器内激活并调用直接 Skill／Suite Skill／部署 stdio MCP、幂等复用、冲突处理以及完整 v2 关闭／删除。

辅助的本地场景保留 Inline Skill、固定的 MCP 版本和 `run_shell_command`。这里才是目前 Hosted 的 Shell 工具名，不是 `execute_shell_command`。Inline 或本地执行证据不能代替上述任一主线的验收。所有 profile 都使用 `PRE_REGISTERED` Definition 输入，不激活不透明的整 Agent bundle，也不启用 `ManagedAgentDefinitionSource`。

## 部署与职责

应用依赖 Starter，同时显式导入 `ManagedAgentConfiguration` 和 `ManagedAgentWebConfiguration`。它需要公共 Session API 与内部 Hosted 连接，因而有意超出 Starter 只装配服务、默认不挂 Controller 的自动配置。业务组件仅位于 Example 自己的包路径下。

默认 Definition 选择 `hosted-workspace-shell/1`、`native-proof` 和一份精确的 `example-mcp`／`example-proof` 版本。输入模式是 `PRE_REGISTERED`，没有 `ManagedAgentDefinitionSource`，也不下载不透明的整 Agent bootstrap bundle。`example.extensions-enabled=false` 关闭扩展包执行，默认 Session 不传 `extensionPins`。

Maven 负责 Spring Boot 应用与 Local Runtime Provider。每轮 Docker Compose 都创建全新的 MySQL 8.4、Java 应用、真实 Hosted Harness／worker 和确定性模型。端口职责分开：

- 公共 Spring HTTP，以及只在宿主回环地址发布的 18080；
- 独立的 Spring 内部回环连接器 4181，承载 Session Store 和 Runtime Broker；
- 与应用共享网络命名空间的 Hosted 监听器。

最新 Broker 路由不再独占 4182。启用 Broker 且公共监听绑定非回环地址时，必须配置独立内部连接器；只导入公共 Web 配置却没有 Managed 配置属性，并不构成完整应用。

可信 Actor 请求头、固定 Workspace 授权和测试密钥是开发输入，不是生产身份或存储设计。

## 执行链

`ExampleDefinitionPreparation` 创建并回读精确的预注册 Definition。Example 的诊断接口暴露该记录和可选扩展 Pin，但不替代业务 API。黑盒场景通过公共 Session API 创建会话、查询事件、回答权限 Action 和执行生命周期操作。

执行顺序为：

```text
业务 Session 创建
  -> Managed Agent 持久化 Definition 与 Workspace 绑定
  -> 真实 Hosted Harness
  -> Runtime Broker / 本地 worker
  -> 确定性模型发出工具调用请求
  -> Hosted 与 Runtime 实际执行工具
```

模型只决定测试调用哪些工具，不伪造执行成功证据。Skill 正文和 MCP 结果来自 Runtime；文件与 Shell 的结果同时通过 Workspace 实物字节证明。这里不验证真实模型能否智能选择工具。

外部文件场景通过本地持久化注册保存租户绑定的 Provider 和物理存储身份，再物化 Workspace。官方 External Runtime Provider 接收 Broker 的 boot 文档，写入私有的注册日志，并启动 `node /app/dist/cli.js managed-runtime-worker --container-boot <boot.json> --port 43190`。`storageRef` 是对 Provider、物理 key、版本组成的精确元组按键名排序后的 JSON 计算 SHA-256，不能使用不同的字段插入顺序。Bootstrap 目录与 Workspace 必须是属主私有目录。原生 `read_file`、 `write_file` 完成后，还要从外部 Worker 容器独立读取真实文件字节，不能以模型回复代替。

官方 Worker 还使用 43191 作为 publication 端口。为避免真正的监听冲突，开发 Provider 自身使用 43192，由独立的 HTTP 反向代理容器在 43191 对 Broker 暴露。代理只转发 HTTP，不替代原生 Runtime 或 attestation。内部 HTTP 例外仅用于本次临时 Compose 私网，不代表生产安全方案。该夹具也不证明重启连续性、真实生产存储 Provider 或集群故障转移。

## 验收证据

| 场景               | 必须取得的证据                                                                                                                                                                                                                                         |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `single-session`   | Definition 回读、Workspace 绑定、一次真实文本模型请求、一条持久化 `turn.completed`、创建幂等重放，以及关闭、删除和鉴权后的 404 回读。                                                                                                                  |
| `skill-loading`    | 真实调用 `native-proof`、`EXAMPLE_NATIVE_SKILL_LOADED` 正文、工具完成事件和最终 `EXAMPLE_NATIVE_SKILL_TURN_OK`。                                                                                                                                       |
| `agent-definition` | Inline Skill 加固定 stdio MCP；真实 `resources/list`、`prompts/list`、`tools/list`，针对 `example-proof` 的一次 `tools/call` 和精确参数／返回。模型可见的包装函数名是哈希；必须根据其声明确认属于 `example-mcp` 与 `example-proof`，不能猜测别名子串。 |
| `harness-tools`    | `write_file` 创建指定 Workspace 文件；`read_file` 返回实际内容；`run_shell_command` 返回要求的 stdout 并生成另一个文件，后者通过 Example 容器独立检查字节。权限操作必须完成并产生 `decided` 回执。                                                     |

每个场景都要求创建幂等重放、重放不产生重复工作，以及完整关闭／删除清理。报告和 JUnit 位于 `.qwen/e2e-tests/managed-agent-example/<run>/<scenario>/`。缺少证据、JUnit 跳过／失败或清理未确认，`check-report.py` 都会判失败。

模型后续请求会携带前序 assistant 工具调用，因此工具观测按 `tool_call_id` 去重。不同调用 ID 不会被折叠，模型重试也不能被掩盖：驱动仍要求精确的模型请求次数，MCP 证据必须恰好有一次调用。报告在证据出现后才添加对应检查项，失败时同样保存完整模型请求和 MCP 日志。

## 快速开发反馈

从仓库根目录运行：

```bash
MAVEN_REPO_LOCAL=/tmp/qwen-managed-example-m2 \
  bash packages/managed-agent-server/verification/example-e2e/run-single-session.sh
```

`EXAMPLE_SCENARIO` 可只重跑一个失败场景。每次调用都重新生成模型 bundle 和 Example JAR，使用全新的周边容器而不重建整个镜像。当前 JAR、bundle 和模型制品由当前文件系统挂载，Compose 默认使用 `--no-build`；依赖保存在任务级缓存目录。

切换分支或修改共享 Java／CLI 源码后，必须通过 `EXAMPLE_BUILD_JAVA=1` 和 `EXAMPLE_BUILD_CLI=1` 显式刷新对应制品。依赖缓存或已有 bundle 本身不证明源码新鲜度，不能用后续绿色结果替代这一确认。源码内容指纹会自动刷新变化的 JavaScript 输入；Java、`packages/managed-agent-server` 与 `packages/sdk-java` 不会导致无关的 CLI 重建。asset-copy 配置不消费这些 Java 项目。日常迭代复用制品，不再每次重建完整 CLI。

本次最重要的误导性失败来自一个不完整的 MCP 夹具。它收到 `resources/list`，却只实现初始化、tools 和 ping，未捕获异常导致子进程退出；上层随后返回 `managed_mcp_binding_conflict` 并重试到模型超时。修正后的夹具实现空的 resources／prompts 列表，并在证据文件中记录后续未捕获异常。没有弱化或隐藏核心错误。

## 扩展包通道

`ManagedExtensionSource` 是业务方自行实现的 SPI，ID 为 `example`，含一份精确 Skill 和一份精确 Extension/Suite 引用。它校验租户、Actor 和 Workspace 归属，返回真实归档句柄、SHA-256 和输入流，不返回 native Pin 或伪造的激活回执。MCP 仍是部署方可信的 stdio 定义和精确 Definition Pin，不虚构 Source 的第三种 kind。

设置 `EXAMPLE_EXTENSIONS_ENABLED=1` 后，`ExampleDefinitionPreparation` 使用稳定幂等 key，通过 `ManagedExtensionPackageService.importSource()` 逐个导入原始包，由 Hosted 编译成不可变原生包。Example 再向驱动提供精确 Pin，驱动在 Session 创建的 `extensionPins` 字段中提交。

黑盒驱动也使用公开的 `source-imports` 接口。重放最初请求必须返回已完成的原包，不能再次打开 Source。明确以 `1.1.0` 作为直接 Skill 的 Source revision 导入更高 package revision，并提交给 Session；用原幂等 key 提交另一引用时必须返回 `idempotency_conflict`，不能覆盖原操作。激活快照必须与所选 ID、版本和摘要逐项一致。

在外部扩展 Worker 运行时上，`packaged-skill-suite` 还额外证明：

1. 预注册 `AgentDefinition` 对应的 `/v1/agents/sessions/{id}/extensions` 形成 active revision，包含两个精确的 ID、包版本和摘要；
2. `direct-proof:direct-proof` 返回 `EXAMPLE_DIRECT_SKILL_LOADED`；
3. `example-suite:suite-proof` 返回 `EXAMPLE_SUITE_SKILL_LOADED`；
4. 真实 MCP 发现和一次实际 `tools/call` 在 `external-worker-1` 容器内执行并返回要求的证据；
5. 原始 Source 在执行阶段不被再次打开；
6. Turn 完成、创建幂等重放及 v2 关闭删除清理全部成功。

扩展包 profile 采用上游 `#18114` 外部 Workspace 扩展执行链路：`external-workspace` provisioner、`hosted-workspace-shell/1`、`developer-process-group` 模式、`tool-publication`、绝对路径扩展缓存目录，以及独立 `external-worker` 容器（开启 `init: true` 避免 Worker 处于 PGID 1）并注入 `QWEN_MANAGED_MCP_CONFIG`。这让暂无宿主 cgroup v2（`cgroup.kill`）环境的业务宿主可以直接接入扩展包执行，而无需削弱本地 Linux 的 `linux-cgroup` 强制要求。

## 剩余边界

旧的本地 Inline 基线只证明每个 Session 使用一个预注册 Agent、每轮一个确定性 Turn，不能代替三条主线。`external-files` 证明两个 Session、每个两轮会话、退休后可驻留的共享 Worker、完成的关闭回执以及临时 Compose 环境的清理。正如[官方外部 Workspace 设计](2026-10-25-external-hosted-workspace.zh-CN.md#关闭与归属)所述，退休不要求 Worker 进程终止；SIGTERM 或崩溃不能当作 drain 证据。`external-shell` 证明两个 `session` 隔离外部 Worker 的完整生命周期、前台 Shell 审批、输出发布与顺序存储交接。`packaged-skill-suite` 证明预注册 `AgentDefinition` 在外部 Worker `developer-process-group` 模式下的扩展包 Skill／Suite／MCP 执行与 v2 关闭删除，但不代表具备 `linux-cgroup` 进程树隔离或在外部 Worker 上开放公开子 Agent。真实模型或 Provider 鉴权、生产存储凭据、并发负载、集群故障转移、独立完整镜像重建（`EXAMPLE_BUILD=1`）、扩展包内任意脚本资产及全部必需 CI profile 仍是独立验收事项；辅助能力或开发模式的通过报告都不能替代它们。
