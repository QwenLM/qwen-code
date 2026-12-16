# 按需单会话从 Local JSONL 上下文摘要 Fork 到 Managed

[English](2026-12-15-managed-session-fork-from-local.md) | [简体中文](2026-12-15-managed-session-fork-from-local.zh-CN.md)

## 状态

已实现（本地 Managed Agent Dogfooding 切片 P3-3）

## 问题

在 `qwen serve --managed` 双轨融合模式下，Local（Daemon）轨将会话转录以 JSONL
文件持久化在 `~/.qwen/projects/<hash>/chats/`，而 Managed（Java + H2）轨将持久化
会话日志存储在独立的嵌入式数据库与隔离的 worker 目录中。如果强行将任意历史
Local JSONL 转录全量转换为 Managed 日志格式，既脆弱又容易丢失语义，面对内嵌大体积
工具输出、base64 图片或环境凭据的超大会话还存在 OOM 与敏感信息泄漏风险。

然而开发者在本地 Dogfooding Managed 模式时，经常需要把一条正在进行的 Local 会话
平滑带到 Managed 侧继续执行，而不必手动反复复制历史提问与上下文。

## 目标

- 在融合双轨 WebShell 模式下，为单条 Local 会话提供显式、需用户确认的
  **「Fork 到托管会话（Fork to Managed）」** 入口。
- 对原 Local JSONL 文件及其 sidecar 保持**严格只读**：绝不修改、重命名、归档或删除
  源会话。
- 以确定性截断和严格字节预算约束磁盘读取、内存占用与序列化请求体大小，确保面对数百
  MiB 乃至 GiB 级别的超大 JSONL 也不会 OOM 或撑爆 Managed 请求体。
- 在预览与提交前剥离高噪声大载荷（工具输出正文、内部思考块、二进制/图片块、系统遥测）
  并对敏感凭据和危险控制字符进行脱敏与净化。
- 严格遵守路由所有权、工作区信任边界、防符号链接逃逸（`O_NOFOLLOW`）、幂等创建
  （透传 `Idempotency-Key`）与显式 fail-closed 报错语义。

## 非目标

- Local JSONL 与 Managed H2 之间的全量历史无损迁移或双向同步。
- Local 工作区到 Managed 的自动导入（归属切片 P2-1）。
- Java 侧数据库 schema、Flyway 或 OpenAPI 变更（归属切片 P2-2）。
- 修改 `managed-local-serve.ts`、`serve.ts` 启动参数或 `ManagedSessionsPage.tsx`。

## 路由所有权与信任边界

两个端点均挂载于受认证的融合前门路径 `/managed/local/*` 下，且**仅在**
`createServeApp` 配置了 `deps.managedLocalWeb` 时注册。未启用 `managedLocalWeb`
时路由不挂载（返回 404）；当 `managedLocalWeb.managedOnly` 为 `true` 时显式拒绝并
返回 `409 local_sessions_disabled`。

两个端点均位于 Daemon 的 bearer/session 鉴权中间件、限流器以及
`primary_listener_required` 守卫之后（从非主监听端口访问返回
`403 primary_listener_required`）。

| 路由                                  | 路由所有权分类                                                                 | 源读取作用域                                                                                       | 下游 Managed 调用                                                                                                                        |
| ------------------------------------- | ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /managed/local/fork-preview`    | 融合前门 + **selected-runtime（workspace-scoped）** 源读                       | 必须显式提供 `sourceWorkspace` 选择器并经 `WorkspaceRegistry` 解析；**绝不**回退到 primary runtime | 服务端签名调用 `POST /api/agent/web-shell/v1/workspaces/query`（有界分页）                                                               |
| `POST /managed/local/fork-to-managed` | 融合前门 + **selected-runtime（workspace-scoped）** 源核验 + 签名 Managed 命令 | 必须显式提供 `sourceWorkspace` 选择器并经 `WorkspaceRegistry` 解析；**绝不**回退到 primary runtime | 服务端签名调用 `POST /api/agent/web-shell/v1/workspaces/get` 与 `POST /api/agent/web-shell/v1/sessions/create`（透传 `Idempotency-Key`） |

### 源工作区与文件边界规则

1. `sourceWorkspace` 为必填参数（缺失或为空返回 `400 workspace_required`），严禁隐式
   回退到 primary 工作区。
2. `sourceWorkspace` 统一通过 `resolveWorkspaceEntryBySelectorAsync` 解析：
   - 未知工作区 → `404 workspace_not_found`
   - 存在歧义 → `409 workspace_ambiguous`
   - 启动中 / 排空中 / 已移除 / 不可用 → 遵循各自声明状态码（`503` / `409` / `410`）
   - 未受信任（`!runtime.trusted`）→ `403 workspace_untrusted`
3. 在打开转录文件前后通过 `captureWorkspaceEntryCurrency` 校验工作区时效性，避免并发
   移除或替换后读取过期目录。
4. `sourceSessionId` 必须通过严格安全 sessionId 校验（禁止路径分隔符、`..`、NUL 字节
   及控制字符；非法时返回 `400 invalid_session_id`）。
5. 通过 `createWorkspaceRuntimeSessionService` 计算 `chats/`（或 `archived-chats/`）
   目录，先经 `lstat` 确认目录本身不是符号链接；随后以
   `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` 打开 `<sessionId>.jsonl`（仅在无
   `O_NOFOLLOW` 的平台使用 `lstat` + `fstat` 同 dev/inode 回退校验），通过
   `handle.stat().isFile()` 拒绝符号链接、FIFO、socket 及目录，全程从同一文件描述符
   读取，并在 `finally` 中以 best-effort 方式关闭句柄。

## 有界提取、脱敏与确定性截断策略

### 有界流式读取（防 OOM）

提取器绝不调用 `fs.readFile` 将整个 JSONL 一次性读入内存：

- **源扫描窗口**：`MAX_SOURCE_READ_BYTES = 2 MiB`（测试可配，硬上限 2 MiB）。
  - 若 `fileSize <= MAX_SOURCE_READ_BYTES`：从偏移 `0` 按 `64 KiB` 分块顺序读取。
  - 若 `fileSize > MAX_SOURCE_READ_BYTES`：先读取前 `32 KiB` 头部元信息窗口（提取
    `custom_title`、`gitBranch`、`cwd` 与首条用户目标），再跳转到
    `fileSize - MAX_SOURCE_READ_BYTES`（丢弃至首个 `\n` 之前的残缺首行）提取近期轮次。
    若名义尾窗起点落在某一行中间，会回退到该行起点，使跨界线恰好由尾窗解析一次（尾窗读取
    可能超出名义预算至多该行长度，但内存仍受单行上限约束）。头部窗口会被钳制到对齐后的尾窗
    起始偏移，确保两段区间不重叠、统计不重复计数（文件仅略大于扫描预算时，整个文件按两段
    不相交区间各读一次），并标记 `sourceWindowed = true`、`truncated = true`。
  - 由于大文件中部区间刻意为不读取区域，仅写在该区间的元数据（例如会话中途更新的
    `custom_title`）不会被恢复；本摘要明确是有界的近期上下文摘要。
- **单行字节上限**：`MAX_LINE_BYTES = 256 KiB`。单行若超过上限（如内嵌数 MB 的
  base64 图片或超长工具输出 JSON），流式跳过该行剩余字节而不在内存中拼接，计入
  `skippedOversizedLines` 并标记 `truncated = true`。
- 损坏的 JSON 行安全跳过并计入 `skippedMalformedLines`。

### 内容过滤与脱敏

- **保留**：
  - 会话元信息：最新 `custom_title`、`gitBranch`、`cwd`、时间戳。
  - 常规 `user` 消息（含 `mid_turn_user_message`），排除内部注入子类型
    （`notification`、`cron`、`agent_mention`、`agent_message`、`slash_command`、
    `user_text_elements`）。
  - `assistant` 普通文本片段（排除 `thought: true` 内部思考），工具调用仅浓缩为工具名
    摘要（如 `[Used tools: edit, shell]`），不携带大参数。
- **剥离**：
  - `tool_result` 记录正文（计入 `omittedToolResults`）。
  - 助手内部思考块（`thought: true`）。
  - `inlineData` 与 `fileData` 二进制/图片块（计入 `omittedBinaryParts`，无伴随文本时
    替换为简短占位提示）。
  - 系统快照记录（`ui_telemetry`、`file_history_snapshot`、
    `memory_catalog_snapshot`、`permission_context_snapshot` 等）。
- **凭据脱敏与控制字符净化**：
  - 复用 `@qwen-code/acp-bridge/logRedaction` 的 `redactLogCredentials`，并叠加专用
    handoff 凭据脱敏规则，覆盖 Bearer/Basic 头、常见 API Key 前缀（`sk-`、`ghp_`、
    `gho_`、`github_pat_`、`glpat-`、`xox*`、`AKIA*`、`AIza*`）、PEM 私钥块、JWT、
    URL userinfo 凭据以及常见 `KEY=VALUE` 敏感键值。
  - 所有命中项均确定性替换为 `[REDACTED]` 并统计到 `redactedCount`。`gitBranch`
    在作为源元信息返回或写入 handoff 头部前，同样经过该脱敏与净化流程；
    `sourceSessionId` 在写入头部或兜底标题前也会先脱敏。
  - 脱敏为线性时间：URL scheme 长度受限（`{0,31}`），PEM 私钥块按线性扫描处理，
    长连续 token 或重复标记不会造成端点超线性阻塞。
  - 日志脱敏规则按行应用且仅统计新增占位标记，因此对已编辑的多行摘要二次脱敏时
    会保留轮次标题与换行结构，并保持幂等。带引号的内联凭据值会整段替换（支持空格、
    相反引号、反引号与转义引号）。仅有一类狭窄的散文豁免保持原样：值不超过 16 个
    字符、仅含字母与空白、至少三个单词，且首词属于固定的教学/助动词允许列表（如
    `password: "must be long"`）。类似口令的值（如 `password: "correct horse"`、
    `api_key: "my secret"`）、更短的值、含数字或标点的值以及首词不在允许列表中的值
    仍会脱敏；落在该边界内、以允许列表助动词开头的三词短语按设计保持不脱敏。跨行
    键值凭据（env、YAML、JSON 与
    `Authorization:` 形态）由线性逐行扫描器匹配：前缀剥离只截取匹配到的前缀（不重新
    捕获剩余文本），支持 shell/env 前缀、YAML/Markdown/引用装饰、点号/强调/方括号/
    带引号键（含方括号前空格）、带尾随标点或注释的单 token 值行、空行及独立
    （可带引号/注释）的 auth scheme 行，同时不会误伤普通跨行文本。
  - 剥离 ANSI CSI/OSC 转义序列、除 `\n` 与 `\t` 外的 C0/C1 控制字符及 Unicode 双向
    控制字符（Bidi override）。

### 序列化字节预算与确定性分配

- 默认预算：`DEFAULT_MAX_HANDOFF_BYTES = 16 KiB`（UTF-8 字节）。
- 硬上限：`MAX_ALLOWED_HANDOFF_BYTES = 32 KiB`，按 `JSON.stringify(text)` 的 UTF-8
  序列化字节数校验（JSON 字符串编码长度恒不小于原 UTF-8 正文长度，因此该上限同时
  约束 `stats.handoffBytes` 报告的原始 UTF-8 字节数）。
- 确定性分配顺序：
  1. 固定结构 Handoff 头部（明确声明由本地只读会话 Fork、源 `sessionId`、分支名与
     提取/截断/脱敏统计）。
  2. 初始用户目标摘录（若最早的用户消息落在近期窗口之外且预算允许）。
  3. 近期对话轮次采用**最近优先（recency-first）**策略倒序分配预算（最多保留最近
     `MAX_EXCERPT_TURNS = 20` 条），最终按时间正序输出。
  4. 单条超长消息按合法 UTF-8 / UTF-16 代理对边界安全截断并附带 `… [truncated]`。
  5. 最终不变量校验确保输出完全确定，且满足 `handoffBytes <= maxBytes` 与
     `handoffSerializedBytes <= maxSerializedBytes`。

## 目标 Managed 工作区匹配策略

`POST /managed/local/fork-preview` 通过服务端签名调用
`POST /api/agent/web-shell/v1/workspaces/query`（有界分页，最多 5 页 × 100 条）获取
当前可用 Managed 工作区列表。

在 `state === 'active'` 且 `canCreateSession === true` 的工作区中按以下优先级匹配：

1. **`exact_path`**：若 Managed 工作区项暴露了宿主机路径字段（`localPath` /
   `hostPath` / `cwd`）且与源 Local 工作区规范化路径一致，则设为
   `matchedWorkspaceId`。
2. **`display_name`**：由于当前标准 Managed `WorkspaceSummary` 出于安全隔离刻意隐藏
   宿主机路径，当无路径字段且存在**唯一一个**可创建会话的工作区，其 `displayName`
   与源 Local 工作区目录名匹配（精确或唯一不区分大小写匹配）时，给出推荐并标明
   `matchReason: 'display_name'`。
3. **`default` / `none`**：否则 `matchedWorkspaceId` 为 `null`，响应返回完整可选
   `workspaces` 列表及 `recommendedWorkspaceId`（优先 Managed 默认工作区，其次首个可
   建会话工作区或 `null`），弹窗明确提示用户选择或确认目标托管工作区。

## Fork 执行、交付模式与幂等性

### 交付模式

`POST /managed/local/fork-to-managed` 通过 `deliveryMode` 支持两种清晰的 UX 模式：

- **`draft`（默认推荐）**：调用 Managed `sessions/create` 时**不传** `input`，创建一个
  干净的新托管会话并返回 `{ sessionId, workspaceId, handoffPrompt, deliveryMode:
'draft', ... }`。WebShell 前端将 `handoffPrompt` 写入新托管会话的输入框草稿键
  （`getComposerDraftStorageKey(undefined, 'managed:<storageKey>:<sessionId>')`）
  并跳转至新会话。用户可在发送前继续审阅、微调或补充本次指令，避免意外模型开销。
- **`submit`（一键发送）**：调用 Managed `sessions/create` 时附带
  `input: [{ type: 'text', text: handoffPrompt }]`，立即入队首条 handoff 轮次并跳转
  至新托管会话。

### 幂等性与前置校验

- 调用方必须显式提供合法的 `Idempotency-Key`（1–128 个可见 ASCII 字符，可通过
  `Idempotency-Key` 请求头和/或 body `idempotencyKey` 传入；两者不一致返回
  `400 invalid_idempotency_key`，缺失返回 `400 idempotency_key_required`）。
- 前端弹窗为每次确认参数生成单个幂等键并在同参数重试时复用；仅当用户修改目标工作区、
  标题、上下文正文或交付模式时轮换新键。
- 后端同时将该幂等键放入 HMAC 签名头 `Idempotency-Key` 与 `sessions/create` 请求体
  `idempotencyKey`，并在响应中透传 `replayed` 字段。
- 调用 `sessions/create` 前服务端依次完成前置校验：
  1. 源工作区已解析、受信任且当前有效；源 JSONL 为常规非符号链接文件（只读）。
  2. 通过服务端签名调用 `POST /api/agent/web-shell/v1/workspaces/get` 核实目标
     Managed 工作区存在、`state === 'active'` 且 `canCreateSession === true`（否则
     返回 `404` 或 `409 target_workspace_unavailable`）。
  3. 用户确认/编辑后的 `handoffPrompt` 非空、无 NUL 字节、经服务端二次净化与控制
     字符/凭据脱敏（`redactHandoffText`，确保客户端编辑内容无法绕过凭据脱敏），且
     JSON 序列化字节数不超过 `MAX_ALLOWED_HANDOFF_BYTES`。最终脱敏后的正文返回给弹窗
     （用于草稿填充）并在 `submit` 模式下作为 `input` 提交。
- Managed 上游错误（`409 idempotency_conflict`、`403`、`404`、`502`、`504` 等）以
  结构化 JSON 明确透传，绝不静默回退到 Local 执行。

## WebShell 前端集成

- **入口**：在融合模式（`main.tsx` 在 `ManagedStandaloneApp` 内以
  `canForkLocalToManaged` 渲染 `StandaloneApp`）下，`WebShellSidebar` 为受信任的
  Local 会话操作菜单（桌面下拉菜单与触屏 ActionSheet 共用）新增
  **「Fork 到托管会话」**（`forkToManaged`）。纯 Local 模式、纯 Managed 模式、独立
  会话及未受信任工作区中不显示该入口。
- **独立弹窗（`ForkToManagedDialog.tsx`）**：
  - 复用 `DialogShell`、`Select`、`Input`、`Textarea`、`Button`、`Badge`、`Spinner`
    共享原语，严格遵守 `useWebShellPortalRoot()`、React 18/19 `forwardRef` 及软键盘
    居中高度约束。
  - 醒目声明原 Local 会话保持只读不变。
  - 展示目标 Managed 工作区匹配状态与选择器、可编辑标题、可编辑 handoff 上下文预览、
    实时 UTF-8 字节计数、截断/脱敏/已剥离工具输出徽章，以及 `draft` / `submit` 交付
    模式单选切换。
  - 全部新增文案集中在 `fork-to-managed-messages.ts`，并通过既有交互式弹窗目录
    `daemon-ops-messages.ts` spread 合入（该模块在 transcript 构建中已整体替换为空
    stub），同步进入全部 5 个 WebShell 语言目录（`en`、`zh-CN`、`zh-TW`、`ru`、
    `ar`），同时使导出转录包体积保持零字节增量。

## 验收标准

1. 超大 JSONL（如 > 5 MiB、含超长单行与 base64 二进制块）在严格 JSON 序列化 UTF-8
   字节预算（同时上界约束原始 UTF-8 字节数）内确定性提取完成，不 OOM，并正确标记
   `truncated: true` 与 `sourceWindowed: true`。
2. 各类敏感凭据（Bearer Token、API Key、PEM 私钥、JWT、URL 凭据）全部脱敏为
   `[REDACTED]` 且具备正向 `redactedCount` 证据，预览与提交正文中零原始凭据残留。
3. 符号链接 JSONL、符号链接 `chats/` 目录以及 FIFO/目录等非常规文件被 `O_NOFOLLOW`
   与 `fstat().isFile()` 明确拒绝。
4. 预览与 Fork 执行前后，源 Local JSONL 文件内容、字节数与 `mtime` 保持字节级零变更。
5. 缺失、未知、未受信任、歧义或不可用的 `sourceWorkspace` 均 fail-closed，绝不静默
   回退到 primary runtime。
6. `Idempotency-Key` 经校验后参与 HMAC 签名并透传至 Managed `sessions/create`，完整
   支持重放与冲突错误透传。
7. 融合模式 WebShell 在受信任 Local 会话菜单显示「Fork 到托管会话」，打开
   `ForkToManagedDialog`，成功创建 Managed 会话并按模式填入草稿或提交首轮后跳转至新
   托管会话。
8. 全部 5 个语言目录翻译完整，通过 build、typecheck、体积棘轮、serve fast-path
   bundle、单元测试与真实浏览器验证。
