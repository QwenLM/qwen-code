# Managed Agent 扩展 MCP `trust` 支持设计

[English](2026-12-04-managed-mcp-trust.md) | [简体中文](2026-12-04-managed-mcp-trust.zh-CN.md)

状态：基于 PR 2（#19169）实现，对应 Issue #19164 的 `trust` 部分（`description` 与 `discoveryTimeoutMs` 在独立 PR 中实现）。

## 问题与基线行为

诸如 `browse-use` 等扩展包在其内置 stdio MCP 服务配置中声明了 `"trust": true`。本地 Qwen Code daemon 支持 MCP 服务的 `trust` 选项，并结合显式文件夹信任控制免确认执行。在 Managed Agent 中：

1. `parseManagedMcpRecipe` 会直接拒绝 `trust` 字段（报错 `Invalid Managed MCP recipe.`），导致扩展包无法准备和应用。
2. Hosted 会话没有本地目录信任信号，扩展 manifest 自身的声明绝不能单独授予免确认权限。
3. 运维/工作空间策略必须能够明确控制哪些发布者与 MCP 服务可以被授予 `trust`，同时保持拒绝规则与显式审批要求的最高优先级，并在拒绝时清晰指明具体 MCP 服务名与 `trust` 配置项。

## 设计方案与范围边界

本 PR 直接复用 PR 2（#19169）建立的发布者溯源（`ma_extension_package.publisher_actor_id`、`permission_declarations_json`）与 `ManagedExtensionPermissionPolicy` SPI：

### 本期范围

- 在 `ManagedMcpRecipe`（`packages/core/src/extension/managed-mcp-recipe.ts`）放开可选布尔字段 `trust`，拒绝非布尔值。
- 在 `ma_extension_package.permission_declarations_json` 中记录声明 `trust: true` 的 MCP 服务名（`{"schemaVersion": 1, "skills": {...}, "mcpTrust": ["browser"]}`），对预编译直传包回退读取活跃 bundle 中已校验的 `contributionsRef`。
- 在 `ManagedExtensionPermissionPolicy` 新增默认 fail-closed（`policy_disabled`）方法 `evaluateMcpTrust(Context, Pin, Publisher, String serverName)`，并在 `DefaultManagedExtensionPermissionPolicy` 中由 4 个 `qwen.managed-agent.extensions.*` 配置项驱动：
  - `mcp-trust-enabled`（默认 `false`）
  - `mcp-trust-allowed-actors`（默认空；精确 actor ID 或 `*`，始终复核发布者当前在目标 Workspace 具备 `OPERATOR` 权限）
  - `mcp-trust-allowed-sources`（默认空；精确 `ManagedExtensionSource.id()` 或 `*`，用于外部源绑定包）
  - `mcp-trust-allowed-servers`（默认空；精确服务名 `browser`、带扩展前缀的 `extensionId:browser` 或 `*`）
- 在 writer 鉴权的 `/skill-grants:query` 请求中扩展可选能力标记 `includeMcpTrust`（新版本 Harness 显式传 `true`，缺省为 `false` 以确保仅校验固定键集的旧 Harness 不会收到 `mcpServers`），并在响应中扩展可选 `mcpServers` 授权列表（为空或未传 `includeMcpTrust: true` 时省略），使 Hosted Harness 每次 Turn/takeover 通过单次查询同步刷新 Skill 授权与 MCP 信任状态（当不存在 Skill `allowedTools`、历史激活记录或 MCP `trust: true` 时跳过查询）。
- 在 `HostedWorkspaceToolTurn.permissionDecision` 中将已授权的 MCP `trust` 置于工具可用性、`disallowedTools`、Plan Mode、`PreToolUse` 钩子、Session `permissionRules.deny`/`ask`/`allow` 以及已激活 Skill 授权之后；扩展自身声明永不单独授予免确认。
- 在包预览/检视（`trustGranted`、`refusedOptions: [{ option: "trust", reason }]`）和会话资源只读视图（`GET /v1/agents/sessions/{sessionId}/resources` 及 WebShell 查询接口，返回 `trustDeclared`、`trustGranted`、`refusedOptions`）中透出拒绝诊断。
- 协商 `mcp-trust/1` Hosted Harness 能力（`HarnessFeature.MCP_TRUST`，依赖 `SESSION_EXTENSIONS`）；开启 `mcp-trust-enabled` 后，若在不支持该能力的旧 Harness 上创建会话或应用含 `trust: true` 的包，返回 `409 unsupported_feature`。

### 不在本期范围

- MCP `description` 与 `discoveryTimeoutMs`（在直接基于 `main` 的独立 PR 中实现）。
- 公开策略 CRUD REST 接口或 WebShell 策略编辑 UI（上层宿主产品可通过自定义 `ManagedExtensionPermissionPolicy` Spring Bean 接入自身策略存储）。

## 拒绝原因词表

| 原因码                   | 含义                                                                                                                      |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| `policy_disabled`        | 部署开关 `mcp-trust-enabled` 为 `false`，或自定义策略禁用了 MCP 信任。                                                    |
| `publisher_unauthorized` | 发布者 actor 或外部 `ManagedExtensionSource` 提供方未被策略授权，或发布者已失去目标 Workspace `OPERATOR` / `OWNER` 权限。 |
| `server_not_permitted`   | 该 MCP 服务名不在 `mcp-trust-allowed-servers` 或自定义策略允许范围内。                                                    |

## 验证与验收标准

1. 包准备支持 `trust: true` 和 `trust: false`，并拒绝非布尔值。
2. 未经策略授权时，声明 `trust: true` 的扩展 MCP 服务仍需人工确认，且预览/检视/会话资源均能指出具体 MCP 服务与被拒绝的 `trust` 选项及原因码。
3. 策略授权后，匹配的扩展 MCP 工具调用可免确认执行，同时 Session `permissionRules.deny`、`permissionRules.ask`、`PreToolUse` deny/ask 与 `disallowedTools` 始终优先。
4. 策略撤销或扩展包版本变更后，下一次 Turn 或重连立即失效。
