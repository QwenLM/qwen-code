# DW1：普通 Daemon Session 向同实例 Managed Agent Workspace 委派任务设计

[English](daemon-to-managed-delegation.md) | [简体中文](daemon-to-managed-delegation.zh-CN.md)

状态：切片 1 已实现（切片 2–3 提案中；日期：2027-01-01）。
实证核对基线：`main` @ `4d84132a57c`。
相关设计：
[跨 Workspace 子会话设计](2026-11-16-cross-workspace-sub-sessions.zh-CN.md)、
[跨实例子会话设计](2026-12-02-cross-instance-sub-sessions.zh-CN.md)、
[Managed Agent 跨 Workspace 任务委托与会话跟进设计](2026-12-29-managed-cross-workspace-delegation.zh-CN.md)。

## 1. 问题背景、现状边界与复用点

### 1.1 场景与当前失败原因

当以混合模式通过 `qwen serve --managed`（不带 `--managed-only`）部署 Local Managed Agent 时，同一个 Web Shell 前门同时承载两类工作区：

1. **普通 Daemon Workspace**：绑定到宿主机本地目录（例如 macOS 本地仓库），由本地 `qwen --acp` 子进程运行。
2. **Managed Agent Workspace**：归属同实例 Java 控制面（`packages/managed-agent-server`），包括通过 Personal Worker 接入的 External Workspace（例如 `orangepi5plus`、`orangepi6plus`，Workspace ID 形如 `pw_<16 hex>`）。

当前，普通 Daemon Session 调用 `create_sub_session` 时，launcher 仅在 daemon 本地的 `WorkspaceRegistry`（`packages/serve/src/create-sub-session.ts` 中的 `createSubSessionWorkspaceIndex`）里解析 `workspace` 参数；一旦传入同实例 Managed Workspace，会立即报错 `No registered workspace matches ...`。而指定 `daemon` 参数则只路由到 `DaemonLinkStore`（`packages/serve/src/daemon-link-client.ts`）中已配对的远端实例。结果是普通 Daemon Session 无法在不把远程目录注册成 Mac 本地目录（既不可能也不安全）、也不靠人手工切会话的情况下，将任务委派给同实例 Managed Workspace。

### 1.2 实证核对的运行时与信任边界（`c0e750e1303`）

| 层次                                                       | 实证实现位置（`c0e750e1303`）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | 运行时与身份模型                                                                                                                                                                                                                                                                                                                                                                                          | 信任与凭据边界                                                                                                                                                                                                                                                                                                                                                                                    |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 普通 Daemon Session 与子会话链路                           | `packages/core/src/tools/create-sub-session.ts`、`packages/core/src/tools/sub-session-query.ts`、`packages/qwen/src/acp/daemon-sub-sessions.ts`、`packages/acp-protocol/src/child/families/sub-sessions.ts`、`packages/acp-bridge/src/bridgeClient.ts`、`packages/serve/src/create-sub-session.ts`、`packages/serve/src/sub-session-task-registry.ts`、`packages/serve/src/sub-session-results.ts`、`packages/serve/src/routes/session.ts`                                                                             | 每个本地 `WorkspaceRuntime` 运行本地 `qwen --acp` 子进程，以 `daemonWorkspaceHash`（`core.hashDaemonWorkspace`）标识。并发上限为 `MAX_CONCURRENT_SUB_SESSIONS_PER_CALLER`（16）与 `MAX_CONCURRENT_SUB_SESSIONS_TOTAL`（24）。                                                                                                                                                                             | 可能运行未受信任或受信任的本地仓库代码，由 `isTrusted(bridge)` 守卫；不持有任何 Managed 签名密钥或运维 Token。                                                                                                                                                                                                                                                                                    |
| `qwen serve --managed` 混合前门与 Loopback 控制面          | `packages/serve/src/managed-local-serve.ts`（`runManagedLocalServe`）、`packages/serve/src/managed-local-frontdoor-options.ts`、`packages/serve/src/managed-local-web.ts`（`ManagedLocalWebOptions`、`mountManagedLocalWeb`、`parseManagedLocalJavaUrl`）、`packages/serve/src/managed-local-signed-headers.ts`（`signedManagedHeaders`）、`packages/serve/src/managed-local-fork.ts`、`packages/serve/src/managed-local-worker-management.ts`、`packages/serve/src/run-qwen-serve.ts`、`packages/serve/src/server.ts` | `runManagedLocalServe` 启动 loopback Java 控制面（`javaUrl = http://127.0.0.1:<javaPort>`）、Hosted Harness 以及可选的 Worker Gateway / Personal Worker，并将 `managedLocalWeb` 仅通过进程内存传入 `runQwenServe`。`managed-local-frontdoor-options.ts` 强制要求 `--team` 必须搭配 `--managed-only`，因此混合模式恒为单人本地部署（`schemaVersion === 1`，固定 `tenantId` 与 `actorId = 'local-user'`）。 | `signingKey`（`QWEN_MANAGED_AGENT_AUTH_SIGNING_KEY`）、`workerManagement.managementToken` 与 `localOps.operatorToken` 严格驻留在 `packages/serve` 进程内存中。对 Java 的请求通过 `qwen-broker-auth-v1` HMAC-SHA256 签名（`X-Qwen-Tenant-Id`、`X-Qwen-Actor-Id`、`X-Qwen-Signature-Timestamp`、`X-Qwen-Signature`），由 `SignatureAuthFilter` 校验；绝不暴露给 ACP 子进程、模型或 Web Shell 前端。 |
| 既有 Managed↔Managed 委派（`#23367`、`#23436`、`#23476`） | `packages/serve/src/hosted-session-delegation.ts`、`packages/serve/src/hosted-workspace-tool-turn.ts`、`packages/managed-agent-server/.../api/SessionDelegationController.java`、`.../session/SessionDelegationService.java`、`.../session/SessionDelegationRelay.java`、`.../session/DelegatedApprovalMode.java`、`.../persistence/JdbcSessionDelegationStore.java`、`.../harness/QwenHostedHarnessConnector.java`                                                                                                    | Hosted Harness 调用 `POST /internal/managed-session-store/v1/sessions/{sessionId}/delegations:dispatch`，通过源会话 `writerToken` 鉴权。由 `qwen.managed-agent.harness.cross-workspace-delegation-enabled`（`QWEN_MANAGED_AGENT_CROSS_WORKSPACE_DELEGATION_ENABLED`，`application.yml` 中默认 `false`）门控。                                                                                             | 要求调用方本身是 `ma_session` 中的持久化托管会话，持有有效 writer 租约且非前台独占 profile。`SessionDelegationRelay` 将结果回注到源 Managed `ma_session`。External Workspace 调用方因持有外部租约被限制为仅支持 `completion: "sent"`。                                                                                                                                                            |

### 1.3 为何不能直接复用 `#23367` 端点——以及实际复用的部分

普通 Daemon Session **绝不能**直接调用 `POST /internal/managed-session-store/v1/sessions/{sessionId}/delegations:dispatch`，也不能在 `ma_session` 中伪造记录：

1. **调用方身份与所有权模型不匹配**：`SessionDelegationService` 使用 Managed 会话的 `writerToken` 鉴权，在事务中锁住源 `ma_session` / `ma_turn`（`delegations.source(tenantId, sourceSessionId)`），并依赖 `SessionDelegationRelay` 向 Managed 父会话回注完成消息。普通 Daemon Session 并不存在于 Java 数据库中，强行伪装成 Managed Session 会污染会话谱系、历史/账单表与故障恢复状态。
2. **开关与租约约束不同**：本地 `qwen serve --managed` 下 `qwen.managed-agent.harness.cross-workspace-delegation-enabled` 默认为 `false`；且普通 Daemon Session 并不持有 Managed External Workspace 租约，可以安全地同时支持对 External Workspace 的 `first-turn` 与 `sent` 委派。

DW1 实际复用当前 `main` 上**三套成熟基础设施**：

1. **Java Loopback 上已有的签名 WebShell 控制面 API**（与 `packages/serve/src/managed-local-fork.ts` 采用完全相同的进程内集成接缝）：
   - `POST /api/agent/web-shell/v1/workspaces/get` 与 `.../workspaces/query`（`WorkspaceDiscoveryController`）
   - `POST /api/agent/web-shell/v1/session-options/query`（`WebShellAgentController`）
   - `POST /api/agent/web-shell/v1/sessions/create`（`WebShellAgentController`）
   - `POST /api/agent/web-shell/v1/sessions/get`（`WebShellAgentController`）
   - `POST /api/agent/web-shell/v1/turns/submit`（`WebShellAgentController`）
   - `POST /api/agent/web-shell/v1/turns/cancel`（`WebShellAgentController`）
   - `POST /api/agent/web-shell/v1/events/stream`（`WebShellAgentController`，底层由 `ManagedEventStreamService` 提供 SSE）
   - `POST /api/agent/web-shell/v1/transcript/query`（`WebShellAgentController`）
   - `POST /api/agent/web-shell/v1/session-approval/query`（`WebShellAgentController`）
   - `POST /api/agent/web-shell/v1/actions/query`（`ManagedActionController`）
2. **既有 Daemon 子会话编排与双 child 工具链**：`create_sub_session`、`list_sub_sessions`、`wait_sub_sessions`、`SubSessionTaskRegistry`、`sub-session-results.ts`、`deliverSentCompletion`、并发槽位上限与深度门控，同时覆盖 0.x child（`packages/core` + `packages/cli`）与新 child（`packages/qwen`）。
3. **`#23367` / `#23436` 已验证的 Managed 跨工作区安全不变量**：显式按稳定 Workspace ID 定址、经由 `resolveForCreation` 与 `ExternalWorkspaceEligibility` 做 fail-closed 鉴权、对齐 `DelegatedApprovalMode` 的单调非提权审批交集，以及对齐 `JdbcChildResultRelayStore.terminalResultText` 的权威助手终态输出提取。

## 2. 目标、非目标与设计不变量

### 目标

- 允许 `qwen serve --managed` 中的普通 Daemon Session 通过 `create_sub_session` 向同实例 Managed Workspace（包括 `orangepi5plus` / `orangepi6plus` 等 Personal Worker External Workspace）委派任务，同时支持创建新 Managed Session 以及向已有 Managed Session 追加续聊（`sessionId`）。
- 完整闭合生命周期：`first-turn` 与 `sent`（含 `notifyOnCompletion`）、`list_sub_sessions`、`wait_sub_sessions`（支持本地 Daemon + Managed 混合等待）、幂等重试、待审批 Action 状态感知以及干净的取消/停止语义。
- 贯彻严格信任边界、授权校验、审批不提权与 fail-closed 语义，**绝不静默回退到本地 Daemon Workspace**。
- 保持两个 `qwen --acp` child（`packages/core` + `packages/cli` 与 `packages/qwen`）行为完全同步。

### 非目标

- **绝不**把远程目录或 Managed 目录注册到宿主机本地 Daemon `WorkspaceRegistry`。
- **绝不**伪造 `ma_session` 记录或将普通 Daemon Session 伪装成 Managed Session。
- **绝不**向模型、工具参数、子进程环境变量、日志或持久化任务文件暴露 `signingKey`、`managementToken`、`operatorToken` 或 Java loopback 凭据。
- 切片 1 **不**支持在 Managed 目标上使用 `isolation: "worktree"` 或堆叠 `base` 分支。
- **不**支持多租户 `--team` 混合模式（当前 `managed-local-frontdoor-options.ts` 已强制禁止 `--team` 脱离 `--managed-only` 运行）。

## 3. 架构方案对比与最小可行选择

### 3.1 方案 A（推荐）：`packages/serve` 进程内经 `managed-local` Loopback 桥接

在 `packages/serve` 中新增独立同级桥接模块（`managed-local-sub-session-client.ts` + `managed-local-sub-session.ts`），当 `runQwenServe` 收到 `deps.managedLocalWeb` 时接入 `createSubSessionLauncher`。桥接模块复用 `parseManagedLocalJavaUrl` 与 `signedManagedHeaders`（与 `packages/serve/src/managed-local-fork.ts` 完全同构）直接调用同机 Java loopback 控制面，并可通过 `managedLocalWeb.workerManagement` 预检 Personal Worker 节点在线态。

- **边界彻底干净**：普通 Daemon Session 仍是普通 Daemon Session，Managed Workspace 仍是 Managed Workspace，任何密钥都不离开 `packages/serve` 内存。
- **切片 1 零 Java / OpenAPI 变更**：完整复用 `/api/agent/web-shell/v1/*` 及其 Java 事务级强校验（`resolveForCreation`、`ExternalWorkspaceEligibility`、`ExternalWorkspaceSessionPolicies`、`Idempotency-Key` 重放）。
- **代码最小且满足文件大小棘轮门禁**：主体逻辑独立成新文件，`create-sub-session.ts`（4,967 行）与 `run-qwen-serve.ts`（12,463 行）仅需极薄接线（净增严格 `<= 25` 行）。

### 3.2 方案 B：包装为虚拟 `daemon-link`（复用 `POST /daemon-link/sub-sessions`）

把同实例 Managed 后端封装成一个保留名称的虚拟 `daemon-link`（如 `daemon: "managed"`），经 `daemon-link-client.ts` 再走一层自回环 HTTP 适配 `POST /daemon-link/sub-sessions/resolve` 与 `POST /daemon-link/sub-sessions`。

- **拒绝原因**：
  1. **概念与授权污染**：`daemon-link`（见 [跨实例子会话设计](2026-12-02-cross-instance-sub-sessions.zh-CN.md)）面向两台独立 `qwen serve` 实例的 Bearer Token 配对、用户管理的 `DaemonLinkStore`、`daemon-link-grants.ts` 以及指向外部 URL 的 `qwen-remote-session://`。引入虚拟回环 link 既要造假 Bearer grant、又会侵占用户命名空间，还与同实例 Web Shell 直接切入 Managed Session 冲突。
  2. **审批与运行时模型错配**：`daemon-link` 假设对端是另一个运行本地 `ApprovalMode` 与 `workspaceGeneration` 的 `packages/serve`，无法原生表达 Managed 的 `availableApprovalModes`（`WorkspaceToolProfiles`）、Personal Worker 节点在线态与 Managed `Action` 审批队列。
  3. **无收益的复杂度**：平白多出一层回环 HTTP 与 NDJSON 编解码，违背 _Simplicity First_。

### 3.3 方案 C：首期直接扩展 Java `SessionDelegationController`

首期即在 Java 控制面新增对外委派端点（或放宽 `SessionDelegationController` / `ma_session_delegation` 外键），把普通 Daemon Session 作为外部调用方写入 Java 委派表。

- **为何延后为可选切片 3，而非切片 1**：
  1. **无法替代 `packages/serve` 桥接层**：即便新增 Java 端点，由于普通 Daemon Session 不在 `ma_session` 中，`SessionDelegationRelay` 仍无法向其回注完成通知；SSE 跟踪、结果提取、`SubSessionTaskRegistry` 与 `deliverSentCompletion` 依然必须在 `packages/serve` 实现。
  2. **首期跨语言评审半径过大**：需要 Java persistence / Flyway 迁移、OpenAPI 契约递增（且必须守住 `managed-agent-public-api.openapi.json` `< 1 MiB` 红线）、重新生成 TS 类型以及完整 Maven + MySQL IT 链路，明显拉长首期交付周期。
  3. **差量边界清晰可分离**：Java 侧独有价值仅限于：（a）当未来开启 `cross-workspace-delegation-enabled=true` 时，为 Daemon 委派创建的 Managed Session 打上服务端 depth-1 标记使 `QwenHostedHarnessConnector.mayDelegate()` 返回 `false`（当前本地 `--managed` 默认关闭该开关）；（b）在 `turns/submit` 事务内原子校验 `callerApprovalMode`，消除切片 1 客户端预检续聊审批的极窄 TOCTOU 窗口。这两项极适合作为可选切片 3 独立加固。

### 3.4 架构对比总表

| 评估维度                                   | 方案 A：进程内 `managed-local` 桥接（推荐） | 方案 B：虚拟 `daemon-link` 包装      | 方案 C：首期扩展 Java `SessionDelegationController` |
| ------------------------------------------ | ------------------------------------------- | ------------------------------------ | --------------------------------------------------- |
| 不伪造 Daemon 的 `ma_session` 记录         | 是                                          | 是                                   | 存在污染 `ma_session_delegation` 风险               |
| 不把远程目录注册进 Mac `WorkspaceRegistry` | 是                                          | 是                                   | 是                                                  |
| 零密钥泄露给子进程/模型                    | 是（仅驻留 `packages/serve` 内存）          | 需构造虚拟 Bearer 密钥               | 是                                                  |
| 复用现有 Java 鉴权与资格校验               | 是（`/api/agent/web-shell/v1/*`）           | 经额外 HTTP 跳间接复用               | 需新增 Java API + OpenAPI + 迁移                    |
| 原生支持 Managed 审批与 Action 等待态      | 直接支持（`session-options/query` + SSE）   | 经 NDJSON 转换有信息折损             | 直接支持                                            |
| 同实例 Web Shell 原生打开                  | 干净（`managedWorkspaceId` 元数据）         | 与 `qwen-remote-session://` 语义冲突 | 干净                                                |
| 切片 1 复杂度与评审风险                    | 最低（纯 TS，独立模块）                     | 中高（额外协议与 grant 边界）        | 高（跨 Java + TS + DB）                             |

### 3.5 端到端调用链路（方案 A）

```text
普通 Daemon Session（0.x child 或 packages/qwen child）
  │ create_sub_session(workspace: "managed:<workspaceId>", prompt, ...)
  ▼
ACP Bridge (packages/acp-bridge/src/bridgeClient.ts)
  │ 1) resolveSubSessionWorkspace("managed:<workspaceId>")
  │    ──► create-sub-session.ts ──► managed-local-sub-session.ts
  │          ├─ 校验调用方本地工作区已受信任且单人 managedLocalWeb 可用
  │          ├─ POST /api/agent/web-shell/v1/workspaces/get  （HMAC 签名）
  │          ├─ POST /api/agent/web-shell/v1/session-options/query （HMAC 签名）
  │          └─ 若为 pw_*：探测 workerManagement 对应节点在线态
  │    ◄── SubSessionWorkspaceBinding { managedWorkspaceId, managedWorkspaceDisplayName,
  │                                     sameWorkspace: false, ... }
  │ 2) Child 侧权限门控（default/auto-edit 弹窗、auto 分类器、yolo、plan）
  │ 3) createSubSession(...)
  ▼
packages/serve/src/create-sub-session.ts（并发槽位 + 深度门控 + 注册表）
  │ 拦截 managed:* 目标并转交 managed-local-sub-session.ts
  ▼
packages/serve/src/managed-local-sub-session-client.ts（loopback HMAC 签名）
  ├─ 新建会话：POST /api/agent/web-shell/v1/sessions/create (Idempotency-Key)
  ├─ 续聊跟进：POST /api/agent/web-shell/v1/sessions/get
  │          + POST /api/agent/web-shell/v1/session-approval/query
  │          + POST /api/agent/web-shell/v1/turns/submit (Idempotency-Key)
  ├─ 实时跟踪：POST /api/agent/web-shell/v1/events/stream (SSE)
  └─ 权威输出：POST /api/agent/web-shell/v1/transcript/query（按 turnId 提取 assistant 输出）
  │
  ├─► SubSessionTaskRegistry + sub-session-results.ts（支撑 list_sub_sessions / wait_sub_sessions）
  └─► deliverSentCompletion（completion === 'sent' && notifyOnCompletion !== false 时回注）
```

## 4. 精确协议与安全契约

### 4.1 目标解析、显式选路与 Fail-Closed 规则

#### 显式定址语法

- **推荐主方案**：在 `create_sub_session` 的 `workspace` 参数中使用保留前缀 `managed:<workspaceId>`（例如 `workspace: "managed:pw_0123456789abcdef"`）。
  - **理由**：保持工具顶级 schema 精简；与本地目录路径零碰撞（POSIX 路径以 `/` 开头，Windows 盘符为单字母 `C:\`）；原生兼容现有权限规则匹配（`buildPermissionCheckContext` 可直接写 `create_sub_session(workspace:managed:pw_0123456789abcdef)`）；`createSubSessionWorkspaceIndex` 与 `resolveDestination` 可在入口处确定性拦截 `managed:` 前缀，确保其绝不落入本地路径/目录名匹配。
  - **严格 ID 校验**：剥离字面量前缀 `managed:` 后，剩余部分必须严格匹配 `SAFE_WORKSPACE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/`（与 `packages/serve/src/managed-local-fork.ts` 一致），禁止首尾空白、控制字符、路径分隔符或空 ID。
- **已评估备选（在 §7 提请拍板）**：增加独立顶级参数（如 `targetKind?: 'daemon' | 'managed'` 或 `managedWorkspace?: string`）。其优点是无需解析字符串前缀，代价是需同步扩展 `packages/core`、`packages/qwen`、`packages/acp-protocol`、`packages/acp-bridge`、权限规则 matcher 与 `POST /session/:id/sub-sessions` 的参数面。

#### 参数互斥守卫

| 参数组合                                                               | 行为                                                                                                                |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| 同时传入 `daemon` 与 `managed:` 前缀的 `workspace`                     | Fail closed（`400` / 工具报错）：`managed:` 指向同实例 Managed Agent，不能与 `daemon` 同用。                        |
| `workspace` 以 `managed:` 开头且传入 `isolation: "worktree"` 或 `base` | Fail closed：切片 1 不支持面向 Managed Workspace 的 worktree 隔离与堆叠 `base` 分支。                               |
| `workspace` 以 `managed:` 开头且同时传入 `sessionId` 与 `name`         | Fail closed：续聊已有 Managed Session 沿用原会话标题（与 `packages/serve/src/hosted-session-delegation.ts` 一致）。 |

#### 可选发现方式

- **切片 1（不膨胀 Prompt）**：用户从 Web Shell 复制 Managed Workspace ID，或在 prompt/指令中显式给出 `managed:<workspaceId>`。
- **切片 2（只读发现）**：
  - 人工 `/send`（`POST /session/:id/sub-sessions`）：Web Shell 已可查询 `/api/agent/web-shell/v1/workspaces/query`，在目标选择器中直接展示 `state === 'active' && canCreateSession` 的 Managed Workspace 并提交 `workspace: "managed:<workspaceId>"`。
  - 模型侧发现（切片 2 可选）：提供受控、有界的只读发现能力，仅返回当前 actor 已授权且 `canCreateSession === true` 的 `{ workspaceId, displayName, kind, online? }`，不泄露未授权工作区或宿主敏感信息。

#### Fail-Closed 解析流程与 Personal Worker 在线预检

解析按如下顺序执行，**任何失败都绝不回退到本地 Daemon Workspace**：

1. **Managed 可用性检查**：若未启用 `--managed`（`deps.managedLocalWeb` 为空），立即以明确错误拒绝。
2. **调用方信任与深度检查**：若调用方本地工作区未受信任（`!isTrusted(bridge)`），或调用方本身已是 depth-1 子会话（`assertMayDelegate`），立即拒绝。
3. **Java 控制面权威查询**：调用 `POST /api/agent/web-shell/v1/workspaces/get`（`{ workspaceId }`）。
   - 返回 `404` / `403` → fail closed 为未知或不可访问的 Managed Workspace（不向调用方区分“不存在”与“无权限”）。
   - `state !== 'active'` 或 `canCreateSession !== true` → fail closed（`Managed Workspace "<workspaceId>" is not available for new sessions`）。
4. **Personal Worker 实时在线预检（关键实证细节）**：Java 中的 `ExternalWorkspaceEligibility.externalEligibility` 检查的是持久化存储注册状态（`state.current()`、`ACTIVE`、profile 资格），**并不等价于 Personal Worker 当前 WebSocket 心跳在线**。对 Personal Worker 工作区（`/^pw_[a-f0-9]{16}$/`），当配置了 `managedLocalWeb.workerManagement` 时，桥接层在 `packages/serve` 进程内通过 Worker Gateway 管理面（`workerManagement.publicUrl` + `managementToken`）校验所属节点是否在线；若已确认离线，在调用 `sessions/create` **之前** fail closed，避免产生创建即失败的僵尸 Managed Session。
5. **派发后运行时掉线**：若 Personal Worker 在 Turn 执行中掉线，或 Java 拒绝执行（`409 workspace_unavailable`、`503 workspace_runtime_unavailable`、`503 managed_runtime_unavailable`），该 Turn 以 `failed` 终态结算并如实透传 Java 错误码，绝不降级到本地重试。

### 4.2 身份映射、鉴权与零密钥泄露

1. **单人混合模式不变量**：`managed-local-frontdoor-options.ts` 禁止 `--team` 脱离 `--managed-only` 运行，因此混合模式 `qwen serve --managed` 始终为单人本地拥有者上下文（`managedLocalWeb.tenantId`、`managedLocalWeb.actorId`）。作为纵深防御，若缺少 `tenantId`、`actorId` 或 `signingKey`，或未来出现缺乏调用者身份透传的多用户上下文，桥接层直接拒绝初始化并 fail closed。
2. **调用方信任边界**：未受信任（untrusted）的本地 Daemon Workspace 不允许向任何 Managed Workspace 委派任务。这与本地跨工作区及 `daemon-link` 的信任策略一致，防止打开恶意本地仓库后借用本地用户的签名 actor 身份在 `orangepi5plus` 等 Personal Worker 上执行命令。
3. **解析期与提交期双端鉴权**：
   - 解析期校验 `POST /api/agent/web-shell/v1/workspaces/get`。
   - 创建期由 Java `AgentSessionAdmissions` 在数据库行锁事务内再次执行 `workspaces.resolveForCreation(tenantId, actorId, selection)`，校验 `OPERATOR`/`OWNER` 权限、`ACTIVE` 状态与 `ExternalWorkspaceEligibility`，消除 TOCTOU 竞态。
   - 续聊期（指定 `sessionId`）先通过 `POST /api/agent/web-shell/v1/sessions/get` 校验目标 Session 存在、属于该 `workspaceId` 且状态为 `ACTIVE`（未关闭、未归档、未删除），随后由 `POST /api/agent/web-shell/v1/turns/submit` 在 Java 事务内原子复核。
4. **零密钥泄露不变量**：`signingKey`、`workerManagement.managementToken` 与 `localOps.operatorToken` 仅在 `packages/serve` 进程内存中使用，绝不注入 ACP child 环境变量，绝不出现在工具参数、`SubSessionWorkspaceBinding`、`CreateSubSessionResult`、`SubSessionTaskRegistry` JSON 文件或错误消息中。

### 4.3 审批策略与严格运行时隔离

#### 调用侧工具审批（普通 Daemon Session 内）

Managed 目标的 `SubSessionWorkspaceBinding.sameWorkspace` 恒为 `false`，直接复用 `packages/core/src/tools/create-sub-session.ts` 与 `packages/qwen/src/acp/daemon-sub-sessions.ts` 的跨工作区审批门控：

| 调用方 Daemon 模式 | 调用侧工具门控（`create_sub_session`）                                               | 确认弹窗展示内容                                                                                                                              |
| ------------------ | ------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `default`          | 必须一次性人工确认（`hideAlwaysAllow: true`）                                        | 展示 `Managed Workspace: <displayName> (<workspaceId>)`、可选 `Session: <sessionId>`、目标生效审批模式及完整 `prompt`；绝不伪造本地目录路径。 |
| `auto-edit`        | 必须一次性人工确认（`hideAlwaysAllow: true`）                                        | 同上。                                                                                                                                        |
| `auto`             | 经 L5 自动分类器评审；若命中用户的 `permissions.ask` 规则则仍强制人工确认            | 触发人工确认时同上。                                                                                                                          |
| `yolo`             | 自动放行；若命中用户的 `permissions.ask` / `permissions.deny` 规则则按规则拦截或确认 | 触发确认时同上。                                                                                                                              |
| `plan`             | 始终强制一次性人工确认（`requiresUserInteraction() === true`）                       | 明确提示该请求将派发至 Managed Workspace，且目标端审批上限不会超过 `default`。                                                                |

#### 目标侧审批交集与彻底隔离

目标 Managed Session **严格运行在目标 Managed Workspace 自身环境中**：使用目标自己的 Runtime（Personal Worker 或 Hosted Runtime）、自己的工具集（`external-shell/1`、`external-files/1`、`hosted-workspace-shell/1` 等）、自己的工作目录、自己的项目指令（`QWEN.md`、Managed Skills、Managed Extensions）与自己的审批引擎 / Action 队列（`ManagedActionController`）。Mac 本地的目录、本地 MCP、本地 `.qwen/settings.json` 与本地工具权限规则**绝不复制或套用到目标端**。

为了同时保证**不提权**并**尊重目标 Workspace 自身审批策略**，桥接层在创建前调用 `POST /api/agent/web-shell/v1/session-options/query`（`{ agentId, workspaceId }`）取得目标默认模式 `targetDefault`（`approvalMode`）与允许集合 `targetAllowed`（`availableApprovalModes`），然后按 `DelegatedApprovalMode.java` 的单调格计算：

`default (0) < auto-edit (1) < auto (2) < yolo (3)`（调用方 `plan` 映射为 `default (0)`）。

- **新建 Managed Session 的生效审批模式**：
  1. 计算上限 `capRank = min(rank(callerEffectiveMode), rank(targetDefault))`。
  2. 在 `targetAllowed` 中取满足 `rank <= capRank` 的最高可用模式。
  3. 若 `targetAllowed` 中没有任何模式满足 `rank <= capRank`（例如固定了高于调用方权限的 AgentDefinition），则 **fail closed** 拒绝创建。
  4. 对 External Workspace 绝不传入 `planMode: true`（源码 `ExternalWorkspaceSessionPolicies.java:94` 实证：外部 profile 传入 `requestedPlanMode: true` 会被拒绝为 `409 workspace_unavailable`）。将调用方 `plan` 映射为 `default` 可保证目标端一切写文件或 Shell 命令均受目标审批拦截。
- **典型组合示例**：
  - 调用方 `default` + 目标默认 `yolo`（允许 `default, auto-edit, yolo`）→ `default`（严禁提权）。
  - 调用方 `yolo` + 目标默认 `default`（允许 `default, auto-edit, yolo`）→ `default`（严格遵守目标 Workspace 自身配置的审批策略）。
  - 调用方 `yolo` + 目标默认 `auto-edit`（允许 `default, auto-edit`）→ `auto-edit`。
  - 调用方 `auto` + 目标默认 `auto-edit`（允许 `default, auto-edit`）→ `auto-edit`。
  - 调用方 `plan` + 目标默认 `auto-edit`（允许 `default, auto-edit`）→ `default`。
- **续聊已有 Managed Session（提供 `sessionId`）**：
  - 调用 `POST /api/agent/web-shell/v1/session-approval/query` 读取目标已有会话的 `approvalMode`（`existingMode`）。
  - 若 `rank(existingMode) > rank(callerEffectiveMode)`，**fail closed 拒绝**（与 `#23436` Slice 2 一致：低权限调用方绝不能向高权限已有会话注入 Prompt 绕过审批）。
  - 通过后调用 `POST /api/agent/web-shell/v1/turns/submit`，不篡改目标会话既有审批配置。
- **目标端等待审批（Pending Action）**：当目标 Managed Session 因需要审批或提问产生待处理 Action（由 SSE 事件与 `actions/query` 感知）时，Daemon 桥接层将任务置为 `waitingForInput: true` 并暂停空闲/无进展超时计时器（与 `create-sub-session.ts` 处理本地 `permission_request` 的逻辑对齐），用户可在 Web Shell 中直接进入该 Managed Session 完成审批。

### 4.4 生命周期闭环

#### 1. 重试幂等键（防重复创建）

所有会改变 Java 控制面状态的写请求均携带确定性 `Idempotency-Key`（严格满足 `SAFE_IDEMPOTENCY_KEY_RE`，长度 `<= 128` 的可见 ASCII 字符）：

- **创建会话**：`dw1:c:<sha256_hex_32(daemonWorkspaceHash + '\0' + callerSessionId + '\0' + callKey)>`
- **提交续聊 Turn**：`dw1:t:<sha256_hex_32(daemonWorkspaceHash + '\0' + callerSessionId + '\0' + callKey)>`
- **取消 Turn**：`dw1:x:<sha256_hex_32(managedSessionId + '\0' + managedTurnId)>`

其中 `callKey` 在工具调用场景为 ACP `toolUseId`，在 `POST /session/:id/sub-sessions` 场景为请求级标识（或调用方传入的幂等键）。若 loopback 发生超时或瞬断重试，Java `AgentSessionAdmissions` 按 `(tenantId, actorId, idempotencyKey)` 与 `requestDigest` 原子重放原 `sessionId` 与 `turnId`（`replayed: true`），绝不重复创建会话或第二轮 Turn；若同键不同内容，Java 返回 `409 idempotency_conflict`，桥接层直接 fail closed。

#### 2. 创建、SSE 跟踪、结果提取与完成模式

1. **准入与即时登记**：
   - 新建会话：调用 `POST /api/agent/web-shell/v1/sessions/create`，载荷为 `{ idempotencyKey, agentId: managedLocalWeb.agentId, title, input: [{ type: 'input_text', text: prompt }], workspace: { workspaceId }, approvalMode, ...(modelId ? { modelId } : {}), ...(reasoningEffort ? { reasoningEffort } : {}) }`。
   - 续聊跟进：调用 `POST /api/agent/web-shell/v1/turns/submit`，载荷为 `{ idempotencyKey, sessionId, input: [{ type: 'input_text', text: prompt }] }`。
   - 收到 `202`（`WebShellAdmission`，含 `sessionId`、`turnId`）后，立即写入 `SubSessionTaskRegistry`（持久化 `managedWorkspaceId` 与 `managedTurnId`）并触发 `outgoingChanged`。
2. **SSE 跟踪与终态对账**：
   - 打开 `POST /api/agent/web-shell/v1/events/stream`（`{ sessionId, afterSequence: 0 }`），按 `event.turnId === managedTurnId` 过滤 `WebShellEvent`：
     - 输出与工具进展事件（`item.output_text.delta` 等）重置空闲超时预算（`SENT_MODE_DRAIN_TIMEOUT_MS = 30 min`）。
     - 待处理 Action 事件（并在连接/重连时用 `POST /api/agent/web-shell/v1/actions/query` 对齐）切换 `waitingForInput: true/false` 并暂停/恢复空闲计时器。
     - 收到终态事件 `turn.completed` / `turn.failed` / `turn.cancelled` 时关闭流并触发权威结果提取。
   - **断线重连与兜底对账**：若 SSE 在终态前断开，携带最后已见 `sequence` 有界退避重连；收到 `WebShellResyncRequired` 或重连预算耗尽时，调用 `POST /api/agent/web-shell/v1/sessions/get` 与 `POST /api/agent/web-shell/v1/transcript/query` 对账终态，确保不因漏事件而永久悬挂。
3. **权威结果文本提取**：
   - 通过 `POST /api/agent/web-shell/v1/transcript/query` 提取 `managedTurnId` 下最后一条 `assistant` item 的 `output_text` 内容段（与 Java `JdbcChildResultRelayStore.terminalResultText` 语义一致）；仅当 transcript 查询瞬时失败时回退到流式累积的 `item.output_text.delta` 文本。
   - 沿用现有 Daemon 截断上限：`first-turn` 返回上限 `MAX_RESULT_CHARS = 32_000`，`wait_sub_sessions` 结果缓存上限 `MAX_QUERY_RESULT_CHARS = 8_000`（存入 `sub-session-results.ts`）。
   - 状态映射：
     - `turn.completed` → 任务 `status: 'completed'`、`stopReason: 'end_turn'`
     - `turn.cancelled` → 任务 `status: 'cancelled'`、`stopReason: 'cancelled'`
     - `turn.failed` → 任务 `status: 'failed'`、`stopReason: 'error'`（在摘要中保留 `workspace_unavailable` 等 Java 失败码）
4. **`first-turn` 与 `sent` + `notifyOnCompletion`**：
   - `first-turn`（默认）：阻塞等待目标首轮 Turn 结束，受 `FIRST_TURN_TIMEOUT_MS`（5 分钟）上限约束；超时返回 `{ sessionId, workspaceCwd, managedWorkspaceId, managedWorkspaceDisplayName, managedTurnId, result: partialText, stopReason: 'timeout' }`，同时不杀掉远端运行中的 Managed Turn，后台继续跟踪直至终态落盘。
   - `sent`：Java 返回 `202` 准入后立即返回 `stopReason: 'sent'`；后台 SSE 跟踪到终态后持久化结果、更新 `SubSessionTaskRegistry`，并在 `notifyOnCompletion !== false` 时复用既有 `deliverSentCompletion`（含持久化待投递重试队列）向调用方普通 Daemon Session 投递完成通知并唤醒父会话。

#### 3. `list_sub_sessions` 与 `wait_sub_sessions` 集成

- 在 `packages/acp-protocol/src/child/families/sub-sessions.ts` 与 `packages/serve/src/sub-session-task-registry.ts` 中为 `SubSessionTaskTarget` 和 `OutgoingSubSessionTask` 增补可选字段：`managedWorkspaceId?: string`、`managedWorkspaceDisplayName?: string`、`managedTurnId?: string`。
- 由于 Managed 任务写入同一 `SubSessionTaskRegistry` 与 `sub-session-results.ts` 并触发同一 `outgoingChanged` 通知，`launcher.queryOutgoing`（`list_sub_sessions` 与 `wait_sub_sessions`）自动统一支持：
  - 纯 Managed 委派任务；
  - 纯本地 / 跨 daemon 任务；
  - 本地 Daemon + Managed 混合扇出等待（`wait_sub_sessions(taskIds: [localId, managedId], mode: 'all' | 'any')`）。
- `GET /session/:id/tasks?includeSubSessions=true`（`packages/serve/src/routes/session.ts`）向后兼容守卫：参照既有 `includeRemoteSubSessions=true` 门控（`routes/session.ts:5641`），新增 opt-in 参数 `includeManagedSubSessions=true`；旧客户端未显式请求时过滤掉带 `managedWorkspaceId` 的行，避免误按本地 Daemon 会话打开导致 404。

#### 4. 取消与停止语义

- **调用方工具等待中止（`abortSignal`）**：中止 `first-turn` 的等待返回，不强杀目标正在运行的 Managed Turn（与现有 `create_sub_session` 语义一致）；用户可在 Web Shell 打开该 Managed Session 自行停止。
- **显式取消 Turn**：`managed-local-sub-session-client.ts` 提供 `cancelTurn({ sessionId, turnId })`，携带幂等键 `dw1:x:...` 调用 `POST /api/agent/web-shell/v1/turns/cancel`（只停目标 Turn，不关闭也不删除目标 Managed Session，与 [Managed Agent 跨 Workspace 委托设计](2026-12-29-managed-cross-workspace-delegation.zh-CN.md) 保持一致），供切片 2 Web Shell 任务栏操作接入。
- **Daemon 优雅关机（`launcher.stop()`）**：中止本地 SSE 订阅并落盘状态，不主动取消仍在远端控制面与 Personal Worker 上合法运行的 Managed Turn。

#### 5. 会话链接与 Web Shell 导航安全

- 现有 `packages/core/src/tools/create-sub-session.ts` 与 `packages/qwen/src/acp/daemon-sub-sessions.ts` 会把本地结果渲染成 `qwen-session://<sessionId>?workspace=...`，而 `packages/web-shell/client/App.tsx` 会走本地 daemon 路由打开该链接，对 Managed Session 必然 404。
- **切片 1**：当结果包含 `managedWorkspaceId` 时，两端 child 均不生成本地 `qwen-session://` 链接，而是输出明确的结构化标识（`Managed Session <sessionId> in Managed Workspace <displayName> (<managedWorkspaceId>)`）。
- **切片 2**：在 `packages/web-shell/client/components/messages/session-link.ts` 中新增 `qwen-managed-session://<sessionId>?workspaceId=<managedWorkspaceId>` 解析，并直接复接 `App.tsx` 既有的 `handleOpenManagedSessionFromOverview` 平滑切入目标 Managed Session。

### 4.5 降级语义与双 Child 对称性

| 场景                                                                                             | 精确降级行为                                                                                                                                                                                                        |
| ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 未启用 `--managed`（`deps.managedLocalWeb === undefined`）                                       | 原有本地 `create_sub_session`、`list_sub_sessions`、`wait_sub_sessions` 与 `daemon-link` 行为 100% 不变、零额外开销。若传入 `workspace: "managed:..."`，立即 fail closed 提示未开启 `--managed`，绝不回退本地解析。 |
| Java 控制面不可达 / 超时 / 5xx                                                                   | 仅本次 Managed 调用 fail closed，返回 `managed_service_unavailable` 或 `managed_service_timeout`；不影响本地工作区，不回退本地。                                                                                    |
| Managed 后端版本过旧（缺少 `workspaces/get` 或 `session-options/query`，返回 `404`/`405`/`501`） | 明确报版本不兼容并 fail closed；绝不跳过审批选项校验或猜测审批模式。                                                                                                                                                |
| Personal Worker 离线（`pw_*`）                                                                   | 预检在建会话前 fail closed；运行中断连映射为 `status: 'failed'` 并保留 Java 的 `workspace_unavailable` 错误码。                                                                                                     |
| 双 `qwen --acp` child 对称（`packages/core`+`packages/cli` ↔ `packages/qwen`）                  | 两端共享 `@qwen-code/acp-protocol/child/families/sub-sessions.js`，切片 1 同 PR 同步更新确认弹窗、参数互斥校验与非 `qwen-session://` 展示，杜绝行为漂移。                                                           |

## 5. 切片拆解与治理门禁约束

### 5.1 核心模块 Triage 与文件大小棘轮约束

对照 `AGENTS.md` 与 `scripts/ts-file-size-ratchet.mjs`：

1. **核心基础设施 Triage（Tier 2）**：修改 `packages/core/src/tools/` 及跨包契约（`packages/acp-protocol`、`packages/acp-bridge`、`packages/serve`、`packages/qwen`）需要维护者以 100% 置信度评审（非 `refactor` 的 `feat` PR 不受 500 行硬拒限制，但在 1,000+ 生产逻辑行触发维护者提示）。将每个切片控制在紧凑规模内有利于快速过审。
2. **TS 生产文件大小棘轮（`scripts/ts-file-size-ratchet.mjs`）**：
   - `packages/serve/src/create-sub-session.ts` 当前 **4,967 行**（距离 5,000 行硬红线仅剩 33 行）。
   - `packages/serve/src/run-qwen-serve.ts` 当前 **12,463 行**（已超 5,000 行硬红线，`HARD_MAX_NET_GROWTH = 30`）。
   - `packages/serve/src/routes/session.ts` 当前 **11,255 行**（已超 5,000 行硬红线，`HARD_MAX_NET_GROWTH = 30`）。
   - 因此所有 Managed 委派核心实现**必须**独立落入新建同级模块（`managed-local-sub-session-client.ts`、`managed-local-sub-session.ts`），确保上述每个既有大文件的净增严格 `<= 25` 行。
3. **测试文件规模红线**：新建单测按主题拆分为独立 sibling 文件并保持每个文件 `< 1,000` 行（`create-sub-session.managed-local.test.ts`、`managed-local-sub-session.test.ts`、`managed-local-sub-session-client.test.ts`）。

### 5.2 三个可独立评审的 PR 切片

| 切片                   | 范围                                                                                                                                                                                                                                                                                     | 是否触及 Java 控制面                                                           | 预估生产逻辑规模                                            | 主要交付与评审边界                                                                                                                                  |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ | ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| **切片 1（P0）**       | 端到端 Daemon → Managed 委派核心闭环（`create_sub_session`、`list_sub_sessions`、`wait_sub_sessions`、双 child 对齐、Personal Worker 在线预检、审批交集、幂等键、SSE 跟踪与 `notifyOnCompletion`）                                                                                       | **否**（0 行 Java / 0 处 OpenAPI / 0 个 Flyway 迁移）                          | 约 450–650 行 TS（落于新模块，既有大文件净增均 `<= 25` 行） | 立即可在 `qwen serve --managed` 真实环境向 `orangepi5plus` / `orangepi6plus` 与 Managed Local Workspace 委派任务。                                  |
| **切片 2（P1）**       | Web Shell 融合（`qwen-managed-session://` 点击跳转、`includeManagedSubSessions=true` 任务面板与停止按钮、`/send` Managed Workspace 选择器）、Daemon 重启后对持久化 `running` Managed 任务的自动状态对账，以及可选只读 Managed Workspace 发现能力                                         | **否**（0 行 Java / 0 处 OpenAPI 变更）                                        | 约 350–550 行 TS/TSX                                        | 遵循 `packages/web-shell/AGENTS.md` 并附 Before/After 真实运行截图，完善可发现性与重启恢复体验。                                                    |
| **切片 3（P2，可选）** | Java 控制面防环与审计加固：在 `sessions/create` 与 `turns/submit` 增加可选签名 `delegationOrigin` 字段，服务端将 Daemon 委派产生的 Managed Session 标记为 depth-1（使 `QwenHostedHarnessConnector.mayDelegate()` 返回 `false`），并在 `turns/submit` 事务内原子校验 `callerApprovalMode` | **是**（`packages/managed-agent-server` + OpenAPI `< 1 MiB` + 重生成 TS 类型） | 约 200–350 行 Java + 约 80 行 TS                            | 仅在需要与开启 `cross-workspace-delegation-enabled=true` 共存以阻断 `Daemon → Managed → Managed` 二次嵌套、或消除续聊审批窄 TOCTOU 窗口时按需落地。 |

## 6. 切片 1 详细实现规格

### 6.1 精确文件清单

| 文件                                                                                                                                                                                                                                                         | 变更类型                   | 规模与棘轮约束说明                                                                                                                                                                                                                                                                |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/acp-protocol/src/child/sub-session-limits.ts`                                                                                                                                                                                                      | 修改（~25 行）             | 导出跨包唯一 `managed:<workspaceId>` 解析器 `MANAGED_SUB_SESSION_WORKSPACE_PREFIX` 与 `parseManagedSubSessionWorkspace`。                                                                                                                                                         |
| `packages/acp-protocol/src/child/families/sub-sessions.ts` 与 `packages/core/src/config/sub-session-spawner.ts`                                                                                                                                              | 修改（各 ~20 行）          | 在 `SubSessionWorkspaceBinding`、`CreateSubSessionResult` 与 `OutgoingSubSessionTaskState` 增加可选 `managedWorkspaceId`、`managedWorkspaceDisplayName`、`managedApprovalMode`、`managedTurnId`，并保持 `protocol-core-parity` 严格一致。                                         |
| `packages/sdk-typescript/src/daemon/types.ts`                                                                                                                                                                                                                | 修改（+3 行）              | 在 `DaemonSubSessionSendResult` 增加可选 `managedWorkspaceId`、`managedWorkspaceDisplayName`、`managedTurnId`。                                                                                                                                                                   |
| `packages/acp-bridge/src/sub-session-launch-params.ts` 与 `packages/acp-bridge/src/bridgeClient.ts`                                                                                                                                                          | 修改（bridge 净增 +14 行） | 校验 `managed:<workspaceId>` 并拒绝 `managed:` 与 `daemon` 混用；在 `resolveSubSessionWorkspace` 与 `createSubSession` 透传托管字段。                                                                                                                                             |
| `packages/core/src/tools/create-sub-session.ts`                                                                                                                                                                                                              | 修改（~35 行）             | 0.x child：按 `managedWorkspaceId` 与 `managedApprovalMode` 渲染确认弹窗，拒绝非法 `managed:` 及与 `daemon`/`isolation: "worktree"` 混用，托管结果不输出本地 `qwen-session://` 链接。                                                                                             |
| `packages/qwen/src/acp/daemon-sub-sessions.ts`                                                                                                                                                                                                               | 修改（~55 行）             | 新 child 与 0.x child 保持参数校验、权限检查文案、RPC 响应解析与结果展示完全对称。                                                                                                                                                                                                |
| `packages/serve/src/managed-local-sub-session-client.ts`                                                                                                                                                                                                     | **新建**                   | 复用 `parseManagedLocalJavaUrl`、`signedManagedHeaders`、`isManagedLocalWorkerManagementUrl` 实现签名 loopback HTTP + SSE 客户端、确定性 `dw1:{c,t,x}:*` 幂等键、`pw_*` 节点在线/排空预检、错误信息密钥脱敏与 transcript 辅助解析。                                               |
| `packages/serve/src/managed-local-sub-session.ts`                                                                                                                                                                                                            | **新建**                   | 提供 `createManagedLocalSubSessionCoordinator`、`createManagedLocalSubSessionCoordinatorFromWebOptions`、`createManagedSubSessionDelegate`：审批交集 `min(caller, targetDefault)`、续聊审批防提权、`first-turn`/`sent` + `notifyOnCompletion`、SSE 重同步与等待态、`cancelTask`。 |
| `packages/serve/src/sub-session-task-registry.ts` 与 `sub-session-completion-notification.ts`                                                                                                                                                                | 修改                       | 持久化读写可选 `managedWorkspaceId`、`managedWorkspaceDisplayName`、`managedTurnId` 并保持旧文件向后兼容；共享 `sentMessageRecord`。                                                                                                                                              |
| `packages/serve/src/create-sub-session.ts`                                                                                                                                                                                                                   | 修改（**净增 `+9` 行**）   | 在 `CreateSubSessionLauncherOptions` 增加可选 `managedLocal?: ManagedLocalSubSessionBridge`；在 `resolveDestination`、`launchAs`、`launchForPerson` 入口拦截 `managed:` 前缀（未配置时 fail closed）。                                                                            |
| `packages/serve/src/run-qwen-serve.ts`                                                                                                                                                                                                                       | 修改（**净增 `+9` 行**）   | 动态导入并在单人 `deps.managedLocalWeb` 存在时构造共享 `managedLocalSubSessions`（`--managed-only`/`--team` 禁用），传入全部 3 处 `createSubSessionLauncher`。                                                                                                                    |
| `packages/serve/src/routes/session.ts`                                                                                                                                                                                                                       | 修改（**净增 `+20` 行**）  | `GET /session/:id/tasks?includeSubSessions=true` 增设 opt-in 参数 `includeManagedSubSessions=true` 过滤 Managed 任务行；`POST /session/:id/sub-sessions` 的 `202` 响应透传 `managedWorkspaceId`、`managedWorkspaceDisplayName`、`managedTurnId`。                                 |
| `packages/serve/src/managed-local-sub-session-client.test.ts`、`managed-local-sub-session.test.ts`、`create-sub-session.managed.test.ts`                                                                                                                     | **新建**                   | 覆盖签名、重试幂等、`pw_*` 预检、密钥脱敏、SSE 重同步、审批格、续聊防提权、超时、取消、混合等待、未开 `--managed` 降级与未受信任调用方拦截。                                                                                                                                      |
| `packages/acp-bridge/src/bridgeClient.managed-sub-session.test.ts`、`packages/core/src/tools/create-sub-session.managed.test.ts`、`packages/qwen/src/acp/daemon-sub-sessions.managed.test.ts`、`packages/serve/src/server.session-metadata-topology.test.ts` | **新建 / 修改**            | 覆盖桥接转发与校验、0.x child 与 `packages/qwen` child 对称性及 `routes/session.ts` 的 `includeManagedSubSessions` / `202` 响应测试。                                                                                                                                             |

### 6.2 核心接口签名（切片 1）

```ts
// packages/acp-protocol/src/child/sub-session-limits.ts

export const MANAGED_SUB_SESSION_WORKSPACE_PREFIX = 'managed:';

export function parseManagedSubSessionWorkspace(
  workspace: string,
): string | null | undefined;

// packages/serve/src/managed-local-sub-session.ts

export type ManagedApprovalResolution =
  | { ok: true; approvalMode: 'default' | 'auto-edit' | 'auto' | 'yolo' }
  | { ok: false; reason: string };

export function resolveManagedDelegatedApprovalMode(
  callerMode: string | undefined,
  targetDefaultMode: string | undefined,
  availableApprovalModes: readonly string[],
): ManagedApprovalResolution;

export function isManagedFollowUpApprovalAllowed(
  callerMode: string | undefined,
  existingSessionMode: string | undefined,
): boolean;

export type ManagedLocalSubSessionBridge =
  | ManagedLocalSubSessionCoordinatorAvailable
  | ManagedLocalSubSessionCoordinatorUnavailable;

export function createManagedLocalSubSessionCoordinator(
  options: CreateManagedCoordinatorOptions,
): ManagedLocalSubSessionCoordinatorAvailable;

export function createManagedLocalSubSessionCoordinatorFromWebOptions(
  managedLocalWeb: ManagedLocalWebOptions | undefined,
): ManagedLocalSubSessionBridge | undefined;

export function createManagedSubSessionDelegate<
  TBridge = unknown,
  TCaller = unknown,
>(
  host: ManagedSubSessionDelegateHost<TBridge, TCaller>,
): {
  resolve(
    callerSessionId: string,
    workspace: string,
    daemon?: string,
  ): Promise<SubSessionWorkspaceBinding>;
  run(
    info: CreateSubSessionInfo,
    byPerson: boolean,
    report: ManagedOutgoingReport,
  ): Promise<CreateSubSessionResult>;
};
```

### 6.3 真实环境验收方案（切片 1）

#### 自动化静态与单元测试

1. `npm run build && npm run typecheck`
2. `node scripts/ts-file-size-ratchet.mjs`（确认所有修改文件绿灯，`create-sub-session.ts`、`run-qwen-serve.ts`、`routes/session.ts` 净增均 `<= 25` 行）
3. 聚焦 Vitest 测试套件（`packages/serve`、`packages/core`、`packages/qwen`、`packages/acp-bridge`）：
   - `managed-local-sub-session-client.test.ts`
   - `managed-local-sub-session.test.ts`
   - `create-sub-session.managed.test.ts`
   - `packages/acp-bridge/src/bridgeClient.managed-sub-session.test.ts`
   - `packages/core/src/tools/create-sub-session.managed.test.ts`
   - `packages/qwen/src/acp/daemon-sub-sessions.managed.test.ts`

#### 真实隔离环境端到端验收（独立 `qwen serve --managed` 实例）

使用独立端口与临时数据目录拉起一次性隔离 `qwen serve --managed` 实例（绝不触碰宿主机常驻实例），同时挂载一个普通本地 Daemon Workspace 与至少一个 Managed Workspace（Managed Local Workspace 及可用的 Personal Worker External Workspace）：

**正向用例**

1. **`first-turn` 新建会话**：在受信任的本地 Daemon Session 中调用 `create_sub_session(workspace: "managed:<workspaceId>", prompt: "...")`。验证目标 Managed Workspace 创建了真实 Managed Session、严格使用目标自身的目录/Runtime/工具执行，并返回最终助手回复及 `managedWorkspaceId`、`managedTurnId`（不输出本地 `qwen-session://` 链接）。
2. **`sent` + `notifyOnCompletion` + `list_sub_sessions` / `wait_sub_sessions`**：并行以 `sent` 模式发起 1 个本地 Daemon 子会话和 1 个 Managed 子会话；验证两者均出现在 `list_sub_sessions`，`wait_sub_sessions(mode: "all")` 能同时拿到两者结果，且 Managed Turn 完成后父 Daemon Session 收到完成通知。
3. **已有会话续聊（`sessionId`）**：携带上一步返回的 `sessionId` 与同一 `workspace: "managed:<workspaceId>"` 再次调用 `create_sub_session`，验证 Java 在原 Managed Session 上提交 Turn 2，不创建第二个会话。
4. **重试幂等**：模拟 loopback 响应丢包后以相同调用键重放，验证 Java 返回 `replayed: true`，全链路仅创建一个 Managed Session / Turn。
5. **目标待审批等待态**：在 `default` 模式下触发目标端需要人工审批的 Action，验证 Daemon 侧任务状态切换为 `waitingForInput: true` 且不误触发空闲超时，在目标 Managed Session 批准 Action 后任务正常完成并回传结果。
6. **双 child 对称性**：在 0.x child 与 `packages/qwen` child 下分别复跑用例 1、2，验证行为一致。

**负向与安全用例**

1. **未知 Managed ID 绝不回退本地**：`workspace: "managed:does-not-exist"` 必须 fail closed，即使本地 Daemon 存在同名目录也绝不误匹配。
2. **未受信任调用方拦截**：在 untrusted 本地 Daemon Workspace 中调用 `workspace: "managed:<validId>"`，必须在调用 Java 创建前被拒绝。
3. **Personal Worker 离线预检**：断开 `pw_<id>` 对应 Personal Worker，验证在调用 `sessions/create` 前即 fail closed，不产生僵尸 Managed Session。
4. **审批严禁提权且遵守目标策略**：
   - 调用方 `default` 指向默认 `yolo` 的 Managed Workspace → 实际以 `default` 创建，绝不提权。
   - 调用方 `yolo` 指向默认 `default` 的 Managed Workspace → 实际以 `default` 创建，严格尊重目标自身策略。
   - 调用方 `default` 试图续聊（`sessionId`）一个已存在的 `yolo` Managed Session → fail closed 拒绝。
5. **非法参数组合**：`managed:<id>` 与 `daemon`、与 `isolation: "worktree"`、与 `sessionId` + `name` 同时传入，或非法 ID（`managed:../etc`、`managed: `、`managed:`），全部确定性 fail closed。
6. **未开 `--managed` 干净降级**：普通 `qwen serve`（不带 `--managed`）下原有本地 `create_sub_session` 完全不受影响；传入 `workspace: "managed:<id>"` 明确报错且不回退本地。
7. **零密钥泄露核查**：检查 ACP child 环境变量、工具输出、错误信息与 `SubSessionTaskRegistry` 落盘 JSON，断言均不包含 `signingKey`、`managementToken`、`operatorToken`。
8. **旧版任务 API 兼容**：不带 `includeManagedSubSessions=true` 调用 `GET /session/:id/tasks?includeSubSessions=true` 不返回 Managed 行；带上 `includeManagedSubSessions=true` 才返回带 `managedWorkspaceId` 的行。

## 7. 已拍板决策（切片 1）

以下两项协议与策略决策均已拍板并在切片 1 中落地：

- **目标定址语法**：采用保留前缀 `workspace: "managed:<workspaceId>"`（不增加顶级工具参数、原生兼容现有 `permissions.ask/deny` 规则、与本地路径零碰撞）。
- **单调非提权审批策略**：保持 `min(callerMode, targetDefault)` 受目标 `availableApprovalModes` 约束（绝不越过调用方或目标 Workspace 默认策略；若无安全模式或续聊目标会话审批级别高于调用方，一律 fail closed 拒绝）。
