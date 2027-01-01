# 远程 OAuth 安全异常预警与结构化认证日志

[English](2026-12-25-serve-oauth-security-alerts.md) | [简体中文](2026-12-25-serve-oauth-security-alerts.zh-CN.md)

- **状态**：已实现
- **日期**：2026-12-25
- **范围**：`packages/serve`、`packages/sdk-typescript`、`packages/web-shell`

## 问题陈述

当 `qwen serve` 通过内置远程 OAuth（GitHub、OIDC、钉钉或微信）暴露到公网时，操作员目前缺少两项关键安全反馈闭环：

1. **宿主机侧安全日志不完整**：`packages/serve/src/remote-oauth/routes.ts` 仅在 OAuth 回调失败时输出非结构化的 `daemonLog.warn`。登录成功、登出（`POST /auth/oauth/logout`）、单条吊销（`DELETE /auth/oauth/sessions/:id`）、批量吊销（`POST /auth/oauth/sessions/revoke-all`）以及 `maxSessions` 满载 LRU 淘汰均缺少结构化日志。
2. **Web Shell 缺少异常预警**：在浏览器或手机上使用 Web Shell 时，操作员无法及时感知：有外部非白名单账号尝试登录被拒（`not_authorized`）、公网 OAuth/鉴权入口遭到扫描探测（`invalid_state` / 未知 provider / HTTP 401 / Cookie CSRF 403 / CSWSH 拒连突发）、上游身份提供商报错（`provider_error` / `session_unavailable`），或活跃会话被异常挤出/撤销断连失败。同时，`GET /auth/oauth/session` 已返回 `createdAt` 和 `lastSeenAt`，但 `OAuthSessionCard` 尚未展示这两个时间字段。

## 目标

- 为远程 OAuth 完整生命周期补齐结构化 `daemonLog` 安全日志（登录成功/失败/取消、登出、单条/批量吊销、`maxSessions` 淘汰、撤销断连失败、确认消警），且绝不记录密钥或原始 Cookie。
- 通过现有 `DaemonStatus.issues` 通道透出高信噪比、内存有界、零陌生人 PII 的 OAuth 安全预警，自动接入顶层 Daemon 健康指示器、`DaemonStatusDialog` 全局问题区与 Daemon Inbox，并保证**正常态零额外 UI 占位**。
- 同时支持滑动时间窗自动衰减与操作员手动确认消警（`POST /auth/oauth/alerts/ack`），避免一次探测导致黄灯常亮到重启；确认后若有新异常发生立即重新触发。
- 在 `OAuthSessionCard` 活跃会话行顺手展示后端已返回的 `createdAt` 和 `lastSeenAt`，并仅在独立于完整 `DaemonStatusDialog` 挂载时（如 `Settings -> Connections`）按需渲染紧凑异常提醒（逐条展示全部活跃告警文案）与确认按钮，避免同屏重复展示。

## 非目标

- **不在 Web Shell 中新增「登录历史/审计流水页」**：单操作员场景下正常自助登录流水信息价值低，内存流水重启即清会制造虚假安全感，完整合规审计应由前置反向代理和 IdP 承担。
- **不解析反向代理 IP 或归属地**：`qwen serve` 默认绝不信任 `X-Forwarded-For` / `X-Real-IP`，在反代后展示回环 `remoteAddress` 反而会误导判断。
- **不在状态或告警接口中暴露第三方 PII**：被拒外部账号的 `subject`/`unionId`、邮箱和原始 User-Agent 只保留在宿主机 `0600` 权限的 `daemonLog` 文件中，绝不经 `/daemon/status`、OAuth 告警快照或会话列表的告警数据返回；被拒身份详情（例如 `not_authorized` 中的提供商 login/subject）仅可出现在宿主机本地 `0600` daemon 日志中供白名单排障使用；活跃 OAuth 会话行仍保留 `/auth/oauth/session` 既有的已清洗 `userAgent` 标签。
- **不重复既有诊断能力**：`--rate-limit`（`rate_limit_hits`）和远程访问跨源诊断（`rejectedOrigins`）保持原样，不重复造轮子。
- **不捆绑 `/web-shell/devices`**：配对设备元数据与持久化问题单独评估。

## 设计方案

### 1. 有界内存监控器（`OAuthAlertMonitor`）

新增于 `packages/serve/src/remote-oauth/alert-monitor.ts`，由 `RemoteOAuthRuntime` 持有（在 bootstrap 与 runtime 状态路由之间共享同一实例；未启用 `serve.oauth` 时不创建）。

| 告警 / issue 编码            | 触发来源                                                                                                                                                                    | 滑动窗口 | 触发阈值                                        |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- | ----------------------------------------------- |
| `oauth_unauthorized_attempt` | 回调因 `not_authorized` 被拒（已通过第三方 IdP 认证但不在白名单内）                                                                                                         | 24 小时  | `>= 1`                                          |
| `oauth_probe_spike`          | OAuth 回调/路由探测（`invalid_state`、缺失或冲突回调参数、未知 provider）**或**主监听器认证拒绝突发（非 `/health` 路由的 HTTP 401、Cookie CSRF 403、WS Host/来源/鉴权拒连） | 15 分钟  | OAuth 探测 `>= 5` **或** 主监听认证拒绝 `>= 20` |
| `oauth_provider_error`       | 上游身份提供商异常（`provider_error`、`session_unavailable` 或登录发起阶段上游失败）。排除用户主动取消的 `access_denied`。                                                  | 24 小时  | `>= 1`                                          |
| `oauth_session_evicted`      | 被动会话异常失效：触发 `maxSessions` 上限的 LRU 淘汰，或活跃 WS/SSE 撤销断连监听器抛错。排除操作员主动登出与主动吊销。                                                      | 24 小时  | `>= 1`                                          |

#### 内存边界与确认消警语义

- 每个子计数通道仅保留滑动窗口内最近 `MAX_RETAINED_TIMESTAMPS = 512` 条时间戳。遭遇洪泛攻击时丢弃最旧时间戳并标记 `capped: true`（文案展示为 `512+`），保证严格 O(1) 常量内存；当旧记录自然滑出窗口使计数低于上限时 `capped` 自动清除，并在窗口期满后精准归零，不留僵尸计数。
- `providers` 字段只记录已配置的 provider ID，来自探测请求的未知路径参数绝不原样回显。
- 调用 `acknowledge(code)` 清空该编码对应的活跃滑动窗口并记录最新 `acknowledgedAt` 时间戳；不传 `code` 时清空全部四类告警。确认后任何新事件（即便发生在同一毫秒）都会立即重新累计，并在达到阈值时重新告警。
- 主监听器 HTTP/WS 拒绝信号通过 `BrowserSessionAuthenticator` / `ListenerScopedCredentials` 的可选 `recordAuthRejection()` 回调接入。`CredentialStore` 严格只转发 `listener.kind === 'primary'` 的拒绝，维持监听器隔离，且在未启用 OAuth 时零额外开销。未认证的 `GET`/`HEAD /health` 探活请求不计入 HTTP 401 拒绝统计，避免常规健康检查让部署长期停留在告警状态。

### 2. 路由归属与接口契约

| 路由                          | 鉴权与门控                                    | 归属作用域                                                                 | 行为                                                                                                                                                                    |
| ----------------------------- | --------------------------------------------- | -------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /auth/oauth/session`     | 已鉴权（`bearerAuth`）                        | 进程全局（仅限 `primary` 监听器；其余返回 404）                            | 保持既有响应，启用 OAuth 时附带可选字段 `alerts?: OAuthSecurityAlertsSnapshot`。                                                                                        |
| `POST /auth/oauth/alerts/ack` | 已鉴权（`bearerAuth` + `strictMutationGate`） | 进程全局（仅限 `primary` 监听器；其余返回 404；`Cache-Control: no-store`） | 可选 JSON 请求体 `{ code?: OAuthAlertCode }`。无效 JSON 字段或未知 `code` 返回 `400 { error, code: 'invalid_alert_code' }`。成功返回 `200 { acknowledgedAt, alerts }`。 |

仅省略请求体或发送 `{}` 时确认全部类别。含未知字段的请求返回 `400`，JSON 解析器跳过的非空请求体返回 `415`。这两种错误均保留全部告警和原有的 `acknowledgedAt`。

### 3. `DaemonStatus` 接入

- `DaemonStatusIssue['code']` 新增上述 4 个告警编码。
- `pushRuntimeIssues`（覆盖 `detail=health`、`detail=summary`、`detail=full` 以及 Daemon Inbox）追加 `getOAuthSecurityIssues?.() ?? []`。
- 冷启动阶段的 bootstrap `/daemon/status` 同样追加 `remoteOAuth?.alertMonitor.toDaemonIssues()`，保证冷启动窗口内的扫描/被拒也可被观测。
- 未配置 `remoteOAuth` 时不产出任何 OAuth 告警。
- 启用 OAuth 后，运行态的摘要和完整报告包含 `security.canAcknowledgeOAuthAlerts`。所有监听器均报告相同的告警，只有主监听器支持确认操作。

### 4. 结构化 `daemonLog` 覆盖

- 主监听器的 HTTP/WS 拒绝次数在 15 分钟内达到 20 次时，运行时记录一条包含 `count` 和 `windowMs` 的 `oauth.probe_spike` 警告。超过阈值后继续发生的拒绝不会重复写入该警告。
- 不可信的回调错误参数与抛出提供商错误信息在插值进 `daemonLog.warn` 消息前，先复用包内共享的 `sanitizeForStderr` 字符集（C0/C1/DEL 及 Unicode 行分隔符、零宽字符与 bidi 控制符），折叠为单个空格并做长度截断，防止伪造额外日志行；被拒身份详情仅保留在宿主机日志中（见非目标）。
- `registerRemoteOAuthPreAuthRoutes` 记录：
  - `oauth.login.succeeded`（`info`）：`providerId`、`providerType`、`sessionId`、`subject`。
  - `oauth.login.cancelled`（`info`）：`providerId`、`providerType`、`code: 'access_denied'`。
  - `oauth.login.failed`（`warn`）：`providerId`（仅有效/截断值）、`providerType`、`code`、`reason`。
- `registerRemoteOAuthSessionRoutes`（新增可选 `daemonLog` 参数）记录：
  - `oauth.session.logout`（`info`）：`sessionId`、`providerId`。
  - `oauth.session.revoked`（`info`）：`sessionId`、`actor`、`selfRevoke`。
  - `oauth.sessions.revoked_all`（`info`）：`revoked`、`includeCurrent`、`actor`。
  - `oauth.alerts.acknowledged`（`info`）：`scope`、`actor`、`acknowledgedAt`。
- `RemoteOAuthSessionStore` 的淘汰与撤销断连失败回调分别记为 `oauth.session.evicted`（`warn`）和 `oauth.session.revoke_disconnect_failed`（`warn`）。

### 5. Web Shell 界面集成

- **正常态零占位**：不新增导航入口、Tab 或常驻横条。
- **`DaemonStatusDialog`**：
  - 将 4 个 OAuth 告警编码加入 `SUMMARY_REDERIVED_ISSUE_CODES`，确保轮询摘要能够干净地更新或清空告警。
  - 在 `daemon-issue-navigation.ts` 中将 4 个编码统一映射到 `{ tab: 'diagnostics', section: 'logs' }`（复用既有 `daemon.issue.action.logs`），点击直达日志诊断区查看日志路径与健康态。
  - 当前连接支持确认时，行内「确认」按钮调用 `POST /auth/oauth/alerts/ack` 传入 `{ code: issue.code }` 并刷新状态。次级连接保留日志入口，并提示用户通过主连接确认。
  - 在 Overview 页给 `<OAuthSessionCard showAlerts={false} />` 关闭重复告警条，避免与顶部全局 Issues 卡片同屏重复。
- **`OAuthSessionCard`**：
  - 在每条活跃会话中补充展示 `createdAt`（`oauthSession.signedInAt`）与 `lastSeenAt`（`oauthSession.lastSeenAt`）。
  - 仅在 `showAlerts !== false`（如 `Settings -> Connections`）且存在未确认告警时，于卡片顶部渲染紧凑警告区，逐条展示全部活跃告警文案（自然换行，不依赖 hover `title` 截断）并提供「确认」按钮；无异常时零 DOM。
  - 按钮逐个确认当前展示的告警编码，全部请求完成且至少有一个成功后刷新一次快照。卡片加载后新出现的其他类别告警仍会显示。若刷新暂时失败，用户可以只重试确认失败的类别。
- **导出体积预算**：所有新增多语言文案均写入 `oauth-session-messages.ts` 覆盖全部 6 种语言（`en`、`ja`、`zh-CN`、`zh-TW`、`ru`、`ar`），该模块已在 `TRANSCRIPT_STUBS` 中配对，对 HTML 导出体积净增 **0 字节**。

## 约束与风险

- **告警状态位于内存，Daemon 重启后重置**：按设计告警计数器仅服务当前运行周期，跨重启的完整审计以宿主机 `daemonLog` 为准；告警文案会明确指引查阅 daemon 日志。
- **阈值平衡**：正常登录时误刷回调页或旧标签页重连可能产生少量 401 或单次 `invalid_state`。15 分钟窗口内 5 次 / 20 次的阈值可在屏蔽日常偶发噪声的同时及时捕获扫描突发。
- **不反射未受控外部输入**：未知 provider 路径片段及查询参数绝不拼入告警文案。

## 验证计划与验收标准

验证确认操作会保留尚未展示的其他类别告警，非法输入不会改变快照，次级连接仅提供日志跳转，且一轮 WebSocket 拒绝突发只在 daemon 日志中产生一条阈值告警。

1. `OAuthAlertMonitor` 单元测试：验证四类告警阈值、滑窗自然过期、512 上限洪泛有界性与干净衰减、单条与全部确认消警、确认后新事件重触发以及零陌生人 PII。
2. `packages/serve` 集成单测：验证 `remote-oauth` 路由与结构化 `daemonLog`、`session-store` 淘汰与断连失败回调、`bearerAuth` 与 WS 升级仅转发主监听拒绝、`POST /auth/oauth/alerts/ack` 鉴权/CSRF/监听边界/参数校验，以及 `/daemon/status`（含 `detail=health` 与 bootstrap）透出。
3. Web Shell 单元测试：验证 `daemon-issue-navigation`、`OAuthSessionCard`（6 语键校验、`createdAt`/`lastSeenAt` 展示、无异常零占位、有异常紧凑条与确认、`showAlerts={false}` 不渲染）和 `DaemonStatusDialog`（展示告警、跳转日志诊断、行内单条确认消警）。
4. 全量构建（`npm run build`）、类型检查（`npm run typecheck`）、Lint，以及本地隔离 `qwen serve` + fake OAuth 端到端实测：正常无告警基线 → 触发 `not_authorized` / `provider_error` / 扫描突发 → 验证 `/daemon/status?detail=health` 告警与 `daemonLog` 结构化日志 → 调用 `POST /auth/oauth/alerts/ack` 消警 → 再次触发确认可重新告警。
