# 定时任务外部 Webhook 触发器、投递日志与开箱自动化模板

> 语言：[English](scheduled-task-webhooks-and-templates.md) | **中文**

## 1. 动机与目标

此前 `qwen serve` 与 Web Shell 中的持久化定时任务仅支持 Cron 定时触发（配合可选 shell gate）与手动触发，实际使用中存在两类高频痛点：

1. **冷启动编写成本高**：用户新建常见工程巡检任务（如每日 PR 巡检、依赖安全审计、文档漂移检查、周报汇总）时，每次都需要从空白表单编写 Prompt 与 Cron 表达式。
2. **缺少外部事件驱动能力**：希望让定时任务响应 CI、GitHub 或发布系统等外部 HTTP 事件时，用户要么只能靠定时轮询，要么被迫把守护进程的全局操作员 Bearer Token 暴露给第三方系统。

模板与 Webhook 由 `qwen serve`、`@qwen-code/sdk` 和 `@qwen-code/web-shell` 共同实现，定时任务的数据结构与 Managed OpenAPI 合同保持不变。

## 2. 范围与非目标

### 实施范围

- **开箱自动化预设模板**：集成在 Web Shell「新建定时任务」弹窗内，不在主任务列表页增加任何常驻占位。
- **按任务隔离的外部 Webhook 触发器**（`qwen serve`）：
  - 独立高熵密钥（`qwh_...`，256-bit），支持 **Bearer**（`Authorization: Bearer` / `X-Qwen-Webhook-Secret`）与 **HMAC-SHA256**（`X-Qwen-Signature-256` / `X-Hub-Signature-256`）常时间比较鉴权。
  - 明文密钥仅在**首次生成与轮换时显式返回一次**；列表、读取配置与日志中一律只返回脱敏摘要（`secretPreview`）。
  - 轻量事件类型与点分路径 JSON 载荷过滤（支持 `equals`、`not_equals`、`contains`、`starts_with`、`ends_with`、`exists`、`not_exists`、`in` 及 `all` / `any` 组合）。
  - 按任务滑动窗口速率限制、并发上限保护、请求体大小上限（256 KiB）、安全请求头白名单以及递归敏感字段脱敏截断（512 字符）。
  - 有限条数投递日志持久化（每任务最多保留最近 50 条已鉴权投递），删除任务时自动级联清理。
- **SDK 契约与客户端方法**（`@qwen-code/sdk/daemon`）及 **Web Shell 界面**（`ScheduledTaskWebhookDialog` + 独立 5 语消息模块与 transcript stub）。

### 非目标

- `scheduled_tasks.json` 结构不变，Webhook 密钥不进入 core 的 `cron_list` 等模型工具。`packages/core` 中的存储路径迁移见[定时任务持久化存储](./durable-cron-storage.zh-CN.md)。
- 不修改 `packages/managed-agent-server` 或 Managed OpenAPI 合同（在 `capability-parity.ts` 中显式声明为 `NO_MANAGED_EQUIVALENT`）。
- 不实现出站 Webhook 推送或第三方平台 OAuth 应用托管。

## 3. 能力声明

- Capability 标识：`scheduled_task_webhooks`（`since: 'v1'`，由 `@qwen-code/sdk/daemon` 导出常量 `SCHEDULED_TASK_WEBHOOKS_CAPABILITY`）。
- 广告策略：当 `hostedHarness !== true` 时启用，在 `executionSandboxEnabled` 下抑制。
- 外部触发路由仅在 `!sandboxed && opts.profile !== 'hosted-harness'` 时挂载。

## 4. 路由归属分类与信任边界

所有新增路由均明确声明归属作用域，在工作区解析或信任检查失败时严格 fail-closed，绝不回退到 primary runtime：

| 路由                                                                 | 鉴权边界                                   | 归属分类           | 信任与隔离语义                                                                                                                                                                                                |
| -------------------------------------------------------------------- | ------------------------------------------ | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /scheduled-tasks/:id/webhook`                                   | Daemon `bearerAuth`                        | `legacy-primary`   | 解析 primary runtime 与 generation 守卫；永不返回明文 `secret`。                                                                                                                                              |
| `PUT /scheduled-tasks/:id/webhook`                                   | Daemon `bearerAuth` + `mutate()`           | `legacy-primary`   | 拒绝已移除旧模式任务或一次性（非循环）任务（`409`）；仅首次生成密钥时返回一次明文 `secret`。                                                                                                                  |
| `POST /scheduled-tasks/:id/webhook/rotate-secret`                    | Daemon `bearerAuth` + `mutate()`           | `legacy-primary`   | 原子轮换 256-bit 密钥并在本次响应返回一次新明文 `secret`。                                                                                                                                                    |
| `DELETE /scheduled-tasks/:id/webhook`                                | Daemon `bearerAuth` + `mutate()`           | `legacy-primary`   | 删除 Webhook 配置并级联清空投递历史。                                                                                                                                                                         |
| `GET /scheduled-tasks/:id/webhook/deliveries`                        | Daemon `bearerAuth`                        | `legacy-primary`   | 返回最多 50 条按时间倒序排列的脱敏投递记录。                                                                                                                                                                  |
| `POST /scheduled-tasks/:id/webhook/trigger`                          | 位于 `bearerAuth` 之前的独立密钥鉴权       | `legacy-primary`   | Pre-auth IP 限流（启用 daemon 限流时） → 256 KiB raw body → 常时间 Bearer/HMAC 验签 → 按任务限流与并发守卫 → 任务派发。                                                                                       |
| `GET/PUT/DELETE /workspaces/:workspace/scheduled-tasks/:id/webhook*` | Daemon `bearerAuth`（写操作含 `mutate()`） | `selected-runtime` | 复用 `resolveWorkspaceRuntimeWithLiveCompatibilityFromParam` 与 `requireTrustedWorkspaceRuntime`；unknown（`400`）、untrusted（`403`）、draining/bootstrapping/removed（`503`）均直接拒绝，绝不回退 primary。 |
| `POST /workspaces/:workspace/scheduled-tasks/:id/webhook/trigger`    | 位于 `bearerAuth` 之前的独立密钥鉴权       | `selected-runtime` | 在读取该工作区私有存储前执行相同的 `selected-runtime` 信任边界校验；与 primary 共享进程内按任务守卫，防止通过别名路径绕过限流与并发上限。                                                                     |

## 5. 存储与安全设计

### 5.1 工作区隔离的私有持久化文件

Webhook 配置与投递日志仍保存在 `<runtime>/tmp/<project-hash>/`，任务列表迁至 `<runtime>/cron/<project-hash>/` 后仍可访问原有数据。在 `Storage.runWithResolvedRuntimeBaseDir(target.runtimeBaseDir, ...)` 上下文中，`new Storage(workspaceCwd).getProjectTempDir()` 返回项目临时目录。保活服务监听这两个目录，共用一个防抖定时器。

- `scheduled-task-webhooks.json`（`0o600` 权限、随机临时文件原子 `rename`、进程内队列加跨进程 `<file>.lock` 锁覆盖整个读改写过程）
- `scheduled-task-webhook-deliveries.json`（`0o600` 权限、原子写，每个 `(taskId, sessionId, webhookId)` 实例键最多保留 50 条最新记录，按 `receivedAt` 倒序排列）

所有存储写入与清理复用同一跨进程锁路径与加锁顺序，多 daemon 指向同一工作区也不会互相覆盖记录。锁文件携带持有者 token 并检查存活 PID，不会仅按锁龄接管存活写入者；提交前验证所有权，释放时仅删除自己的 token。管理变更在提交前后都会检查工作区 generation 守卫，失效或后续提交失败时恢复先前文件状态并返回 `503 workspace_runtime_unavailable`；删除先提交 Webhook 配置再清理投递历史，配置写入失败不会丢失原历史，而投递存储不可读时直接删除仍按要求返回错误且保留配置。

将密钥与 `scheduled_tasks.json` 物理分离可彻底杜绝模型工具读取到 Webhook 凭据。投递历史与最近一次投递摘要按 Webhook 实例 id 隔离，删除后重建的新实例不会继承旧实例的残留记录。通过 `DELETE .../scheduled-tasks/:id` 删除定时任务、删除绑定会话或消费单次任务时，即投递存储不可读也会级联移除对应的 Webhook 配置；残留投递行仍按原 `(taskId, sessionId, webhookId)` 键保留，并由对账流程（Serve 列表/管理读取以及定时任务 keepalive/文件监听触发）在任何持久任务删除后（包括 `cron_delete`）清理孤儿配置与投递行，且不影响后来重建的实例或其他任务。对账与投递清理在任务文件或 Webhook 配置文件缺失时会跳过，而不是当作空集合处理，因此临时移走的文件仍可恢复；确实存在且为空的任务列表仍会正常清理孤儿数据。配置成功提交后会写入 `scheduled-task-webhooks.json.initialized` 标记（首次标记写入失败会回滚本次配置/投递文件写入并返回 `webhook_store_unreadable`，已存在的标记不会重复覆写）；初始化后的存储若配置缺失，读取与 upsert 均以 `webhook_store_unreadable` 失败关闭，直接 DELETE 返回可重试错误，只有未初始化的确认缺失才返回 `{ deleted: false }`。配置读取与 upsert 会重新打开已有文件以从一次读取瞬时 `ENOENT` 中恢复；若文件实际存在但两次读取仍报 `ENOENT`，即使没有初始化标记也会失败关闭，避免无标记旧存储被空快照覆盖。密钥轮换使用相同的失败关闭判定，并在读取返回空但磁盘配置文件仍存在时同样以 `webhook_store_unreadable` 失败关闭。直接 `DELETE .../webhook`（`throwOnIndeterminateMissing`）在返回 `{ deleted: false }` 前也执行同样的文件存在性或初始化标记检查，避免无标记但存在的配置在读取故障窗口被误报为未配置。投递追加、投递列表读取与直接 `DELETE .../webhook` 清理都会重试瞬时缺失的投递文件，文件仍存在或历史已初始化时以 `webhook_store_unreadable` 失败关闭；追加路径否则跳过并报告错误，避免用空快照覆盖，而任务列表的最近投递摘要会退化为无最近投递。存储中的每条投递记录都会校验必需字段、状态枚举、时间戳、可选文本字段与字符串 header 映射；结构损坏时以 `webhook_store_corrupt` 失败关闭并保留原文件字节。`PUT .../webhook`、`DELETE .../webhook` 与 `PATCH .../scheduled-tasks/:id` 转单次任务共享跨进程的按工作区/任务状态转换互斥锁，锁文件存放在目标 runtime 解析后的临时根目录下的 `webhook-task-locks/` 子目录（在 `runWithScheduledTaskTarget` 上下文内调用 `Storage.getGlobalTempDir()` 获取），清理路径也在同一 runtime 上下文内获取该锁。因此即使多 daemon 的默认 runtime 目录或 `TMPDIR` 不同（如 systemd `PrivateTmp`），只要共享目标 runtime 目录就仍然互斥；同时锁目录位于按项目哈希划分的 cron 目录之外，删除不存在任务时不会顺带创建工作区任务存储目录。并发请求不会产生「单次任务仍带启用 Webhook」的组合（分别返回 `409 task_has_webhook` 或 `409 webhook_requires_recurring`）。锁获取超时及锁文件读写 I/O 错误在 Webhook 管理路由以及任务 `PATCH`/`DELETE` 路由上均返回带 `webhook_store_unreadable` 错误码的结构化错误。Webhook 管理写请求共享 24 秒请求级截止时间（短于客户端 30 秒动作超时），对账清理使用 750ms 有界锁等待；过期请求会在获取锁或提交前所有权复核时被拒绝，不会修改配置或密钥，避免客户端超时后服务端仍延迟完成轮换/提交。直接 `DELETE .../webhook` 在无法读取投递存储以完成清理时返回 `webhook_store_unreadable`/`webhook_store_corrupt`（`500`）且保留配置，调用方修复存储后可重试。

读取操作使用配置锁，避免读到仍可能回滚的中间状态。写入的 24 秒时限从清理前开始计算，清理过程中的嵌套锁共享 750 毫秒预算。写入方在重命名临时文件前检查锁归属和截止时间。追加投递记录时，通过同一份校验过的快照区分首次创建和更新。已有的旧版文件先写初始化标记再替换，避免磁盘满时丢失原数据。首次创建时，标记写入失败只会移除刚创建的文件。Webhook 管理操作在同一把锁内为每个待替换的已有文件保留临时副本。操作失败后通过重命名恢复原文件，即使磁盘已满也无需重新写入 JSON。

### 5.2 鉴权、限流与并发保护

- **常时间验签**：
  - `bearer` 模式：对 `Authorization: Bearer <secret>` 或 `X-Qwen-Webhook-Secret` 取 SHA-256 摘要后执行 `crypto.timingSafeEqual`。
  - `hmac_sha256` 模式：校验 `X-Qwen-Signature-256` 或 `X-Hub-Signature-256`（严格匹配 `sha256=<64 位十六进制>`），与 `rawBody` 的 HMAC-SHA256 摘要做 `crypto.timingSafeEqual`。
  - 严禁通过 URL query string 传递密钥。
  - 触发请求体无论是否携带 `Content-Type`（`type: () => true`）都按原始字节缓冲，省略 `Content-Type` 既不会绕过 256 KiB 上限，也不会影响 HMAC 验签或 JSON 载荷过滤。
  - 鉴权失败统一返回 `401 webhook_unauthorized` 且不写盘投递日志，防止未授权流量刷爆磁盘或挤掉合法日志。
- **按任务保护**：
  - Pre-auth IP 限流仅在启用 daemon 限流（`--rate-limit`）时生效；鉴权、256 KiB 请求体上限与以下按任务守卫始终生效。
  - 滑动窗口速率限制（默认每 `(workspaceCwd, taskId, sessionId)` 60 秒最多 10 次已鉴权请求），超限返回 `429 webhook_rate_limited` 并附 `Retry-After` 头。
  - 并发上限保护（默认单任务同时最多 2 个活跃派发）与 persistent 会话待确认交互保护，超限返回 `429 webhook_concurrency_limited`。
- **载荷过滤安全**：
  - 字段路径拒绝 `__proto__`、`constructor`、`prototype`，深度上限 8 层，严格通过 `Object.hasOwn` 访问属性。
- **脱敏与 Prompt Injection 隔离**：
  - 请求头仅白名单保留非敏感元信息（`content-type`、`user-agent`、`x-github-event`、`x-github-delivery`、`x-qwen-event`、`x-event-type`），鉴权与 Cookie 头一律丢弃，且保留的 header 值同样先经过内联凭据脱敏再存储。
  - 载荷预览递归替换敏感键（`secret`、`token`、`password`、`api_key`、`authorization`、`credential`、`cookie`、`signature` 等）、内联凭据串及多行 `Authorization` 续行、引号/三引号包裹值，以及 URL userinfo 凭据（`scheme://user:password@host`、空用户名 `scheme://:password@host` 与仅 token 形式 `scheme://token@host`）为 `[REDACTED]`，再按码点安全截断至 512 字符。
  - 提取出的事件类型与过滤原因同样先经过内联凭据脱敏，再写入投递记录、经 API 返回或写入触发 Prompt。
  - 派发给模型的 Prompt 将脱敏后的事件元数据与载荷预览包裹在 `<external_webhook_payload untrusted="true">...</external_webhook_payload>` 隔离块内（转义闭合标签），明确声明为不可信外部数据。

### 5.3 任务执行派发

- **最新状态复核**：触发请求在接收时记录 `receivedAt`，并在任务文件锁内（排队 PATCH 之后）重读最新持久任务，重新判断启用状态、周期/运行模式、遗留门禁与 Prompt，并据此生成派发 Prompt；`persistent` 触发在等待 `resumeSession` 后、发送前会再次读取任务。
- **运行时 generation 复查**：等待新子会话创建或会话恢复后，在调用 `sendPrompt` 前重新检查工作区 generation 守卫；失效时返回 `503 workspace_runtime_unavailable`，清理尚未接收 Prompt 的新建子会话且不记录运行。
- **`per_run` 任务**：在任务文件锁内校验任务快照，调用 `dispatchTaskToFreshSession` 创建独立子会话（标题使用本次触发 `receivedAt` 而非过期的 `lastFiredAt`），首次发送前在任务文件锁内复核任务归属、启用状态、运行模式、模型与最新 Prompt；模型变更会以 `409 webhook_task_changed` 中止并清理未使用的子会话。不再持久化临时运行记录：仅在 Prompt 被确认接收后才原子追加运行记录（`runId`、`kind: 'manual'`、子会话 `sessionId`）、裁剪到最新 20 条并推进 `lastFiredAt`；中止或失败不会改动既有运行历史。
- **`persistent` 任务**：先检查绑定会话状态（若会话已休眠且 bridge 支持 `resumeSession` 则先唤醒），随后在任务转换锁内重读最新任务、再次复核会话摘要（工作区一致、无活跃执行轮次或待确认交互）后通过 `bridge.sendPrompt` 投递 Prompt，原子追加运行记录、更新 `lastFiredAt` 并记录 `triggered`。等待期间会话变忙或出现待确认交互会返回 `429 webhook_concurrency_limited`/`409 session_workspace_mismatch`。
- **接收后结算**：一旦 `sendPrompt` 确认接收 Prompt，运行历史结算与 `lastFiredAt` 更新不再受 generation 守卫阻塞，运行时在接收后关闭也会立即记录已接收运行（含子会话归属），不会留下无法结算的临时记录。
- **时间戳单调性**：更新 `lastFiredAt` 时取现有值与本次时间的较大值，较慢的触发不会让最近时间倒退；投递历史按 `receivedAt` 倒序保留，最近投递摘要取最大 `receivedAt`。

创建子会话后，标题和分组与提示词使用同一次重新校验的任务快照。清空名称后，标题取最新提示词。

## 6. Web Shell 交互与开箱模板

### 6.1 开箱自动化预设模板（零常驻占位）

- 仅在「新建定时任务」弹窗（`editingId === null`）顶部展示紧凑的模板快捷区，不占用定时任务列表主界面任何常驻空间。
- 内置 4 套高频工程模板（`scheduled-task-templates.ts`）：
  1. **每日 PR 巡检**（`0 9 * * *`）
  2. **依赖安全审计**（`30 9 * * 1`）
  3. **文档漂移检查**（`0 10 * * 3`）
  4. **周报汇总**（`0 17 * * 5`）
- 点击即填充名称、Prompt 与推荐调度，提交前全部字段均可自由修改。

### 6.2 Webhook 配置与投递日志弹窗

- 当 daemon 广告 `scheduled_task_webhooks` 时，任务卡片既有操作栏内增加紧凑 `Webhook` 图标按钮（不增加额外信息行）。
- `ScheduledTaskWebhookDialog` 基于 `DialogShell`（内部使用 `useWebShellPortalRoot()`）与共享 shadcn primitives（`Button`、`Input`、`Badge`、`Switch`）构建，复制按钮 `WebhookCopyButton` 使用 `React.forwardRef` 透传引用。
- 弹窗分为「触发配置」与「投递日志」双标签页：前者支持开关、触发地址复制、鉴权方式切换、一次性密钥与 cURL 示例复制条、带二次确认的轮换/移除及事件与载荷条件编辑；后者支持刷新查看最近 50 条投递状态、展开脱敏载荷/请求头预览与一键跳转关联会话。
- 保存、轮换与移除共享同一在途提交锁（互斥且按钮禁用，在途期间同时禁用弹窗关闭——Esc、遮罩点击与关闭按钮——避免丢失轮换返回的一次性密钥）；轮换只更新密钥元信息，保存响应仅回填提交后未被修改的字段，避免丢失未保存的草稿编辑；一次性任务会展示不支持限制且不可保存。从服务端载入的事件类型数组在未编辑该字段时原样往返提交（含逗号的事件名保留原始数组）。配置请求结束后立即清除配置 loading；首次投递加载独立进行，投递列表请求（含初始加载与切页/刷新重载）携带请求序号，旧响应不会覆盖较新结果或提前清除加载态；配置加载失败后的 Retry 也会使重置前发起的投递加载失效。
- 所有文案集中维护在独立模块 `scheduled-task-webhook-messages.ts`（覆盖 `en`、`zh-CN`、`zh-TW`、`ru`、`ar` 五语），并在 `vite.lib.config.ts` 中配置 `.transcript-stub.ts` 保证导出 HTML 体积零膨胀。

写入期间禁用投递日志页签，避免跳转后丢失一次性结果。窄屏下筛选控件可换行。

## 7. 验收标准

1. 新建任务弹窗点击模板可一键填充名称、Prompt 与推荐调度并支持编辑后保存；任务主列表无额外常驻模板区块。
2. 首次创建或轮换 Webhook 密钥时明文仅返回展示一次；列表、配置读取与投递日志均不泄露明文密钥或敏感请求头。
3. 外部触发接口在不携带守护进程全局令牌的前提下，支持 Bearer 与 HMAC-SHA256 常时间验签、事件与载荷过滤、原型污染防护、按任务速率与并发限制及请求体大小限制，并可正确派发 `per_run` 与 `persistent` 任务。
4. Workspace-scoped 路由严格在解析后的可信 runtime 内执行，对未知、未信任或 draining 工作区直接按声明错误码拒绝，绝不回退 primary runtime。
5. 删除定时任务时自动级联删除其 Webhook 配置与投递历史。
6. 受影响包的构建、类型检查、Lint 以及单元测试、i18n 守卫、capability 与 sandbox 守卫测试全部通过。
