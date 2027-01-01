# Managed Agent 批量查询工具调用详情

[English](2026-12-28-managed-tool-details-batch.md) | [简体中文](2026-12-28-managed-tool-details-batch.zh-CN.md)

状态：已实现（QwenLM/qwen-code#22774），2026-12-28。

## 问题与现状

Managed Web Shell 的工具生命周期事件（`item.tool_call.updated`）只携带元数据，保存的参数、输出和错误信息留在私有已提交历史中。客户端目前通过 `POST /api/agent/web-shell/v1/tool-details/get` 按需读取，该接口每次只接受一个 `sessionId` 和一个 `itemId`。

当客户端在 Session 回放期间同时打开多张未缓存的工具卡片时（例如自动展开的失败/进行中 shell、edit、ask 卡片、展开多张卡片的工具组、文档模式全展开视图，或宿主恢复多张已展开卡片），会为每张卡片发起一次 HTTP 请求。在服务端，每次单条请求都会：

1. 调用两次 `ManagedToolDetailsService.authorize(...)`（读前、读后各一次）。
2. 查询 `ma_message JOIN ma_turn`、`ma_public_event` 与 `ma_session_journal_tx`。
3. 倒序扫描 `ma_session_journal_tx`（必要时从 OSS 解压已归档的 journal pack），校验 SHA-256 摘要，并从 `ma_resource` 或 OSS 读取并解析已提交的 `assistant` 与 `tool_result` 消息资源。

因此，对同一 Session 发起 $N$ 次单条请求不仅产生 $N$ 次网络往返与 $2N$ 次会话鉴权，更重要的是会**重复扫描、解压并解析同一段已提交 journal 历史与消息资源最多 $N$ 次**。

## 目标与范围

### 目标

- 新增有上限的批量读取接口 `POST /api/agent/web-shell/v1/tool-details/batch-get`，接收单个 `sessionId` 与有上限的 `itemIds` 列表，返回以 `itemId` 为键的逐条结果。
- 完整复用现有 `WebShellToolDetails` 字段与单条上限（4 KiB 输入、8 KiB / 200 行输出与独立错误预览、截断与可用性标记、`mediaOmitted` 及可选的 v1 `shellResult`）。
- 服务端通过单趟倒序 journal 扫描一次性满足整批请求，避免重复扫描同一段历史与重复解析消息资源，且绝不启动 Harness 或重跑工具。
- 在读取前后强制校验当前租户、Actor、Session 与 Workspace 读权限；未知 ID 与属于其他 Session 的 ID 统一返回 `unavailable`，不泄露任何数据或存在性信息。
- 在 Web Shell 共享的 `managedToolDetailsLoader` 中完成同 tick 请求合并、ID 去重与超上限分块，同时保留折叠卡片的懒加载以及 `POST /api/agent/web-shell/v1/tool-details/get` 的完全兼容。

### 非目标

- 将工具参数或输出写入公开生命周期事件或 transcript 投影。
- 修改数据库 Schema 或新增 SQL 索引（`V1` 与已发布迁移保持不变）。
- 预拉取折叠状态的工具卡片，或改变 `ToolGroup` 默认自动展开策略。
- 在单次 HTTP 请求内跨多个 Session 批量查询（客户端聚合器按 `targetSessionId` 分组，使子会话 trajectory 条目分别路由至各自 Session）。

## 设计方案

### 1. 接口契约与上限

契约版本 `1.180.0` 新增 `POST /api/agent/web-shell/v1/tool-details/batch-get`（`operationId: batchGetWebShellToolDetails`，响应头 `Cache-Control: private, no-store`，在 `SurfaceRegistry` 中复用能力 `TOOL_RESULT_GET` 与规则类 `READER_ACTOR`）。

**请求（`WebShellToolDetailsBatchRequest`，`additionalProperties: false`）**：

```json
{
  "sessionId": "session-example",
  "itemIds": ["item-read", "item-shell", "item-mcp"]
}
```

- `sessionId`：必填非空字符串（`minLength: 1`、`maxLength: 128`）。
- `itemIds`：必填字符串数组，长度 `1..20`（`minItems: 1`、`maxItems: 20`），每个元素非空且 `minLength: 1`、`maxLength: 128`。
- `maxItems = 20` 在去重前对原始 `itemIds` 长度进行校验（为空、超过 20 或包含空白/超长元素返回 `400 invalid_request`）。上限内的重复 ID 予以接受，并按首次出现顺序去重（`LinkedHashSet`）。

**响应（`WebShellToolDetailsBatchResponse`，`additionalProperties: false`）**：

```json
{
  "items": {
    "item-read": {
      "status": "available",
      "details": {
        "input": { "file_path": "README.md" },
        "inputStatus": "available",
        "output": "file content",
        "error": null,
        "truncated": false,
        "resultStatus": "available",
        "mediaOmitted": false
      }
    },
    "item-unknown": {
      "status": "unavailable"
    },
    "item-other-session": {
      "status": "unavailable"
    },
    "item-over-budget": {
      "status": "limit_exceeded"
    }
  }
}
```

- `items`：以每个去重后的请求 `itemId` 为键的对象（`maxProperties: 20`），值为闭合 schema `WebShellToolDetailsBatchEntry`：
  - `status`：闭合枚举 `"available" | "unavailable" | "limit_exceeded"`。
  - `details`：仅当 `status === "available"` 时存在（类型为 `WebShellToolDetails`），否则省略。
- 成功条目与 `POST /api/agent/web-shell/v1/tool-details/get` 逐字段一致。已记录的工具失败返回 `status: "available"` 且携带 `details.error`（以及折叠后的 `details.output` / `details.shellResult.outcome`）；已记录的空输出返回 `status: "available"`、`details.output: ""` 与 `details.resultStatus: "available"`；缺失记录、非 `tool_call` 条目、已被清理的历史或属于其他 Session 的 ID 均返回 `{ "status": "unavailable" }`。
- 单条不可用或超限不会丢弃响应中的其他结果。

**明确文档化的数值上限**：

| 上限项                                       | 数值                              | 依据                                                                                                                                                                                                     |
| -------------------------------------------- | --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 单批最大请求条数（`MAX_BATCH_ITEMS`）        | `20`                              | 匹配回放多卡突发场景，控制 SQL `IN` 列表规模并约束响应体积上限。                                                                                                                                         |
| 单条详情载荷上限                             | 与现有 `WebShellToolDetails` 一致 | 4 KiB 紧凑 JSON 输入、8 KiB / 200 行输出、8 KiB / 200 行独立错误、可选 `shellResult`（8 KiB / 200 行文本 + 8 KiB 路径）；单条实际最坏约 36–40 KiB。                                                      |
| 单批总响应 JSON 大小（`MAX_RESPONSE_BYTES`） | `1 MiB`（`1,048,576` UTF-8 字节） | 可容纳 20 条最坏情况的 Shell 详情（约 800 KiB），同时在极端 JSON 转义下仍严格封顶内存与传输大小。按请求顺序累加序列化字节数，超出预算的后续条目降级为 `status: "limit_exceeded"`，保留已装入的前序条目。 |
| 历史扫描最大事务数（`MAX_SCAN_PAGES`）       | `512`                             | 整批共享与单条读取相同的事务扫描上限。                                                                                                                                                                   |
| 历史读取最大字节数（`BATCH_READ_LIMIT`）     | `16 MiB`（`16,777,216` 字节）     | `ma_resource` 中原始 `tool_result` 消息在投影为 8 KiB 预览前可达数百 KiB；16 MiB 为 20 条批量查询提供余量，同时相比 20 次 8 MiB 单条并发仍将最坏 IO 上限压降 10 倍。单行与单条读取维持 8 MiB 上限。      |

### 2. 鉴权与不泄露存在性

- `ManagedToolDetailsService.getBatch` 在读取前调用一次 `authorize(tenant, sessionId)`，读取后再次调用 `authorize(tenant, sessionId)`，完整保留可信 Actor、租户隔离、Session 可见性、Workspace 读权限、非 `DELETING` 状态以及读中撤权防护。
- 未授权或不存在的 Session 在顶层直接拒绝（`401` / `403` / `404`），不返回任何条目数据。
- 元数据查询严格限定在 `(tenant_id, session_id, item_id IN (...), item_type = 'tool_call')`。任何不属于当前 Session 的 ID（包括同一 Workspace 下另一个可读 Session 的 ID）在进入 journal 扫描前即被直接标记为 `status: "unavailable"`，既不泄露数据，也不会通过 `limit_exceeded` 泄露存在性。
- 存储完整性损坏与单条读取保持一致的 fail-closed 行为：已提交资源损坏返回 `409 Conflict`，已提交 journal 行摘要不匹配返回 `500 Internal Server Error`。

### 3. 服务端单趟有界历史扫描（`JdbcManagedToolDetailsStore.readBatch`）

1. 对 `itemIds` 按首次出现顺序去重（`LinkedHashSet`）。
2. 用 1 条 SQL 批量查询 `ma_message JOIN ma_turn` 获取所有唯一 `itemIds` 的 `prompt_id` 与 `attributes_json`；缺失或属性不合法的 ID 直接标记为 `unavailable`。
3. 用 1 条 SQL 批量查询 `ma_public_event`（`event_type = 'item.tool_call.updated'`）得到每个存活 item 的最大序列号，再用 1 条 SQL 查询 `ma_session_journal_tx`（最多 20 个 `(first_sequence <= ? AND last_sequence >= ?)` OR 条件）将所有不同的非零序列号映射到 `journal_revision`。映射失败的条目单独标记为 `unavailable`。
4. 对 `ma_session_journal_tx` 执行**单趟**倒序扫描（最多 512 个事务、16 MiB 读取字节）：
   - 维护尚未完成的目标集合 `activeTargets`（`!called`）。
   - 每步迭代将扫描游标推进至 `Math.min(currentBefore, maxBeforeOf(activeTargets))`。当较新的目标全部完成后，游标直接跳转至剩余最晚目标的 `beforeRevision`，跳过中间所有无关事务，既不重复扫描，也不浪费 512 步预算。
   - 每个访问到的 journal 事务（含 OSS pack 解压、SHA-256 校验、按行切分）最多读取一次。
   - 事务内每条 `message.committed` 资源（`assistant` 或 `tool_result`）最多读取并解析一次，同时匹配所有 `prompt == daemonPromptId` 且 `revision < target.beforeRevision` 的活跃目标。若当前范围内没有活跃目标还需要响应（`!answered`），则跳过 `tool_result` 资源读取；若范围内没有活跃目标，则跳过 `assistant` 资源读取。
   - 单个事务的所有行处理完毕后，将所有 `called == true` 的目标移出 `activeTargets`（因为 call 总是先于 result 提交，更旧的事务不可能包含该调用的响应）。
   - 若单条 journal 事务行超出 8 MiB 单行上限，仅扫描窗口覆盖该 revision 的目标标记为 `limit_exceeded`，更旧的目标继续跳过该行向下扫描；若整批 16 MiB 读取字节预算耗尽，已退出的目标以及已经同时完成 `called` 与 `answered` 的目标保留其 `available` 详情，尚未完成读取的活跃目标标记为 `limit_exceeded`。
   - 与单条 `read(...)` 复用同一套 `input`、`text`、`error`、`truncated`、`mediaOmitted`、`shellResult` 提取辅助方法，保证批量与单条输出不会漂移。
5. 按去重后的请求顺序组装 `items` 并确定性校验 `MAX_RESPONSE_BYTES`，超出预算的后续 `available` 条目降级为 `limit_exceeded`，保留前面已装入的条目。

### 4. 客户端合并、去重与分块（`packages/web-shell`）

- 从 OpenAPI 重新生成 `packages/web-shell/client/components/managed/generated/managed-agent-api.ts`。
- 在 `JavaManagedAgentClient` 中新增 `getToolDetailsBatch(sessionId, itemIds, signal)` 调用 `POST /tool-details/batch-get`。
- 在 `ManagedAgentProvider['toolDetails']` 中增加可选的 `getBatch?` 与 `maxBatchItems?`，保持现有自定义宿主与测试 mock 的源码兼容；`createJavaManagedAgentProvider` 接入 `getBatch` 并暴露 `maxBatchItems: 20`。
- 更新 `managedToolDetailsLoader`（`managed-tool-details.ts`）：
  - 保持 `ToolDetailsContext` 与 `ToolGroup` 的折叠懒加载逻辑不变（折叠卡片绝不调用 loader）。
  - 通过 `queueMicrotask` 合并同一 JS 微任务内到达的并发 `load(callId, signal)` 调用：
    - 复用现有 `decodeChildScopedItemId` 与 `stripTurnPrefix` 逻辑解析 `(targetSessionId, itemId)`。
    - 按 `targetSessionId` 分组，避免父会话与子会话请求混入同一批次。
    - 组内按 `itemId` 去重，同一 ID 的多个等待者共享一次查询与结果。
    - 若某 Session 桶内仅包含 1 个唯一 `itemId`（例如用户单击展开单张卡片），直接调用 `reader.get(...)`，开销最小且完全兼容现有单条行为。
    - 若某 Session 桶内包含 `>= 2` 个唯一 `itemId` 且存在 `reader.getBatch`，按 `maxBatchItems`（默认 `20`）分块，每块发送 1 次 `reader.getBatch(...)`。
    - 隔离每个等待者的 `AbortSignal`：单个卡片折叠只中止该等待者自身的 Promise（若尚未发出则直接从待发队列移除），不会取消同批其他卡片；仅当一个分块内的所有等待者均中止（如切换 Session 或隐藏 keep-alive 标签页）时才中止底层 HTTP 请求。
    - `available` 条目按与单条一致的逻辑映射并 resolve；`limit_exceeded` 条目逐条自动回退到单条 `reader.get(...)`（让该卡片使用独立的单条预算且不再回到批量路径）；`unavailable` 条目 reject 对应等待者的 Promise，使 `ToolDetailsContext` 结束 loading 且不缓存失败、不丢弃同批其他结果。
    - 若 `reader.getBatch` 收到旧版服务端的 HTTP `404`（错误码 `not_found` 或 `http_404`，兼容 Spring Boot 默认 404 响应体，同时仍排除会话级 `session_not_found`），该 loader 实例自动停用批量路径并平滑回退到单条 `reader.get(...)`。

## 影响文件

- 双语设计文档：`docs/design/2026-12-28-managed-tool-details-batch.md` 与 `.zh-CN.md`。
- 服务端契约与 OpenAPI：`packages/managed-agent-server/contracts/src/main/resources/openapi/managed-agent-public-api.openapi.json`、`ApiModels.java`、`ManagedToolDetailsStore.java`。
- 服务端实现：`ManagedToolDetailsController.java`、`ManagedToolDetailsService.java`、`JdbcManagedToolDetailsStore.java`。
- 服务端路由注册、契约与集成测试及文档：`SurfaceRegistry.java`、`verification/src/test/resources/capability-parity/managed-surface.txt`、`SurfaceAdmissionAcceptanceTest.java`、`ManagedAgentApiContractTest.java`、`ManagedArtifactApiIntegrationTest.java`（由 `ManagedToolDetailsMySqlIT` 在 MySQL 8.4 上复用执行）、`packages/managed-agent-server/README.md`。
- Web Shell 客户端与测试：`generated/managed-agent-api.ts`、`java-managed-agent-client.ts`、`managed-agent-provider.ts`、`java-managed-agent-provider.ts`、`managed-tool-details.ts`、`managed-tool-details.test.ts`、`ToolDetailsContext.test.tsx`、`java-managed-agent-provider.tool-details-batch.test.ts`、`build-artifact.test.ts`。

## 约束与风险

- **零 daemon 边界与导出包体积**：`managed-tool-details.ts` 不引入 daemon 运行时依赖，`/tool-details/batch-get` 不进入 `@qwen-code/web-templates` 的 transcript 导出包（通过 `build-artifact.test.ts` 与 `build:managed-host` 校验）。
- **缺失历史条目与扫描上限**：若同一批次中同时包含一个 `ma_message` 存在但 `sourceSequence == 0` 且历史已被清理的条目，以及一个位于上千事务之前的旧有效条目，从头部倒扫可能消耗完 512 个事务预算。Hosted 工具条目均记录 `sourceSequence`，常规查询会直接跳转至对应 revision；即使触达预算上限，未完成的条目也会平稳返回 `limit_exceeded` 而非整批失败。
- **无 Schema 或 Harness 生命周期影响**：仅读取既有表与已提交历史；绝不启动 Harness 或改动数据库迁移。

## 验证计划与验收标准

- **验收标准**：
  1. 回放时同时打开多张未缓存卡片，每个有上限批次仅发送 1 次 `POST /api/agent/web-shell/v1/tool-details/batch-get` 请求（每批最多 20 个唯一 ID）；重复 ID 自动去重，折叠卡片零请求，且 `POST /api/agent/web-shell/v1/tool-details/get` 保持完全兼容。
  2. 批量返回的成功条目与单条读取逐字段一致，清晰区分工具执行失败、空输出与缺失记录；单条不可用或超限不会丢弃其他结果。
  3. 读取前后强制执行当前租户、可信 Actor、Session 与 Workspace 读权限；未授权 Session 读取被拒绝（`401`/`403`/`404`）；来自同一 Workspace 下另一可读 Session 的 ID 返回 `unavailable`，不泄露任何数据或存在性信息。
  4. 条数上限（`20`）、总响应体积上限（`1 MiB`）与历史读上限（`512` 事务 / `16 MiB`）均落盘实现并文档化；单趟倒序扫描服务整批请求，避免重复扫描同一段历史，且绝不启动 Harness 或重跑工具。
- **验证项**：
  - `ManagedArtifactApiIntegrationTest`（H2）与 `ManagedToolDetailsMySqlIT`（MySQL 8.4）中的完整验证场景：同一 Session 包含成功的 `read_file`、失败的 `run_shell_command`（含 `shellResult` 与独立 `error`）、输出截断的 MCP 调用，与重复 ID、未知 ID、以及来自第二个可读 Session 的 ID 一并请求；核对与 `/tool-details/get` 逐字段一致、单趟查询无重复扫描、读前与读中撤销权限后拒绝访问、超上限 `itemIds` 返回 `400`、单行 / 累计 `16 MiB` / `512` 页历史读上限与 `1 MiB` 总响应体积上限时仅超限条目降级为 `limit_exceeded`、以及损坏已提交资源字节返回 `409`。
  - 契约与接口一致性门禁：`ManagedAgentApiContractTest`、`SurfaceRegistryGateTest`、`SurfaceAdmissionAcceptanceTest`、`ManagedSurfaceCaptureTest`、`ClassSizeRatchetTest`、双 Checkstyle 以及 `packages/serve/src/capability-parity.test.ts`。
  - Web Shell 测试：`managed-tool-details.test.ts`（合并、去重、超过 20 条分块、子会话按 Session 分组、部分失败不丢弃成功项、单卡中止 vs 整块中止、`limit_exceeded` 单条回退、`404 not_found` / `http_404` 回退）、`ToolDetailsContext.test.tsx`（多卡同时展开合并为单次批量请求 + 折叠卡片懒加载 + `limit_exceeded` 回退渲染）、`java-managed-agent-provider.tool-details-batch.test.ts`、`build-artifact.test.ts`、`typecheck`、`lint`、`build:managed-host` 以及仓库根目录 `npm run build && npm run typecheck`。

## 待决问题

- 无。
