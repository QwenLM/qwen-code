# Managed 组件调用耗时与 Turn Trace UI 设计（S3）

[English](2026-12-18-managed-component-timings-ui.md) | [简体中文](2026-12-18-managed-component-timings-ui.zh-CN.md)

- **状态**：已实现（S3 切片；已在同一 PR 中完成父端接线）
- **日期**：2026-12-18
- **所属包**：`packages/web-shell`

## 问题背景

Managed Agent 的 Dogfooding 会话已在 Usage & Time 面板中展示模型与工具统计，
但跨组件调用耗时（`harness`、`runtime_worker`、`session_store`、`client_files`、
`event_dispatch`）以及按 Turn 关联的 `traceId` 与外部 Trace 跳转链接在 Web Shell
界面中尚不可见。补齐该能力时，必须在服务端未开启 capability 时保持零开销、不侵入
现有 daemon/Managed 面板，同时守住跨会话防串与外部链接安全边界。

## 目标与范围边界

### 目标

1. 提供独立、默认折叠的 `ManagedComponentTimingsSection`：仅当 `enabled === true`
   （对应 `capabilities.componentTimings`）且用户展开时，才发起
   `POST /api/agent/web-shell/v1/session-component-timings/query` 查询并渲染。
2. 展示 5 大跨组件调用组（`harness`、`runtime_worker`、`session_store`、
   `client_files`、`event_dispatch`）的聚合指标（次数、总耗时、均值、最大单次耗时、
   错误数、毫秒级阶段细分）、最近慢调用 Top 列表与最近 Turn Trace 列表。
3. 提供独立的 `ManagedTurnTraceList` 组件供 `ManagedComponentTimingsSection`
   渲染，支持兼容非安全上下文的一键复制 `traceId` 与严格协议白名单校验的外部
   `traceUrl` 跳转。
4. 自包含 5 语种（`en`、`zh-CN`、`zh-TW`、`ru`、`ar`）译文、暗浅主题、RTL 布局与
   缩放字号 token，本切片不触碰任何共享文件。

### 非目标与切片边界

- S3 **不修改** `ManagedUsageTab.tsx`、`ManagedDiagnosticsPanel.tsx`、
  `TokenUsagePanel.tsx`、`java-managed-agent-client.ts`、
  `java-managed-agent-provider.ts`、`managed-agent-provider.ts`、
  `token-usage-messages.ts`、`i18n-zh-tw.ts`、`App.tsx` 或任何 Java 文件，由父会话
  通过数行接线完成合入。
- 禁止引入任何 `daemon/**` 导入，保持 Managed 入口隔离与 `build-artifact.test.ts`
  构建产物约束。

## S2 ↔ S3 共享 JSON 契约

路由：`POST /api/agent/web-shell/v1/session-component-timings/query`
请求体：`{ "sessionId": string }`

响应结构（`schemaVersion: 1`）：

- `schemaVersion`：必须为 `1`
- `sessionId`：必须严格等于请求的 `sessionId`
- `availability`：`'available' | 'not_recorded' | 'disabled'`
- `scope`：`'process_memory'`
- `capturedSince`：`number | null`
- `updatedAt`：`number | null`
- `truncated`：`boolean`
- `groups`：`ManagedComponentTimingGroup[]`（`harness`、`runtime_worker`、
  `session_store`、`client_files`、`event_dispatch`）
- `slowCalls`：`ManagedComponentSlowCall[]`
- `recentTurns`：`ManagedComponentTurnTrace[]`

## 架构方案与设计决策

### 模块划分（零共享文件重叠）

| 文件                                                                  | 职责                                                                                                                                              |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `client/components/managed/managed-component-timings-types.ts`        | S2 ↔ S3 TypeScript 契约与 `ManagedComponentTimingsReader` 抽象                                                                                   |
| `client/components/managed/managed-component-timings-client.ts`       | `validateManagedComponentTimingsSnapshot` 响应校验/净化、`sanitizeSafeTraceUrl` 与身份校验错误类（HTTP 传输由 `JavaManagedAgentClient` 统一承担） |
| `client/components/managed/managed-component-timings-messages.ts`     | 自包含 5 语种（`en`、`zh-CN`、`zh-TW`、`ru`、`ar`）词典与稳定引用的 `useManagedComponentTimingsText` hook                                         |
| `client/components/managed/ManagedComponentTimingsSection.module.css` | 作用域 CSS Module，统一采用语义色变量、`--web-shell-text-*` 缩放字号 token、RTL 逻辑属性与 `overflow-x: auto` 宽表容器                            |
| `client/components/managed/ManagedTurnTraceList.tsx`                  | 可复用的 Turn 状态、耗时、`traceId` 复制与安全 `traceUrl` 外链列表                                                                                |
| `client/components/managed/ManagedComponentTimingsSection.tsx`        | 基于 `UsageSection` 的 capability 门控、默认折叠、懒加载组件耗时面板                                                                              |

### 核心不变量

1. **关闭态与折叠态零开销**：
   - `ManagedComponentTimingsSection` 在 `enabled !== true` 时于最外层直接返回
     `null`，不挂载内部 hooks、不产生任何 DOM 或网络请求。
   - 内部通过 `UsageSection` 显式传入 `defaultOpen={false}` 与 `lazy`，折叠态不挂载
     请求体，也不受 `localStorage` 中历史展开记录影响。
2. **Fail-closed 身份与契约防线**：
   - HTTP 客户端与组件渲染层双重校验 `schemaVersion === 1`、
     `sessionId === expectedSessionId`、`scope === 'process_memory'` 及合法的
     `availability` 与数组结构。
   - 任何不匹配均抛出 `ManagedComponentTimingsIdentityError` 并降级为不可用态，绝不
     泄露其他会话数据，也不弹出原始错配告警。
   - 切换会话、收起折叠、父标签页 `active={false}` 或卸载时，均通过 `AbortController`
     立即中止在途请求并丢弃过期响应。
3. **诚实覆盖范围标注与异常数值防护**：
   - 展开后显式提示：组件间调用耗时与模型/工具耗时存在嵌套重叠、不可直接相加；数据
     仅来自当前服务端进程内存窗口（`process_memory`），重启后重置。
   - `truncated === true` 时展示独立截断提醒。
   - 对非有限数、负数（`NaN`、`Infinity`、`-1`）和零次调用均值进行净洗与零除保护，
     并过滤 `phasesMs` 中 `__proto__` / `constructor` / `prototype` 键。
4. **链接与剪贴板安全**：
   - `sanitizeSafeTraceUrl` 严格校验绝对 `http:` / `https:` 协议白名单，拒绝 ASCII
     控制字符、内嵌登录凭据（`user:pass@`）、相对路径、协议相对 URL 以及
     `javascript:` / `data:` / `vbscript:` / `file:` 等协议，在客户端解析与组件
     渲染两端同时生效。
   - 所有外部链接固定携带 `target="_blank"` 与 `rel="noopener noreferrer"`。
   - `traceId` 复制复用仓库 `writeClipboardText`（内置非安全上下文 `execCommand('copy')`
     降级），捕获所有异常并给出可见失败反馈，同时通过单调递增版本号防止旧复制结果覆
     盖新操作状态。

## 风险与约束

- **进程内存窗口边界**：观测数据随服务端进程重启清空，仅反映当前服务实例内存窗口，
  界面文案对此作明确告知。
- **字号棘轮约束**：`raw-px-font-size-ratchet.test.ts` 禁止新增未缩放的裸 `px`
  `font-size` 声明；本样式文件全部使用 `--web-shell-text-*` 缩放 token。
- **轮询开销控制**：仅在 `enabled && open && active` 且页面可见时按 Managed 5 秒周期
  轮询，遇错误自动暂停轮询直至用户手动重试。

## 验证计划与验收标准

- 单元测试：
  - `managed-component-timings-client.test.ts`：`schemaVersion` / `sessionId`
    fail-closed 守卫、异常数值与原型键清洗、`sanitizeSafeTraceUrl` 白名单、
    5 语种译文完整性。
  - `ManagedTurnTraceList.test.tsx`：耗时格式化、复制成功/失败与竞态保护、恶意
    `traceUrl` 拒绝、空态/多语言/RTL 渲染。
  - `ManagedComponentTimingsSection.test.tsx`：关闭态零 DOM/零请求、折叠态零请求、
    展开懒加载、5 大组件组/慢调用/Turn Trace 渲染、`process_memory` 与 `truncated`
    提示、切会话中止与防串话、身份/schema 错配 fail-closed、轮询生命周期与错误重试。
- 包级检查：`build-artifact.test.ts`、`raw-px-font-size-ratchet.test.ts`、ESLint/Oxlint、
  Prettier 格式校验与 `packages/web-shell` TypeScript 类型检查全部通过。

## 父会话集成接线方式

- **`ManagedUsageTab.tsx`**：传入 `componentTimingsEnabled`（来自
  `capabilities.componentTimings === true`）与基于 `diagnostics.getComponentTimings`
  的读取器，通过 `TokenUsagePanel` 的 `footer` 插槽渲染
  `<ManagedComponentTimingsSection enabled={...} sessionId={sessionId} clientId={clientId} reader={...} active={active} />`。
- **`ManagedComponentTimingsSection.tsx`**：在 `available` 与重启后 `not_recorded`
  状态下渲染 `<ManagedTurnTraceList turns={snapshot.recentTurns} copyText={copyText} />`，
  确保进程内存重置后持久化的 Turn Trace 仍可查看与复制。`ManagedDiagnosticsPanel.tsx`
  保留其自有 Turn 列表，不挂载 `ManagedTurnTraceList`。
