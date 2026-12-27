# Managed Personal Worker 目录浏览器

[English](2026-12-26-managed-personal-worker-directory-browser.md)

## 状态

2026-12-26 提议实现。

## 问题陈述

Managed Web Shell 的工作区创建对话框可以浏览本机目录，但 Personal Worker 工作区只能从独立的计算节点管理卡片创建。因此，即使存在在线 Personal Worker，对话框仍会在 Managed Agent 所在主机上创建工作区。

Personal Worker 已经支持目录探测和外部工作区注册，但不支持受限的子目录列表。Managed Web Shell 还需要一个同源、经过认证的路由：浏览器代码不能拿到或转发 Worker Gateway 管理令牌。

## 当前状态

- `packages/cli/src/worker/personal-worker-agent.ts` 支持 `PROBE_DIR` 和 `REGISTER_STORAGE`。
- `packages/worker-gateway` 暴露 `/v1/personal-workers/probe-directory` 和 `/v1/personal-workers/workspaces`，但没有目录列表操作。
- `packages/web-shell` 有 `WorkerWorkspaceBindDialog`，可以输入路径并探测，但尚未接入 Managed 主工作区创建对话框。
- `packages/serve/src/managed-local-worker-management.ts` 已按白名单代理同源 Personal Worker 管理路由（`GET /nodes`、`POST /probe-directory`、`POST /workspaces` 等）并实施回环、前门 bearer 与服务端请求头注入，但尚未放行 `POST /v1/personal-workers/list-directory`。
- Java Managed Agent 工作区契约仍面向本机/SSH，Personal Worker 外部存储不需要修改它们。

## 目标

1. 为 Personal Worker 协议增加有界的直接子目录列表操作。
2. 通过 Worker Gateway 暴露该操作，并保持租户和操作者隔离。
3. 通过经过认证的 Managed Web 前门只代理需要的 Personal Worker 管理路由。
4. 在 Managed 主工作区创建对话框中增加 Personal Worker 位置。
5. 用户可以选择在线节点，浏览其允许的根目录和子目录，选择目录并注册为 Managed 工作区。
6. 目录浏览不可用时仍保留手工输入路径和目录探测。
7. 保持凭据只在服务端，并在不明确的重试中保持工作区创建幂等。

## 范围边界

- 不修改 Java 公共 OpenAPI 契约或 SSH Runtime 节点契约。
- 不返回文件、文件内容、大小、时间戳、符号链接元数据或任意文件系统元数据。
- 不增加通用的浏览器到上游代理。
- 不让工作区创建依赖新的列表操作；`REGISTER_STORAGE` 仍是权威校验。
- 不在 `/managed/boot` 暴露 `X-Qwen-Management-Token`、租户标识或操作者标识。
- 不增加自动节点放置；用户明确选择 Personal Worker 节点。

## 方案

### Worker 协议

在 `RelayKind` 和 `PersonalWorkerAgent.handleRequest()` 中增加 `LIST_DIR`。请求体为 `{ path }`。Worker 先用已有的 `evaluateDirectoryAccess()` 策略检查请求路径。对于允许访问的目录，返回规范化路径、直接子目录以及截断标记：

```json
{
  "exists": true,
  "isDirectory": true,
  "allowed": true,
  "canonicalPath": "/Users/alice/Work",
  "directories": [
    { "name": "repo", "canonicalPath": "/Users/alice/Work/repo" }
  ],
  "truncated": false
}
```

Worker 会对每个子目录执行 `realpath`，并用同一组允许根目录再次检查。解析后逃出允许根目录的符号链接子目录会被忽略。操作最多返回 256 个目录，超过时设置 `truncated: true`。新 Worker 宣布 `files/list-dir/1`；已有的 `files/1` 仍然有效。

对于允许根目录之外的路径，Worker 返回不暴露信息的拒绝结果。

### Worker Gateway

增加 `POST /v1/personal-workers/list-directory` 以及节点作用域版本。Gateway：

- 要求调用者提供租户和操作者上下文；
- 要求节点属于当前操作者、处于 active 且在线；
- 只以 `LIST_DIR` relay 请求发送 `{ path }`；
- 校验 Worker 响应结构和规范化路径；
- 将不支持或格式错误的 Worker 响应映射为确定性错误；
- 保持现有跨租户/跨操作者请求统一返回 404 的行为。

浏览器客户端增加 `listDirectory(nodeId, path, signal)`。旧 Gateway 缺少该路由时按不支持处理，而不是让工作区创建失败。

### Managed Web 前门

在 `packages/serve/src/managed-local-worker-management.ts` 现有的同源白名单中，与 `POST /v1/personal-workers/probe-directory` 并列放行 `POST /v1/personal-workers/list-directory`，只投影转发 `{ nodeId, path }`。

该路由直接继承既有前门保护：回环来源与主机校验、前门 daemon bearer 认证、服务端注入 `X-Qwen-Tenant-Id` / `X-Qwen-Actor-Id` / `X-Qwen-Management-Token`、`redirect: 'error'`、64 KiB 请求体与 1 MiB 响应体有界 JSON 处理、令牌回显拒绝以及 `Cache-Control: no-store`。`/managed/boot` 不新增任何网关凭据。

### 主工作区对话框

`WorkspaceBindingCreator` 从 Managed provider 获取可选的 Personal Worker 客户端。可用时，创建对话框渲染唯一统一的执行位置选择器（`WorkspaceExecutionTargetSection`，包含「本机（Local）」与「远程 Worker 节点」及节点列表，与 #22633 集成；合并后原先的独立 `managed-workspace-location-select` 选择器已移除，绝不同时渲染两个位置选择器）。下方目录浏览器挂载在该目标分区的远程分支内部。选中节点后：

1. 从节点第一个 `allowedRoot` 开始；
2. 对该根目录调用 `LIST_DIR`；
3. 显示直接子目录和面包屑/当前目录控件；
4. 使用 Worker 返回的规范化路径，而不是在客户端拼接路径；
5. 当列表操作不支持时仍保留手动输入路径和 `PROBE_DIR` 回退。

选中的 Personal Worker 路径和工作区操作使用同一个幂等 key 持久化。不明确的请求失败时复用该 key。创建调用已有的 Gateway 工作区注册路由。成功后对话框刷新 Java workspace binding，只有在 Managed Agent 报告该工作区为 active 且可创建会话后，才选中它。

## 设计决策与理由

### 使用同源代理，而不是向浏览器提供 Gateway 凭据

浏览器已经有 daemon bearer，前门拥有租户/操作者身份。把管理令牌传给 Web Shell 会让控制面凭据进入浏览器状态。`packages/serve` 中的路由白名单保留现有信任边界，并同时适用于 Managed-only 和双路径本地 Managed 部署。

### 只列直接子目录

对话框需要导航，而不是文件管理器。只返回目录可以减少信息泄露和响应大小。返回规范化路径可以避免平台相关的路径拼接错误，尤其是在 Windows 上。

### 能力标识加 HTTP 回退

协议版本仍为 1，因为 `LIST_DIR` 是增量能力。新 Worker 宣布 `files/list-dir/1`，但客户端也处理 404/405/501，使旧 Gateway 或混合部署能平滑回退到手工输入路径。

### Personal Worker 位置与 SSH 注册分离

Personal Worker 是出站连接、已配对的设备，所有权由 Gateway 管理。SSH Runtime 注册具有不同的生命周期和 Java 契约。对话框可以共享视觉组件，但不能通过 `/runtime-nodes/query` 路由 Personal Worker 请求。

### 注册仍然是权威操作

目录列表只是 UI 辅助。Worker 在 `REGISTER_STORAGE` 时会重新校验选中的规范化路径，因此列表后目录消失或权限改变时会安全失败。

## 约束

- 所有用户提供的路径都是不可信输入。
- 允许根目录检查必须基于 realpath 并默认拒绝。
- 枚举期间目录项可能消失或发生变化。
- 节点可能在列表、浏览、探测和创建之间改变状态。
- 旧版本 Worker/Gateway 可能不支持 `LIST_DIR`。
- 对话框在窄屏、键盘操作、加载、空结果、拒绝、离线和错误状态下都必须可用。
- Personal Worker 创建属于外部操作，不明确失败时必须使用稳定的幂等 key。

## 风险与缓解

- **允许根目录之外的路径泄露：** 复用 `evaluateDirectoryAccess`，对每个子项执行 realpath，并对越界失败返回不透明结果。
- **凭据泄露：** Gateway 管理凭据保留在 `packages/serve`，不加入浏览器 boot 数据或客户端默认配置。
- **过期的浏览响应：** 取消请求，并用节点/路径序列号保护状态更新。
- **重复外部注册：** 在用户放弃前持久化并复用 pending 幂等 key。
- **旧部署：** 不支持时隐藏浏览能力，但保留手工探测/创建。
- **目录过大：** 限制条目数量并返回截断标记。

## 验证计划

- 运行 CLI policy 和 Personal Worker request-handler 聚焦测试。
- 运行 Worker Gateway 路由、所有权、格式错误响应、离线和上限测试。
- 运行 Worker Gateway client 的路由/body/header 形状和不支持回退测试。
- 运行 `WorkspaceBindingCreator` 的节点选择、根目录导航、过期响应、pending 重试和 Java read-back 测试。
- 运行 `managed-local-worker-management` 的 `/list-directory` 字段投影、bearer/回环校验、路由白名单、服务端身份注入和凭据不泄露测试。
- 构建并 typecheck 受影响的 TypeScript 包。由于不修改 Java 契约，Java 公共 API 测试保持不变。
- 在可用时针对真实 Local Gateway 和 Personal Worker 执行 `.qwen/e2e-tests/2026-12-26-managed-personal-worker-directory-browser.md`。

## 验收标准

1. 带有 `files/list-dir/1` 的新 Personal Worker 可以在 Managed 主工作区创建对话框中选择。
2. 对话框可以从允许根目录进入直接子目录，并选择规范化路径。
3. 选中的远端路径可以创建 Managed external workspace，并在 Java read-back 后在同一对话框中可用。
4. 允许根目录之外、符号链接逃逸、缺失、非目录和不可读目录不会泄露未授权文件系统状态。
5. 旧 Gateway/Worker 仍保留手工输入路径和探测/创建流程，不产生致命 UI 错误。
6. 浏览器流量从不包含 Worker Gateway 管理令牌。
7. 跨租户和跨操作者 Gateway 请求仍被拒绝。
8. 目录结果有界，且超过上限时有截断标记。
9. 不明确的创建重试复用同一个幂等 key。

## 待定问题

- 后续版本是否需要为每个节点增加可配置的目录条目上限；初始实现固定为 256。
- 后续是否加入自动节点放置 UI；本次明确排除。
