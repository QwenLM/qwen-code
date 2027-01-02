# 会话标题历史与自动命名防改歪护栏

[English](2027-01-01-session-title-history-and-auto-title-guard.md) | [简体中文](2027-01-01-session-title-history-and-auto-title-guard.zh-CN.md)

## 问题与动机

用户在侧边栏查找长周期会话时，依赖的是「最初发出的任务意图」或「已经看熟的会话标题」。当前存在两处缺口，会导致会话在模型自动命名或改名后彻底认不出来：

1. **压缩/重载后迟到的自动命名把标题改歪**：
   - `ChatRecordingService.maybeTriggerAutoTitle()` 在会话重载且磁盘尚无 `custom_title` 时，会把内存中的 `autoTitleAttempts` 重置为 `0`。一个已经跑了十几个小时、经历过 `chat_compression` 的会话，在后续发送一句简短回复（例如 `"按建议执行"`）时仍会重新触发后台自动命名。
   - `packages/core/src/services/sessionTitle.ts` 中的 `filterToDialog(..., anchorOpening = true)` 会把 `includeCompressed: true` 传给 `getStartupContextLength()`，直接跳过包含原始目标的压缩前缀（`<state_snapshot>`），导致 `takeInitialDialog` 抓到压缩后的第一段中间子任务并据此覆盖标题。
2. **Daemon 与 Managed Agent 均未保留标题历史**：
   - 本地 `.title.json` 仅存 `{ version: 1, displayName, source, updatedAt }`，每次写入整文件覆盖，导致原始 `'prompt'` 标题和过往 `'auto'` / `'manual'` 标题丢失。
   - `packages/managed-agent-server` 中的 `ma_session` 仅保留当前 `title`（及首条消息 `preview`），改名时直接覆盖 `title`，被替换的标题没有留档。
   - Daemon 与 Managed 的会话搜索均不匹配曾用名；Web Shell 的重命名弹窗与悬停详情卡（`SessionDetailsTooltip`）也无法查看历史标题或一键恢复。

## 目标

1. **在 `packages/core` 从源头防止迟到/跑偏的自动命名**（CLI、Daemon、Managed harness 共用）：
   - 当对话历史以压缩摘要开头时，不再盲目跳过压缩前缀把中途片段当成开场意图。
   - 将后台自动命名限定在会话早期开场窗口内（未发生过 `chat_compression`，且真实用户轮次 `<= 3`）。
2. **在本地 Daemon 与 Managed Agent 两侧均持久化有界、去重的标题历史**：
   - 本地 `.title.json`：保持 `version: 1`，新增可选字段 `history?: SessionTitleHistoryEntry[]`（向后兼容旧版 daemon 与 Rust 扫描器，后者已默认跳过未知字段）。
   - 存量旧 `.jsonl` 会话（尚无 `.title.json` `history`）：按需单次扫描提取首条真实用户提问与去重后的 `custom_title` 记录。
   - Managed Agent Server（`packages/managed-agent-server`）：通过 `ma_session_title_history` 表（及 `ma_session.title_source`、`title_updated_at` 与创建/准入时固化的 `opening_prompt`）保存被替换的标题，不再用会变化的最近消息 `preview` 推导初始提问历史。
3. **打通查询、搜索与一键恢复闭环**，同时不增加常驻侧栏占位、不膨胀 `POST /sessions/catalog`：
   - Daemon（`GET .../title/history`，能力标签 `session_title_history`）与 Managed Agent Server（`POST /api/agent/web-shell/v1/sessions/title-history`，能力 `SESSION_TITLE_HISTORY`）提供一致的按需单会话标题历史查询接口。
   - Daemon 会话搜索与 Managed `/api/agent/web-shell/v1/sessions/search` 均匹配曾用名，并返回 `matchField: 'title_history'` 及命中摘要。
   - Web Shell 在共用的 `SessionRenameDialog`（Daemon 与 Managed 双轨共用）、悬停详情卡（`SessionDetailsTooltip`）和搜索结果 snippet 中呈现标题历史，不增加任何常驻垂直占位。

## 非目标

- 不把完整 `history` 数组塞进 `POST /sessions/catalog` 或 `GET /workspaces/:ws/sessions` 列表响应（保护 `MAX_MEMBER_BYTES = 512 KiB` 预算，避免拖慢 `catalog.rs` 列表热路径 I/O）。
- 不新增常驻侧栏区块、不给侧栏会话行增加额外高度、不对存量 `.jsonl` 做全量一次性迁移。
- 不禁止用户在长会话/压缩会话上**主动**点击「AI 建议标题」（`suggestSessionTitle`）。

## 设计方案

### Slice 1 — Core（`packages/core`）

#### 1.1 自动命名开场窗口与压缩安全修复

- **`packages/core/src/services/sessionTitle.ts`**：
  - 导出 `hasCompressedStartupPrefix(history)`，用于判断历史是否已被 `chat_compression` 折叠为压缩摘要前缀。
  - 在 `filterToDialog(history, modPromptKeys, skipCompressedPrefix)` 中保留「压缩后出现新用户提问」的既有开场锚定语义；但当跳过压缩前缀后已没有任何用户消息（只剩孤立助手中间片段，例如 `41bede6e` 现场）时直接返回 `[]`，杜绝拿中途子步骤当会话主题。
- **`packages/core/src/services/chatRecordingService.ts`**：
  - 写入或回放 `chat_compression` 事件、从携带 `hasChatCompression`（或旧版 `summaryTurns`）的投影恢复，或通过 `peekHistory()` 在实时聊天开头检测到压缩摘要时，将 `hasChatCompression` 设为真；恢复工具分支时根据保留记录重新推导该闩锁，因此回退到压缩前检查点会清除它。设置后在当前录制分支内保持。
  - `maybeTriggerAutoTitle()` 允许在前 3 轮真实用户提问时尝试后台命名。发生压缩或 `turnParentUuids.length` 超过 `AUTO_TITLE_MAX_OPENING_USER_TURNS = 3` 后停止尝试。独立的 `AUTO_TITLE_ATTEMPT_CAP = 3` 仍限制重试次数。用户仍可主动请求生成标题。

#### 1.2 `.title.json` 有界标题历史

- **`packages/core/src/services/session-title-sidecar.ts`**：
  - 保持 `version: 1`（已确认 TS `parseSessionTitleSidecar` 与 Rust `catalog.rs:read_title_sidecar` 均会忽略未知字段）。
  - 数据结构：

    ```ts
    export interface SessionTitleHistoryEntry {
      displayName: string;
      source: SessionTitleSidecarSource; // 'manual' | 'auto' | 'prompt'
      updatedAt: string;
    }

    export interface SessionTitleSidecar {
      version: 1;
      displayName: string;
      source: SessionTitleSidecarSource;
      updatedAt: string;
      history?: SessionTitleHistoryEntry[];
    }
    ```

  - 旧标题按时间正序存储。按 `displayName` 在整段历史中全局去重（保留最新一次出现），绝不保留等于当前标题的记录，并逐条丢弃格式有误的记录、缺失的时间戳用空字符串表示。达到 `MAX_SESSION_TITLE_HISTORY_ENTRIES = 20` 上限时，保留最早的初始提问和最近的 19 条其他记录；没有初始提问时保留最近的 20 条。
  - 原子替换前先读取现有文件。若 I/O 故障导致读取失败，跳过替换，保护仅存于该文件的旧标题。重复写入同一名称不会追加历史。
  - 合并原先的名称和改名前的转录记录 `timeline`，并过滤掉标题等于新当前标题的条目。若标题文件过期，以转录中明确记录的标题及来源为准。若历史重建失败，仍将改名记录追加到转录，并保留原标题文件供后续重试。
  - 实时改名会在追加标题记录前（等待已排队写入完成后）重建转录时间线，并把结果传入排队的 sidecar 写入流程，慢速转录扫描不会阻塞记录写入队列。

- **`sessionService.ts` 和 `chatRecordingService.ts`**
  - 存量会话首次改名时，从转录流式读取初始提问与 `custom_title` 记录。写入中断导致多条 JSON 记录粘连时，恢复同一行中的记录。完整恢复和投影恢复都可以补写当前名称，但必须保留恢复完整历史的能力。实时改名时在持有写锁期间读取到此次改名记录的 UUID 为止。
  - `getSessionTitleHistory(sessionId, { archived, signal })` 校验会话标识与项目归属，返回 `{ current?, history }`，旧标题按最近被替换的顺序排列。标题文件已有历史且与转录一致时，只需定长检查转录标题。历史缺失或标题冲突时才重建，且结果绝不把当前标题列为曾用名。`forkSession` 会把源标题历史带入新分支。取消时请求失败。
  - Harness 会话使用初始提问及已有的 `ai-title`、`custom-title` 记录。查询流式读取这些记录，搜索复用已经读入的转录文本。两者都遵循 20 条上限。本阶段保留 Harness 现有的写入和自动命名逻辑。

- **`session-search-scanner.ts`**
  - 按转录修改时间从新到旧应用文件数上限，再异步读取旧格式的标题文件。原生路径在文件预算覆盖全部转录时只 stat sidecar 所属会话而不扫描所有文件（预算更紧时回退到保留顺序的完整扫描）。接受命中前校验转录并调用 `includeSession`；对缺少 `history` 的旧 sidecar 按需重建曾用名。跳过不可读文件并响应取消。探测 `maxResults + 1`，使超出上限的曾用名命中也返回 `truncated: true`。
  - 忽略大小写匹配曾用名时，返回 `matchField: 'title_history'` 和命中片段。正文命中可以省略 `matchField`。同一会话优先显示标题命中。各会话按时间合并后再应用 `maxResults` 并触发 `onHit`，原生搜索也遵循这一顺序。

### Slice 2 — Daemon 与 SDK（`packages/serve`、`packages/sdk-typescript`）

#### 2.1 路由与所有权分层

新增 `packages/serve/src/routes/session-title-history.ts`，沿用 `session-title-suggestion.ts` 的工作区隔离、代次校验与归档边界：

| 路由                                                   | 所有权范围                                   | 说明                                                                  |
| :----------------------------------------------------- | :------------------------------------------- | :-------------------------------------------------------------------- |
| `GET /session/:id/title/history`                       | `live-session-owner` + `legacy-primary` 兜底 | 主工作区活跃/归档会话；仅存活于桥接的会话回退摘要                     |
| `GET /workspaces/:workspace/session/:id/title/history` | `selected-runtime` / `persisted-workspace`   | 严格校验工作区信任、代次、归档/删除边界与活跃属主冲突，不回落主工作区 |
| `GET /standalone/sessions/:id/title/history`           | `process-global`（独立会话存储）             | 独立会话                                                              |

- 可选查询参数 `archived` 布尔值（`true`/`1`/`false`/`0`）；未知查询参数或非法布尔值返回 400 `invalid_request`。未传时解析活跃/归档存储位置；任何 `archived` 取值都会探测冲突（`conflict` 返回 409），且显式 `archived=false` 不会对归档会话回落到 live 摘要。缺失会话返回标准桥接 404 响应体（`code: 'session_not_found'`、`sessionId`）。响应头带 `Cache-Control: no-store`。
- 两条 GET 路由加入执行沙箱白名单；主路由加入 daemon telemetry 目录并增加工作区级 telemetry 匹配；独立会话归档不匹配/删除 journal 冲突的 404/409 保持 `retryable=false`/`true` 语义。
- 响应为 `200 JSON`，其中 `current` 可以为 `null`。
  ```json
  {
    "sessionId": "41bede6e-3cf8-4c7a-9a56-b3430b5dc178",
    "current": {
      "displayName": "修复 Web Shell 工作树选择逻辑",
      "source": "auto",
      "updatedAt": "2027-01-01T03:39:36.206Z"
    },
    "history": [
      {
        "displayName": "现在Local Managed Agent里面的Managed workspace...",
        "source": "prompt",
        "updatedAt": "2026-12-31T12:10:08.000Z"
      }
    ]
  }
  ```
- 在 `SERVE_CAPABILITY_REGISTRY`、`serve-features.ts`、`capability-parity.ts`（与 Managed `SESSION_TITLE_HISTORY` 配对）、单测快照、`integration-tests/cli/qwen-serve-routes.test.ts` 以及协议文档/OpenAPI 注册能力标签 `session_title_history`。

#### 2.2 搜索透传与 SDK

- 在 `GET /workspaces/:workspace/sessions/search`、`GET /workspace/:id/sessions/search`、`GET /standalone/sessions/search` 与 `POST /sessions/search/stream` 命中事件中透传可选 `matchField?: 'content' | 'title_history'`。
- 在 `packages/sdk-typescript` 新增 `DaemonSessionTitleHistorySource`、`DaemonSessionTitleHistoryEntry`、`DaemonSessionTitleHistoryResult`、`DaemonSessionTitleHistoryOptions`，以及 `DaemonClient.getSessionTitleHistory` / `getStandaloneSessionTitleHistory`（及工作区级 `getSessionTitleHistory`）；会话搜索结果与流事件类型补充 `matchField`。

### Slice 3 — Managed Agent Server（`packages/managed-agent-server`）

#### 3.1 数据库表结构（新增兼容迁移 `V33__compat_session_title_history.sql`）

- 通过向后兼容的 Flyway 迁移 `V33__compat_session_title_history.sql` 为 `ma_session` 新增可空列 `title_source VARCHAR(16)`（`AFTER title_revision`）、`title_updated_at BIGINT UNSIGNED`（`AFTER title_source`）与 `opening_prompt VARCHAR(1024)`（`AFTER title_updated_at`），并保持 `ManagedSchemaProjection` 的显式投影列顺序一致。历史行的 `title_source = NULL` 回退为 `'manual'`，`title_updated_at = NULL` 回退为 `gmt_modified`。
- 按 Managed Schema 约定新增专用表 `ma_session_title_history`（`id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT` 代理主键、`UNIQUE (tenant_id, session_id, ordinal)` 业务唯一键、`recorded_at BIGINT UNSIGNED` 毫秒时间戳、`title_source` 取值限于 `('prompt', 'auto', 'manual')`，以及 `(tenant_id, session_id, recorded_at)` 索引）。
  - 使用独立表而非在 `ma_session` 里存 JSON，可在 H2 和 MySQL 8.4 上直接执行 `LOCATE(LOWER(?), LOWER(h.title)) > 0`，不会误匹配 JSON 键名或受 Unicode 转义影响。
- `ManagedSessionRetirementStore` 在会话退役/删除时同步清理 `ma_session_title_history`。

#### 3.2 读写语义（`AgentSessionTitleHistory.java`）

- 在 `AgentSessionCommands.settleRenameSync` 和 `JdbcSessionImportStore` 改写标题前：
  - 在会话创建/准入时从首条输入块固化不可变的 `opening_prompt`（并在首次排队提交时 `COALESCE(opening_prompt, ?)`，导入时记录首个导入 preview）；不再从可变的 `preview` 列推导初始提问历史。
  - 写入新标题前：删除历史表中标题等于新标题的既有行，确保当前标题不会被列为曾用名。若原 `title` 非空且不同于新标题，记录 `(oldTitle, oldTitleSource ?? 'manual', titleUpdatedAt ?? gmtModified)`；若历史表仍为空且 `opening_prompt` 与旧标题、新标题都不同，先记录 `(opening_prompt, 'prompt', gmtCreate)`。若原无显式 `title`，则在 `opening_prompt` 非空且不同于新标题时记录 `(opening_prompt, 'prompt', gmtCreate)`。
  - 相同标题去重、移除等于新当前标题的记录，每会话最多保留 20 条，始终保留最早一条 `'prompt'` 记录。创建时带标题、改名与导入完成都同步维护 `ma_session.title_source` 与 `title_updated_at`（当前时间）。
- 读取 `getSessionTitleHistory(tenantId, sessionId)`：返回 `current`（有 `title` 用 `title` 及其 `title_source`（NULL 回退 `'manual'`）、`title_updated_at`（NULL 回退 `gmt_modified`），`displayName` 按 API 上限截断到 512 字符；无 `title` 时用不可变 `opening_prompt`，来源为 `'prompt'`、时间为 `gmt_create`）与按时间倒序排列的 `history`；若表为空但 `title` 与 `opening_prompt` 均非空且不同（已捕获初始提问的存量已改名会话），自动用 `opening_prompt` 合成 `'prompt'` 记录。

#### 3.3 Managed 搜索与 WebShell 接口

- **`AgentSessionContentSearch.java`**：
  - 在当前 `ma_session.title` 与消息正文之外，增加 `ma_session_title_history.title`（以及当 `title` 不同于 `opening_prompt` 时的 `ma_session.opening_prompt`）匹配，不再匹配可变的 `preview` 列。按当前标题、曾用名、正文的顺序匹配。使用 Unicode 大小写不敏感 `Pattern` 在原始文本上计算片段高亮偏移；候选查询前与每次按候选查历史前都检查搜索 deadline，并用剩余语句超时约束历史查询。命中曾用名时返回 `WebShellSessionSearchMatch("title_history", snippet, matchStart, matchEnd, null)`。
- **`POST /api/agent/web-shell/v1/sessions/title-history`**（`WebShellAgentController.java`）：
  - 请求体 `{ "sessionId": "..." }`，复用 `/api/agent/web-shell/v1/sessions/get` 的租户与成员读权限校验（含归档会话可见性）。
  - 返回 `{ "sessionId": "...", "current": { "displayName", "source", "updatedAt" } | null, "history": [...] }`。
  - 在 `SurfaceRegistry.java` 注册 `WEBSHELL_SESSION_TITLE_HISTORY` / `Capability.SESSION_TITLE_HISTORY`，重新生成 `managed-surface.txt`，更新 `managed-agent-public-api.openapi.json` 与 `packages/web-shell/client/components/managed/generated/managed-agent-api.ts`。

### Slice 4 — Web Shell UI（`packages/web-shell`）

零常驻侧栏占位，Daemon 与 Managed 模式共用同一套交互：

1. **共用 `SessionRenameDialog.tsx`**：
   - 接收可选 `onLoadTitleHistory?: SessionTitleHistoryLoader` 与 `titleHistoryCacheKey?: string`，通过共享 `useSessionTitleHistory` hook 与有界 LRU 缓存加载。
   - 有历史标题时，在输入框下方展示紧凑的「历史标题」列表（含 `初始提问` / `自动` / `手动` 标签）；点击任意历史标题即填入输入框供确认保存（保存后落盘为 `source: 'manual'`）；改名成功后使该会话缓存失效。
   - 同时接入 Daemon（`WebShellSidebar.tsx`、`StandaloneRecents.tsx`）和 Managed（`ManagedSessionsPage.tsx`、`JavaManagedAgentProvider`）。
2. **悬停详情卡（`SessionDetailsTooltip.tsx`）**：
   - 仅在详情卡打开时按需拉取标题历史，并按 `(scope, sessionId, displayName)` 做内存缓存，平时浏览侧栏零请求；hook 用 ref 保存最新 loader，避免父组件无关重渲染中止/重启在途请求。
   - 若存在与当前 `displayName` 不同的原名/初始提问，在详情卡内补一行弱化灰字展示（`session.titleSource === 'auto'` 或已拉取 `current.source === 'auto'` 时同时标出「自动」提示）。传入 `onOpenTitleHistory`（包括 `readOnly` 的 Managed 行与桌面/移动详情弹窗）时，该行复用共享可点击行按钮样式与焦点环并打开重命名弹窗；悬停辅助函数容忍缺失 label，详情弹窗会为可重命名会话打开改名流程。
3. **搜索结果曾用名标注**：
   - 在 `WorkspaceSection.tsx`、`SessionSearchDialog.tsx`、`managed-sidebar-bridge.ts`、`useSessionContentSearch.ts`、`use-session-search.ts` 透传 `matchField?: 'content' | 'title_history'`。
   - `title_history` 命中时，在片段前加简短本地化前缀（`曾用名：` / `Former title: `），让用户一眼看懂为何匹配；Managed 归档搜索同样为曾用名片段计算正确的高亮区间。重命名弹窗历史行展示来源徽标、点击标题按 256 字符截断并带可见焦点环。

## 验收标准

- [ ] **Core 自动命名护栏**：已压缩会话或真实用户轮次超过 3 轮的会话在重载后不再触发自动命名；开场锚点剥离压缩前缀后在只剩孤立助手片段时 fail-closed，尾部路径仍保留压缩摘要。
- [ ] **Core 标题历史**在首次改名、完整恢复、投影恢复和归档后保留初始提问与上限内的所有旧标题。重复写入保持幂等，旧版读取器兼容版本 1。旧格式与 Harness 会话的查询和搜索均遵循 20 条上限。
- [ ] **Core 搜索**在正文与标题混合命中、超长首行、文件不可读、取消以及文件数与结果数受限时，JS 与原生路径返回及流式发送的会话顺序一致。
- [ ] **Daemon 搜索与接口**：搜索曾用名返回 `matchField: 'title_history'` 与片段；`GET .../title/history` 严格遵守工作区隔离并覆盖活跃/归档/独立会话；`session_title_history` 能力快照与协议/OpenAPI 契约测试全绿。
- [ ] **Managed Agent Server**：`ma_session_title_history` 基于不可变 `opening_prompt` 正确记录被替换标题（不再使用可变 `preview`）并在退役时清理；`POST /api/agent/web-shell/v1/sessions/search` 返回带 Unicode 安全高亮偏移且受搜索 deadline 约束的 `field: "title_history"` 命中；`POST /api/agent/web-shell/v1/sessions/title-history` 权限与路由契约齐全；Maven 定向测试、双 Checkstyle、SpotBugs 与 `capability-parity.test.ts` 全绿。
- [ ] **Web Shell UI**：Daemon 与 Managed 模式下，`SessionRenameDialog` 均可查看并一键选用历史标题，`SessionDetailsTooltip` 按需展示原名/初始提问，搜索曾用名展示 `曾用名：` 前缀，侧栏无新增常驻占位。
