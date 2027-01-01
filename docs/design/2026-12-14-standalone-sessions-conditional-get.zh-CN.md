# Standalone 会话列表条件 GET 支持

[English](2026-12-14-standalone-sessions-conditional-get.md) | [简体中文](2026-12-14-standalone-sessions-conditional-get.zh-CN.md)

## 问题描述

Web Shell 每 10 秒轮询一次 `GET /standalone/sessions` 以刷新 standalone 会话列表。在本机运行 12.78 小时的 v0.30.0 daemon 实测中，862 次 `GET /standalone/sessions` 请求全部返回 `200 OK`，`304 Not Modified` 为 `0` 次。

代码排查与真实 `qwen serve` 端到端验证共定位出两处独立缺口，二者叠加导致真实 `fetch()` 客户端的 `304` 命中率恒为 `0%`：

1. **客户端缺口（`packages/sdk-typescript/src/daemon/DaemonClient.ts`）**：`DaemonClient.listStandaloneSessionsPage()` 调用 `standaloneJsonRequest()` 后直接透传给 `jsonRequest()`，未启用 `conditionalGet`。因此 `DaemonClient` 从未在 `/standalone/sessions` 上使用 `this.etagCache`，从未发送 `If-None-Match`，同时令服务端 `StandaloneSessionService.listConditional()` 看到的 `ifNoneMatch` 恒为 `undefined`（`armRecord === false`）。
2. **服务端路由缺口（`packages/cli/src/serve/routes/standalone-sessions.ts`）**：路由仅在 `listConditional()` 命中快路径（`result === undefined`）时主动返回 `304 Not Modified`。在所有重算路径（`result !== undefined`，包括首次装填缓存的第二次请求，以及 macOS 上超过 `UNWATCHED_LIST_MAX_AGE_MS = 2_000` 后的每一次 10 秒轮询）上，路由依赖 `res.status(200).json(result)` / `gzipJsonResponses` 内的 Express `req.fresh`。按 WHATWG Fetch 规范，浏览器与 Node 22 undici 在调用方显式携带 `If-None-Match` 时会自动注入 `Cache-Control: no-cache` 与 `Pragma: no-cache`，而 Express 的 `fresh` 库遇到请求头中的 `Cache-Control: no-cache` 时恒返回 `false`。与 `routes/capabilities.ts`、`routes/workspace-git.ts`、`routes/workspace-input-history.ts`、`routes/session-catalog.ts` 不同，`routes/standalone-sessions.ts` 未在重算路径显式调用 `matchesIfNoneMatch(ifNoneMatch, etag)`，导致即便 `If-None-Match` 与 `ETag` 完全一致，服务端仍返回完整 `200 OK` 响应体。

## 目标与范围

- 将 `GET /standalone/sessions`（`listStandaloneSessionsPage()` 与 `listStandaloneSessions()`）通过 `fetchConditionalJson()` 接入 `DaemonClient` 既有的 `DaemonEtagCache`。
- 在 `DaemonEtagCache.handleResponse()` 内通过 `parseStandaloneListPage` 执行响应结构校验，防止畸形响应体污染 ETag 缓存。
- 在 `packages/cli/src/serve/routes/standalone-sessions.ts` 中补齐 `matchesIfNoneMatch(ifNoneMatch, etag)` 判定，与其他条件 GET 路由行为一致。
- 保持所有非 ETag 的 standalone 路由（`GET /standalone/sessions/:id`、`GET /standalone/session-options`、`GET /standalone/sessions/:id/export` 及全部 `POST`/`PATCH` 写路由）不走条件 GET。
- 不修改 Web Shell 调用方、服务端持久化列表缓存实现或 `DaemonClient` 中与 standalone 无关的路由。

## 方案设计

### 客户端（`packages/sdk-typescript/src/daemon/DaemonClient.ts`）

1. 为 `DaemonClient.standaloneJsonRequest()` 增加可选参数 `conditionalGet?: boolean`。
2. 当 `conditionalGet` 为 `true`、`body === undefined` 且 `method` 为空或 `'GET'` 时，直接调用 `this.fetchConditionalJson()`，固定传入 `mode: 'rest'` 与 `validate: (value) => parse(value, route)`。
3. 其他 standalone 请求继续将 options 透传给既有 `jsonRequest()` 路径，由其 `conditionalGet` 门槛要求无请求体且方法为 `GET`（因此写操作与非 GET 调用不走条件 GET）。
4. 在 `listStandaloneSessionsPage()` 中传入 `conditionalGet: true`。`listStandaloneSessions()` 委托给 `listStandaloneSessionsPage()`，自动继承该行为。

### 服务端路由（`packages/cli/src/serve/routes/standalone-sessions.ts`）

1. 统一读取一次 `const ifNoneMatch = req.header('if-none-match');` 并传入 `deps.service.listConditional(options, ifNoneMatch)`。
2. 设置 `Cache-Control: private, no-cache` 与 `ETag` 后，当 `result === undefined || matchesIfNoneMatch(ifNoneMatch, etag)` 时直接返回空响应体 `304 Not Modified`（并在客户端支持 gzip 时补 `Vary: Accept-Encoding`）。

## 设计决策与依据

### 在 `fetchConditionalJson` 内部执行结构校验

`DaemonClient.fetchConditionalJson()` 已原生支持 `validate` 回调并透传给 `DaemonEtagCache.handleResponse()`。传入 `validate: (value) => parse(value, route)` 可保证两点：

- 当服务端返回携带 `ETag` 的 `200 OK`，但 JSON 结构未通过 `parseStandaloneListPage`（抛出 `DaemonStandaloneProtocolError`）时，`DaemonEtagCache` 会驱逐该键下的旧条目，且绝不缓存畸形响应体或其 ETag。
- 命中 `304 Not Modified` 时，`DaemonEtagCache` 先使用 `structuredClone` 深拷贝缓存数据再执行 `validate`。`parseStandaloneListPage` 是纯函数且幂等，因此每次 `304` 都返回独立的已校验副本，调用方后续修改返回值不会污染缓存。

### 在服务端路由显式调用 `matchesIfNoneMatch`

按 RFC 9110 §5.2.1.4 与 §13.1.2，请求同时携带 `Cache-Control: no-cache` 与 `If-None-Match` 表示要求源站重验证，并在当前校验器匹配时返回 `304 Not Modified`。Express 依赖的旧版 `fresh` 库遇到请求头含 `no-cache` 即返回 `false`，导致真实 WHATWG `fetch()` 客户端在重算路径永远拿不到 `304`，而未自动注入该头的 `supertest` 测试又无法暴露该缺陷。显式检查 `matchesIfNoneMatch(ifNoneMatch, etag)` 可同时修复浏览器与 Node `fetch()` 客户端，并省去无变更轮询的 gzip 压缩开销。

### 服务端无 watcher 时的反向归档态布防保护

当 `If-None-Match` 匹配但条件列表记录缺失或已过期（`UNWATCHED_LIST_MAX_AGE_MS = 2_000`）时，`listConditional()` 会重算列表。布防新记录需要采集反向归档态的持久化版本。在无 watcher 的运行时（包括禁用 `fs.watch` 的 macOS），反向归档态通常没有新鲜版本缓存，无条件回退会导致每个 10 秒轮询都额外对另一个归档态执行一次完整列举。`captureReversePersistedListVersions()` 现在会在回退到完整反向列举前检查当前状态的新鲜 watcher 信号（`readFreshPersistedListVersions(...).hasHealthyWatcher`）；当请求的归档视图没有健康 watcher 且没有新鲜反向版本或缺失归档目录时，跳过该回退与布防。路由仍会比较重算得到的 ETag 与 `If-None-Match` 并返回 `304`，因此每个轮询只需一次活跃列列举而非两次，同时健康 watcher 路径仍只预热反向范围一次。本设计修订了 [Standalone 会话列表并发与条件重验证](./standalone-sessions-list-perf.zh-CN.md) 中的预热契约。

### 查询参数、客户端实例与传输模式隔离

- **查询隔离**：`fetchConditionalJson()` 使用 `${effectiveMode}:${url}` 作为 `DaemonEtagCache` 键。`listStandaloneSessionsPage()` 按固定顺序构造 `URLSearchParams`（`sortBy`、`cursor`、`size`、`archiveState`），不同筛选条件、排序、分页大小与游标各自拥有独立缓存键。
- **模式隔离**：`standaloneJsonRequest()` 固定传入 `mode: 'rest'`，无论 `DaemonClient` 使用 REST 还是 ACP 传输，`effectiveMode` 始终为 `'rest'`。
- **实例隔离**：`etagCache` 是 `DaemonClient` 的实例字段，不同客户端实例之间不共享缓存。调用 `dispose()` 时执行 `this.etagCache.clear()`，通过代际计数（generation）清空条目并阻止晚到的在途响应回填缓存。

### 写操作与缓存失效语义

客户端写方法（`createStandaloneSession`、`renameStandaloneSession`、`archiveStandaloneSessions`、`unarchiveStandaloneSessions`、`deleteStandaloneSessions`、`repairStandaloneSessionDirectory`、`loadStandaloneSession`、`resumeStandaloneSession`）不主动清空 `this.etagCache`：

- `DaemonEtagCache` 是条件重验证缓存（`Cache-Control: private, no-cache`），不是跳过网络的 TTL 缓存。每次调用 `listStandaloneSessionsPage()` 仍会携 `If-None-Match` 向 daemon 发起 `GET /standalone/sessions` 请求。
- 服务端全部 standalone 写路径（`createUnderExclusive`、`rename`、`archiveMany`、`unarchiveMany`、`deleteUnderExclusive`、`cleanRollbackBeforePersistence`、`reconcileCatalogAfterLifecycleError`）均调用 `invalidateListCaches(runtime)`，且活跃态变化会同步更新 `liveFingerprint`。无论变更来自当前客户端、其他客户端还是磁盘写入，服务端都会立即计算新的响应体哈希（`W/"sl-..."`）并返回 `200 OK`。
- 写操作时不清空整个 `etagCache`，可避免误驱逐无关路由的校验器（如 `/capabilities`、`/workspaces/:ws/sessions` 或未受影响的 `archiveState=archived` 列表），也与 `listWorkspaceSessionsPage()` 的既有契约保持一致。

### 错误、无 ETag 与取消降级

- 非 2xx 响应（如 `400`、`401`、`500`、`503`）在代际与条目身份校验保护下驱逐对应缓存键，并抛出 `DaemonHttpError`。
- 不携带 `ETag` 的 `200 OK` 会清除该键已保存的校验器并返回新解析结果。
- 缓存为空时若收到意外 `304`，抛出 `status: 304` 的 `DaemonHttpError`。
- 通过 `AbortSignal` 取消的请求在进入 `handleResponse()` 前即中止，不会误删既有有效缓存条目。

### 其他 standalone GET 路由不开启条件 GET 的原因

- `GET /standalone/sessions/:id` 用于创建恢复轮询，可能返回 `202`（`creating`）或 `200`，且服务端未实现条件 ETag 路径；缓存 `202` 或无版本单会话查询不安全。
- `GET /standalone/session-options` 不在 10 秒轮询热路径上，服务端也未实现条件 ETag 逻辑。
- `GET /standalone/sessions/:id/export` 返回流式导出文件而非 JSON 分页数据。

## 约束与风险

- `packages/sdk-typescript/src/daemon/DaemonClient.ts` 已超过 `scripts/ts-file-size-ratchet.mjs` 的 5,000 行硬上限，本次净增行数必须控制在 `+30` 行以内（实际净增 `+7` 行，`+11/-4`）。
- 延长 macOS 服务端无 watcher 缓存有效期（超过 `UNWATCHED_LIST_MAX_AGE_MS = 2_000` ms）不属于本档范围；即便 10 秒轮询触发服务端重算，本次修复后仍返回零字节响应体的 `304 Not Modified`，并在 `daemon.log` 中自动聚合。

## 验证与实测结果

### 单元测试与变异验证

- `packages/sdk-typescript/test/unit/DaemonClientStandalone.test.ts`（41 项全通过）与拆分出的 `DaemonClientStandalone.conditional-get.test.ts`（4 项全通过，共享 `daemon-standalone-test-helpers.ts` helper）：覆盖 `listStandaloneSessionsPage()` 与 `listStandaloneSessions()` 的 `If-None-Match` / `304` 副本隔离、`200` 新 ETag 更新、多查询参数（`archiveState`、`cursor`、`pageSize`、`sortBy`）缓存键隔离、带 ETag 畸形 `200` 不污染缓存、`503` / 无 ETag `200` / 意外 `304` 降级、`AbortSignal`、多客户端隔离、非 REST transport 下强制 REST 模式、`dispose()` 清空与在途响应抑制，以及 `getStandaloneSession()` 与写路由不带 `If-None-Match`。`jsonRequest()` 共享条件 GET 委托对现有调用方保持校验惰性；去掉 `conditionalGet` 透传与去掉 `validate` 转发的变异臂均被击杀（`expected undefined to be 'W/"sl-page-1"'` 与 `promise resolved ... instead of rejecting`）。
- `packages/cli/src/serve/routes/standalone-sessions.test.ts`（36 项全通过）与 `standalone-session-service.list-perf.test.ts`（42 项全通过）：覆盖经 `gzipJsonResponses()` 中间件的重算路径在请求同时带 `Cache-Control: no-cache` 与匹配 `If-None-Match` 时返回空响应体 `304 Not Modified`，不匹配时返回 `200 OK`。移除 `matchesIfNoneMatch(ifNoneMatch, etag)` 变异立即触发 `expected 200 to be 304` 失败。新增无 watcher 回归用例确认无健康 watcher 时不做反向归档态列举；移除 watcher 守卫变异立即触发 `expected [ 'archived' ] to have a length of +0 but got 1` 失败。
- `packages/sdk-typescript` 全包单测（85 文件 / 2,793 通过、6 跳过）、`packages/web-shell` standalone 聚焦单测（2 文件 / 113 用例）、`npm run build`、`npm run typecheck`、`oxlint`、`eslint`、`prettier --check` 与 `node scripts/ts-file-size-ratchet.mjs` 全部通过。

### 真实 `qwen serve` 端到端实测（隔离 `HOME`）

在隔离 `HOME` 中启动打包产物 `dist/cli.js serve`，创建 2 条真实 standalone 会话，同进程对照未改动基线 `HEAD`（`a4ebcbd4c3`）与修复后的 `DaemonClient` + 服务端路由：

- **修复前（基线 `DaemonClient`，连续 5 次稳态轮询）**：`5` 次 `200 OK`、`0` 次 `304`（`0%`），每次 `ifNoneMatch: null`，累计响应体 `6,980` 字节（`1,396` 字节 × 5）。
- **修复后（修复版 `DaemonClient` + 路由，连续 5 次分页轮询 + 1 次 `listStandaloneSessions()`）**：首次 `200 OK`（`1,396` 字节，`ETag: W/"sl-fc53cd26075a411ec41a038c"`），第 2–6 次全部 `304 Not Modified`（每次 `0` 字节；预热后 `304` 命中率 `100%`，5 次轮询累计响应体减少 `80.0%`）。
- **查询参数隔离**：`archiveState=archived`（`W/"sl-a1179f88a4a67a27ff6c7922"`）、`size=1`（`W/"sl-58198f97533be1d2d5596672"`）、`size=1&cursor=...`（`W/"sl-834dd6cef71e8bd63804ec58"`）各自获得独立 ETag，且均从首次 `200` 切换为二次 `304`（`0` 字节）。
- **写操作失效**：`rename`、`archive`（active 与 archived 双视图）、`unarchive`、`delete`、`create` 之后紧邻的一次轮询全部立即返回 `200 OK`（新 ETag 与更新后列表），再下一次轮询立即回到 `304 Not Modified`（`0` 字节）。
- **`daemon.log` 聚合**：向 daemon 发送 `SIGTERM` 优雅退出后，`access-log.ts` 刷盘记录 `route=GET /standalone/sessions polls=14 status=304 windowMs=709 access polls aggregated`。

## 当前状态

已完成本地实现与验证（单测、变异验证、全仓构建/类型检查/静态检查/棘轮检查，以及隔离 `HOME` 下真实 `qwen serve` 前后对照端到端实测）。
