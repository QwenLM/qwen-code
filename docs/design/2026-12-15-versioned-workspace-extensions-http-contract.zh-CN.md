# 版本化 Workspace 扩展 HTTP 契约补全

[English](2026-12-15-versioned-workspace-extensions-http-contract.md) | [简体中文](2026-12-15-versioned-workspace-extensions-http-contract.zh-CN.md)

- **状态**: 已实现
- **日期**: 2026-12-15
- **关联 Issue**: [#20559](https://github.com/QwenLM/qwen-code/issues/20559)

## 问题背景与现状

在 `v0.30.0` 中，`qwen-code` 引入了版本化 workspace 扩展存储（`<QWEN_HOME>/extension-versions/<name>/<slot>/`）、支持 `activation: { scope: "workspace", workspaceId, versioned: true, declarationOwned?: boolean }` 的 `POST /extensions/install`，以及 `turn-readers.ts` 中的 workspace 作用域 turn-reader 隔离。

但对于在滚动升级期间和长生命周期多 workspace 宿主机上集成 `qwen serve` 的外部控制平面，HTTP 契约仍有 5 处缺口：

1. **缺少能力声明标志**：旧版 daemon（例如 `v0.29.8`）不会拒绝 `POST /extensions/install` 上的未知字段，发送 `activation.versioned: true` 会静默退化为修改全局单槽扩展存储。由于 `GET /capabilities` 未宣告版本化 workspace 扩展能力，宿主机无法通过 HTTP 安全探测支持性。
2. **workspace 扩展列表缺少版本元数据**：`GET /workspaces/:workspace/extensions` 未返回 `versionKey`、`versionSlot` 以及调用方提供的压缩包摘要（`sourceDigest`），导致外部宿主机必须额外维护旁路回执文件才能判断某个 workspace 是否已运行指定压缩包。
3. **批量 workspace 激活仍执行全局 turn-reader 检查**：单个 workspace 激活路由已将 turn-reader 检查限定在目标 workspace，但 `PUT /workspaces/:workspace/extensions/activation`（`ExtensionStore.mutateMany`）仍检查全局所有 turn-reader，导致无关兄弟 workspace 的活跃 turn 会阻塞当前 workspace 的批量激活。
4. **解绑时静默回退到全局普通扩展与禁用态无法回收的矛盾**：调用 `DELETE /workspaces/:workspace/extensions/:extensionId/activation` 移除版本化绑定后，会静默回退并激活 `<QWEN_HOME>/extensions/` 下的同名旧版普通全局扩展；而调用 `state: "disabled"` 禁用则会保留 `workspaceOverrides` 条目，导致 `prune` 无法回收闲置槽位。
5. **缺少 HTTP prune 端点**：回收无引用的版本化槽位只能通过命令行调用 `qwen extensions prune`。

## 目标与非目标

### 目标

- 在 `GET /capabilities`（`features[]`）中宣告 `versioned_workspace_extensions`，便于控制平面在滚动升级期间安全探测完整 HTTP 契约。
- 在 `GET /workspaces/:workspace/extensions` 返回 `versionKey`、`versionSlot` 和可选的不透明 `sourceDigest`，并在 `POST /extensions/install` 接收并持久化可选的不透明 `sourceDigest`（包含多 workspace 幂等复用同一槽位的场景）。
- 将 `PUT /workspaces/:workspace/extensions/activation`（`ExtensionStore.setWorkspaceActivations` / `clearWorkspaceActivations`）的 turn-reader 检查收敛至目标 workspace。
- 在保持现有 CLI 与存储默认语义不变的前提下，支持干净解绑或回收仅禁用状态的版本化 workspace 绑定，且不静默复活同名全局普通扩展。
- 在 `qwen serve` 中提供 `POST /extensions/prune`，支持 `dryRun`、`missingWorkspaces` 和 `pruneDisabled`，并保护所有已注册可信本地 workspace 的 `.qwen/extensions.json` 声明。

### 非目标

- 不改变未显式传入 `suppressGlobalFallback` 或 `pruneDisabled` 时 `clearWorkspaceActivation` 与 `qwen extensions prune` 的默认行为。
- 不在 `qwen serve` 中新增后台周期性空闲 GC（显式 `POST /extensions/prune` 为控制平面提供确定性控制）。
- 不在共享 TypeScript 协议类型之外新增未请求的 `DaemonClient` 运行时方法。

## 架构方案与设计决策

### 1. 能力标志（`versioned_workspace_extensions`）

在 `SERVE_CAPABILITY_REGISTRY`（`packages/sdk-typescript/src/daemon/capabilities.ts`）中注册无条件基础能力 `versioned_workspace_extensions: { since: 'v1' }`，并同步更新能力对齐表与 Web Shell 能力映射表。跨版本集群中的客户端在发送 `activation.versioned: true`、`sourceDigest`、`suppressGlobalFallback` 或调用 `POST /extensions/prune` 前应先探测该标志。

### 2. 列表元数据与按 Workspace 隔离的 `sourceDigest`

- `POST /extensions/install` 接收可选的不透明 `sourceDigest`（非空字符串、最多 256 字节 UTF-8、禁止 ASCII 控制字符），并在终态操作结果中回显。
- 对于 workspace 作用域安装（包括版本化槽位的幂等复用），`ExtensionStore` 将 `sourceDigest` 持久化在 `ExtensionPolicy.workspaceSourceDigests[canonicalWorkspace]`，即使两个 workspace 复用了同一个去重内容槽位，各自调用方的摘要也保持独立。版本化安装不会将 `sourceDigest` 写入共享槽位的 `.qwen-extension-install.json`。对于 user 作用域安装，`sourceDigest` 写入 `ExtensionInstallMetadata.sourceDigest`。
- 当 workspace 在未提供 `sourceDigest` 的情况下重新安装或幂等复用槽位、切换槽位、清除 workspace 激活或被 `prune` 移除引用时，同步清理对应的 `workspaceSourceDigests[canonicalWorkspace]`。
- `GET /workspaces/:workspace/extensions` 返回 `versionKey`（安装元数据中存在时）、`versionSlot`（版本化槽位时）和 `sourceDigest`（优先读取 `policy.workspaceSourceDigests[canonicalWorkspace]`，非版本化条目回退读取 `installMetadata.sourceDigest`）。

### 3. Workspace 作用域批量激活

- `ExtensionStore.mutateMany` 新增可选 `workspace?: string` 参数，透传给 `withWritableLock` 和 `writeSnapshotUnlocked`。
- `setWorkspaceActivations`、`clearWorkspaceActivations` 和 `clearDeclarationWorkspaceOverrides` 传入规范化后的目标 workspace 路径，使兄弟 workspace 中的活跃 turn-reader 不再阻塞操作；目标 workspace 自身的活跃 turn-reader（以及旧版无作用域 UUIDv4 reader）仍会返回 `extension_store_in_use`。
- 若 `mutateMany` 检测到较新的旧版 `extension-enablement.json` 投影并执行跨扩展导入，则 `writeSnapshotUnlocked` 回退为全局 turn-reader 检查，确保跨 workspace 导入安全。
- `ExtensionStore.setDefaultActivations` 影响全局 `defaultActivation`，保持全局无作用域检查。
- `PUT /workspaces/:workspace/extensions/activation` 与单个 workspace 激活路由向 `sendOperation` 传入 `targetRuntime: runtime`，确保在 store 锁内重新校验 workspace 代际所有权。

### 4. 解绑与仅禁用回收时抑制全局普通扩展回退

- `DELETE /workspaces/:workspace/extensions/:extensionId/activation` 接收可选布尔参数 `suppressGlobalFallback`（支持查询参数或 JSON 请求体）；`PUT /workspaces/:workspace/extensions/activation` 在 `state: "inherit"` 时同样接收可选 `suppressGlobalFallback: true`。
- 当 `suppressGlobalFallback: true` 清除版本化 workspace 绑定（包括 `.qwen/extensions.json` 声明拥有的条目）时，store 在同一个 workspace 作用域事务内为同名非版本化全局扩展记录 `workspaceOverrides[canonicalWorkspace] = 'disabled'`。版本化槽位不再持有该 workspace 的引用而可立即被 `prune` 回收，同时同名全局普通扩展不会被复活。
- `pruneUnusedVersions` 新增可选参数 `pruneDisabled: true`：对于 `defaultActivation: 'disabled'`、无旧版路径规则、非 `declarationOwned` / 非受保护且不存在任何 `'enabled'` workspace 覆写（仅禁用）的版本化槽位，会为每个禁用它的 workspace 在同名非版本化主扩展上写入 `workspaceOverrides[ws] = 'disabled'`，随后移除禁用引用与 workspace 环境变量文件并回收槽位。
- 省略 `suppressGlobalFallback` 与 `pruneDisabled` 时，现有默认语义保持完全不变。

### 5. 进程全局 `POST /extensions/prune` 路由

- 路由归属：**process-global**，受 `mutate({ strict: true })` 保护，通过 `sendOperation(..., { skipRefresh: true })` 执行，支持 `?waitForTurnDrainMs=...`。
- 请求体：可选 `{ dryRun?: boolean, missingWorkspaces?: boolean, pruneDisabled?: boolean }`（非布尔值返回 400）。
- 调用 `extensionManager.pruneUnusedVersions` 前，遍历 `workspaceRegistry` 中所有已注册的可信本地 workspace，收集其 `.qwen/extensions.json` 中声明的扩展 ID 并作为 `additionalProtectedIds` 传入，防止误删。
- 返回 `202`，终态结果为 `{ status: 'pruned', dryRun, removedWorkspaceRefs, pruned: [{ extensionId, name, versionSlot }] }`。

## 约束与风险

- **prune 的 turn-reader 安全性**：`POST /extensions/prune` 获取全局可写锁，因为解绑前已启动的活跃 turn 在结束前仍可能读取目标槽位文件。调用方可通过 `?waitForTurnDrainMs=...` 等待在途 turn 排空。
- **状态文件兼容性**：`workspaceSourceDigests` 为 `ExtensionPolicy` 可选字段并在 `parseState` 中校验，不含该字段的旧快照可无缝加载。
- **文档契约**：协议文档更新需持续通过 `capabilities-docs-contract.test.ts` 与 `rest-integration-docs-contract.test.ts` 的校验。

## 验证计划与验收标准

1. `GET /capabilities` 宣告 `versioned_workspace_extensions`，且通过能力对齐测试与服务特性测试。
2. `POST /extensions/install` 校验并按 workspace 持久化不透明 `sourceDigest`（覆盖首次安装与幂等复用），并在 `GET /workspaces/:workspace/extensions` 中回显 `versionKey`、`versionSlot` 与 `sourceDigest`。
3. `PUT /workspaces/:workspace/extensions/activation` 在兄弟 workspace 持有活跃 turn-reader 租约时成功执行，在目标 workspace 持有活跃租约时返回 `extension_store_in_use`。
4. `DELETE /workspaces/:workspace/extensions/:extensionId/activation?suppressGlobalFallback=true` 与批量 `state: "inherit"` 搭配 `suppressGlobalFallback: true` 在解绑版本化槽位的同时不复活同名旧版全局扩展，且 `POST /extensions/prune` 可立即回收该槽位。
5. `POST /extensions/prune` 校验参数，支持 `dryRun`、`missingWorkspaces` 与 `pruneDisabled`（回收仅禁用槽位时同样抑制全局扩展回退），并保护所有已注册可信 workspace 的 `.qwen/extensions.json` 声明。
