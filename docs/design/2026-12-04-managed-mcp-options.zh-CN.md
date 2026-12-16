# Managed Agent 扩展 MCP `description` 与 `discoveryTimeoutMs` 支持设计

[English](2026-12-04-managed-mcp-options.md) | [简体中文](2026-12-04-managed-mcp-options.zh-CN.md)

状态：直接基于 `main` 实现，对应 Issue #19164 前半部分（`trust` 需结合工作空间权限策略，在独立 PR 中实现）。

## 问题与基线行为

诸如 `browse-use` 等扩展包在其 MCP Server 定义（`mcpServers.<name>`）中声明了每服务器粒度的 `description` 与 `discoveryTimeoutMs` 配置，与本地 Qwen Code daemon 的 `MCPServerConfig` 保持一致。

在当前的 Managed Agent 中：

1. `parseManagedMcpRecipe` 仅允许 `command`、`args`、`env`、`timeout`、`url`、`httpUrl`、`headers` 与 `type` 8 个字段，声明 `description` 或 `discoveryTimeoutMs` 会在包准备阶段报错 `Invalid Managed MCP recipe.`。
2. `ManagedMcpRuntime` 对 `client.connect` 及目录列举（`tools/list`、`resources/list`、`prompts/list`）统一使用写死的 25 秒常量（`TIMEOUT_MS`），而 recipe 中的 `timeout` 仅控制工具调用超时（`timeoutMs`，默认 600 秒），缺少独立的发现超时覆盖与服务器级 `description` 元数据。

## 设计方案与范围边界

### 本期范围

- 在 `ManagedMcpRecipe`（`packages/core/src/extension/managed-mcp-recipe.ts`）中支持可选字段 `description` 与 `discoveryTimeoutMs`：
  - `description`：不含 NUL 字节的字符串，UTF-8 字节长度上限 `4096`，确保存储后的目录资源安全处于内联资源大小限制之内。
  - `discoveryTimeoutMs`：安全整数毫秒值（`100..300_000`），与 daemon 发现超时上下限（`MIN_DISCOVERY_TIMEOUT_MS`..`MAX_DISCOVERY_TIMEOUT_MS`）一致。
- 将扩展 recipe 中的可选 `description`（空白时省略）与 `discoveryTimeoutMs` 透传至 `ManagedMcpDefinition`（`managed-extension-manifests.ts`），并在 `ManagedMcpRuntime`（`managed-mcp-runtime.ts`）清单解析中严格校验。
- 在 MCP 发现流程中独立于工具调用 `timeoutMs` 应用 `discoveryTimeoutMs`：
  - 当配置了 `discoveryTimeoutMs` 时，`mcp-configure` 在 `client.connect` 与目录列举（`tools/list`、`resources/list`、`prompts/list`）之间共享单一发现时间预算（`Date.now() + discoveryTimeoutMs`）；`mcp-discover` 刷新目录时同样受该发现预算约束。
  - 当省略 `discoveryTimeoutMs` 时，完全保留现有 `TIMEOUT_MS`（`25_000` ms）默认行为。
  - 工具调用（`mcp-invoke`）继续使用 `timeoutMs ?? REQUEST_TIMEOUT_MS`（`600_000` ms），完全不受 `discoveryTimeoutMs` 影响。
- 端到端保留并展示服务器级 `description` 元数据：
  - 包预览与检视接口（`ManagedPackageInspection.mcpServers[].recipe`）自动保留校验后的 recipe 字段。
  - `ManagedMcpCatalog` 在 `description` 非空时携带可选字段 `description`（未配置时省略，现有输出保持字节级兼容）。
  - `HostedMcpSession.tools()` 在存在服务器 `description` 时将其附加到暴露给模型的 MCP 工具描述中。
  - Managed Agent 服务端在会话资源诊断（`ManagedDiagnosticMcpServer`，同时支持从扩展贡献清单与已发布目录读取）及公开 MCP 目录（`PublicMcpServerCatalog`）中透出可选 `description`，并同步更新 OpenAPI 规范与 WebShell 生成类型。
  - WebShell `ManagedDiagnosticsPanel` 在存在 `server.description` 时渲染该说明信息。
- `includeTools` 按 MCP 服务公布的工具名精确选择。托管运行时将所选工具写入会话目录，并在调用时校验目录。空列表选择零个工具。省略该字段时使用服务发现的全部工具。

### 不在本期范围

- 每服务器 `trust` 自动批准依赖工作空间权限策略授权与拒绝诊断，已拆分至堆叠在共享扩展权限策略底座（#19169）之上的独立 PR。
- `cwd`、`tcp`、`excludeTools`、`oauth`、`alwaysLoadTools` 等选项仅适用于本地 daemon。

## 验证与验收标准

1. 在 stdio 或 HTTP/SSE MCP Server 中配置 `description` 与 `discoveryTimeoutMs` 的扩展包可以正常编译、检视与暂存；非法值（非字符串、含 NUL 字节、超长 `description`、非整数 / 小于 `100` / 超过 `300_000` 的 `discoveryTimeoutMs`）会被拒绝。
2. 在 `ManagedMcpRuntime` 中，`discoveryTimeoutMs` 独立于工具调用 `timeoutMs` 约束连接与目录发现，省略时保留现有 25 秒默认值。
3. 非空 `description` 在运行时目录、模型工具描述、会话资源诊断（`ManagedDiagnosticMcpServer`）、公开 MCP 目录（`PublicMcpServerCatalog`）与 WebShell 诊断面板中端到端保留并展示；未配置时现有输出完全不变。
