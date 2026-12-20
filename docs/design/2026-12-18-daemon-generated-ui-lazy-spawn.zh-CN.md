# 内置 Generated UI MCP Server 按需懒启动与空闲回收

[English](2026-12-18-daemon-generated-ui-lazy-spawn.md) | [简体中文](2026-12-18-daemon-generated-ui-lazy-spawn.zh-CN.md)

状态：已实现并完成本地验证（基线 `812d5fc9092e`，切片提交 `b8f4b8293f6f`，集成 A/B `05ab03514824`）。

## 问题背景

本机运行 7 个活跃 ACP 子进程的 `v0.30.6` Daemon 实测显示，每个 ACP 子进程均急切常驻一个 `node .../generated-ui/main.js` MCP 子进程（单个 82–88 MiB RSS，合计约 600 MiB，占整个子进程树的 12%），即便绝大多数代码会话全程 0 次调用 `generated_ui_show`。

根因在于 `bundledGeneratedUi` 以普通 stdio MCP server 注册且开启 `alwaysLoadTools: true`，导致每个会话初始化都必须急切 spawn 独立 Node 进程完成 `initialize` + `tools/list`，仅为了拿到 1 个随包固定不变的工具 schema 与资源 URI。

## 目标与非目标

### 目标

- 工具发现阶段直接静态注册 `mcp__generated-ui__generated_ui_show` 工具声明与 `ui://qwen-code-generated-ui/view-v1.html` 资源元数据，实现 **0 子进程 spawn**、0 连接池槽位占用。
- 仅在模型首次实际调用 `generated_ui_show` 或执行 `readResource('generated-ui', ...)` 时按需懒启动（或经 `McpTransportPool` attach）`generated-ui/main.js`，并对并发调用做 single-flight 合并。
- 复用 `mcpToolIdleTimeoutMs`（默认 5 分钟）实现空闲自动回收，回收后保留静态声明并在下次调用时透明重建。
- 通过真实 `integrations/generated-ui/dist/bundled-main.js` 的逐字段防漂移测试钉死静态声明一致性。

### 非目标

- 不跨独立 ACP 进程共享同一个 `generated-ui` 子进程（保持 ACP 间状态与故障隔离）。
- 不改变 `experimental.generatedUi: false`、未信任目录、待审批状态以及用户自定义 `generated-ui` manual server 的既有行为。

## 方案设计

### 1. 静态内置工具与资源定义（`packages/core/src/config/generated-ui.ts`、`mcp-tool.ts`）

- 声明与 `integrations/generated-ui` 逐字段一致的 `generated_ui_show` 工具 schema、annotations、`_meta`（含 `BUNDLED_GENERATED_UI_URI`）及资源条目。
- 新增 `createBundledGeneratedUiTool`，在执行时先通过 manager 懒连接入口获取真实 MCP client 再发起调用。

### 2. Single-Flight 懒生命周期与空闲回收（`packages/core/src/tools/mcp-client-manager.ts`、`mcp-client.ts`、`config.ts`）

- 批量与增量发现阶段直接静态注册工具与资源，状态保持 `CONNECTED` 且 `getMcpClientAccounting().subprocessCount === 0`。
- 首次调用 `generated_ui_show` 或 `readResource('generated-ui', ...)` 时走统一的 `ensureBundledGeneratedUiClient()`（并发 single-flight、`bundledEpoch` 防 `stop()`/禁用竞态泄漏、支持 `AbortSignal`）。
- 维护 `inFlightCount` 与基于 `mcpToolIdleTimeoutMs` 的 `.unref()` 空闲定时器：空闲后单会话模式以 `suppressStatusUpdate` 断开子进程（保持静态工具可见），池化模式调用 `release()` 触发原生 drain 回收。
- `Config.getFailedMcpServerNames` 改为统一查询 manager 状态。

## 设计决策、约束与风险

- **防漂移守卫**：`mcp-client-manager.bundled-generated-ui.test.ts` 直接启动真实 `integrations/generated-ui/dist/bundled-main.js` 逐字段比对静态常量；后续修改 `integrations/generated-ui` 的 schema/description/CSP 须同步更新 `packages/core/src/config/generated-ui.ts`。
- **懒启客户端不挂周期性健康检查**：按需拉起的内置 `generated-ui` 客户端不启用周期性健康检查定时器；若本地子进程在两次调用之间意外退出，下次调用会检测到非 `CONNECTED` 状态并透明重建新进程。
- **工作区重启隔离（`restorePooledConnection`）**：池化工作区 MCP 重启在 `restorePooledConnection` 中排除懒启内置 `generated-ui`，避免重启时对空闲会话急切触发 `pool.acquire`。
- **手动配置隔离**：用户自定义同名 `generated-ui` server 仍走常规 MCP 生命周期，不受静态声明拦截。
- **单一空闲旋钮（`mcpToolIdleTimeoutMs`）**：单次调用的无响应中止超时被复用为内置 `generated-ui` 子进程的空闲回收/驻留超时，没有独立的回收旋钮。调低它（例如 15s）会更早中止卡住的调用，同时也会更早杀死空闲子进程，重新引入冷启动延迟；`0` 会同时禁用单次调用中止与空闲回收，使子进程常驻。默认值一致（300s），故该耦合在默认配置下无副作用。
- **行数棘轮约束**：`mcp-client-manager.ts` 净增 632 行（+638/−6，非阻断 Advisory，Exit 0）。

## 验证计划与验收标准

- 单元测试：`packages/core` 内置 generated-ui 套件（`mcp-client-manager.bundled-generated-ui.test.ts` 14/14、`mcp-client-manager.bundled-generated-ui.guards.test.ts` 4/4、`mcp-client-manager.bundled-generated-ui.lifecycle.test.ts` 4/4，共 22/22 通过：覆盖真实 `bundled-main.js` 防漂移、端到端懒启/回收、首启失败状态保留、池化空闲回收状态恢复、连接中禁用状态、原地配置变更重发现以及 `disconnectServer` 后禁用/移除在池化/增量/全量/单服发现下的静态清理） + `packages/core` `config.test.ts`（1159/1159 通过） + `packages/cli` `generated-ui-settings.test.ts`（17/17 通过）。
- 打包 Daemon 真机 A/B（集成提交 `05ab03514824` vs 基线 `812d5fc9092e`，真实 `dist/cli.js serve` 加载 ACP 会话）：每个 ACP 进程下 `generated-ui/main.js` 子进程由 **1 个（83.8 MiB RSS）** 降为 **0 个（0 MiB RSS）**（按线上 7 个 ACP 进程计立省约 587 MiB）。

## 后续工作

- 可选将 `mcp-client-manager.ts` 中的内置 `generated-ui` 懒生命周期辅助抽离至独立 `packages/core/src/tools/mcp-bundled-generated-ui.ts`，消除非阻断棘轮 Advisory。
- 独立验证变异矩阵披露的覆盖残留：单分支变异 `m13`（忽略断连抑制）与 `m24`（移除 release 重发布）在已覆盖的 standalone 路径上是冗余防御——仅其组合 `m26` 承重且由验证 harness 钉死；`m04`/`m21`/`m23` 同为冗余单分支，其组合已被提交套件杀死。不为冗余单分支新增提交测试。
