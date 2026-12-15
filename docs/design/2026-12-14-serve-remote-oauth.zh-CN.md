# `qwen serve` 内置第三方 OAuth 登录设计

> 语言：[English](2026-12-14-serve-remote-oauth.md) | **中文**

## 问题背景

当前远程 `qwen serve` 部署依赖静态 Bearer Token（`QWEN_SERVER_TOKEN` / `--token`，以及每设备配对 token），浏览器将 token 存在 `sessionStorage` 中，并通过 `Authorization` 请求头或 `Sec-WebSocket-Protocol` 子协议发送。在通过手机或桌面浏览器长期访问远端 Daemon 的场景下，静态 Bearer Token 存在三类结构性风险：

1. **长期静态密钥泄露风险**：token 一旦通过日志、截图、剪贴板或代理泄露便长期有效，缺乏外部 MFA / Passkey 保护。
2. **前端脚本可读凭据**：存放在 `sessionStorage` 中的 token 对同源脚本执行和恶意浏览器插件可见。
3. **缺少基于身份的会话生命周期**：运维者希望在手机端无需手动复制静态 token，并获得由身份提供商背书的短期、按设备可吊销会话。

## 目标与非目标

### 目标

- 为 `qwen serve` 内置第三方 OAuth 2.0 登录支持：
  - **GitHub OAuth**（Authorization Code + PKCE S256，校验不可变数字用户 ID 或可选 login 白名单）。
  - **标准 OIDC**（Discovery + Authorization Code + PKCE S256 + `nonce` + 基于 JWKS 的非对称 ID Token 验签，统一兼容 Google、飞书、钉钉、Authentik、Keycloak、Authing 等标准 IdP）。
- 签发短期、可撤销的 **`HttpOnly; SameSite=Lax`** 浏览器 Session Cookie（HTTPS 下使用 `__Host-qwen_session`，本地 loopback HTTP 开发/测试下使用 `qwen_session`），服务端仅保存 SHA-256 哈希后的会话记录。
- 默认保留 Bearer Token 通道（`allowBearer: true`）以兼容 CLI、SDK 和 Channel Worker；同时支持显式设为 `allowBearer: false` 禁用主监听的静态 Bearer 认证。
- 提供完整的 Web Shell 端到端体验：`StandaloneAuth` 展示第三方登录按钮、按 `allowBearer` 折叠或隐藏 Bearer 表单、本地化错误展示，以及已登录后的会话管理卡片（`OAuthSessionCard`）支持退出登录与远端吊销其他设备会话。
- **零新增第三方 npm 依赖**（完全使用 Node.js 内置 `fetch` 与 `node:crypto`）。

### 非目标

- 不直接内置非标准消费级私有 OAuth 协议（微信开放平台网站应用、支付宝、微博等；这类平台存在企业主体资质、ICP 备案与私有签名限制）。如需国内扫码登录，可通过标准 OIDC（飞书、钉钉或 Casdoor/Authing 等聚合 IdP）接入。
- 不实现多租户 RBAC 或多 OS 用户隔离。`qwen serve` 仍是单操作员 Daemon，命中白名单的身份均获得该 Daemon 的操作员权限。
- 不开放跨站带凭据 CORS（`Access-Control-Allow-Credentials`）。OAuth Cookie 严格限定同源使用，从根源杜绝跨站凭据泄露。

## 架构与安全模型

### 1. 配置入口与操作员专属信任边界

OAuth 配置位于操作员级 settings 作用域（`user`、`system`、`system-defaults`）的 `serve.oauth` 字段，也支持通过 `--oauth-config <path>` 或环境变量 `QWEN_SERVE_OAUTH_CONFIG` 加载独立 JSON 文件（优先级：CLI 参数 > 环境变量 > settings）。

- `serve.oauth` 纳入 `WORKSPACE_RESTRICTED_SETTINGS` 与 `fast-path-settings.ts` 的 `ignoredWorkspaceKeys`。代码仓库内的 `.qwen/settings.json` 绝对无法开启 OAuth、替换 `issuer` 或篡改身份白名单。
- 推荐通过 `clientSecretEnv` 引用启动环境变量，避免明文密钥落盘；同时兼容独立 `0600` 配置文件中的 `clientSecret`。

#### 启动期 Fail-Closed 校验

当启用 OAuth（`enabled: true`）时，以下任一不变量不满足即直接拒绝启动：

1. `publicOrigin` 必须是规范的精确 Origin（`scheme://host[:port]`，无 path/query/hash/userinfo）。任何非 loopback 的 `publicOrigin` **必须使用 `https:`**。OAuth 回调地址 `redirect_uri` 永远从 `publicOrigin` 派生，绝不从请求 `Host` 或代理转发头动态拼接。
2. 至少配置一个合法 Provider（`github` 或 `oidc`），具备唯一的 slug `id`、`clientId` 和已解析的非空 `clientSecret`。
3. **必须配置显式授权白名单**（认证 AuthN ≠ 授权 AuthZ）：
   - GitHub Provider 必须配置非空的 `allowedSubjects`（不可变数字用户 ID）和/或 `allowedLogins`。
   - OIDC Provider 必须配置非空的 `allowedSubjects`（`sub`）和/或 `allowedEmails`。按邮箱匹配时**严格要求 `email_verified === true`**。
   - 任意 Provider 白名单为空时启动直接失败。
4. OIDC `issuer` 必须为 `https:`（仅 loopback 开发/测试允许 `http:`）。
5. 会话有效期边界：`sessionTtlSeconds`（`300..2592000`，默认 `86400`）、`sessionIdleTtlSeconds`（`300..sessionTtlSeconds`，默认 `28800`）、`maxSessions`（`1..256`，默认 `32`）。

### 2. 协议与密码学校验

- **登录事务绑定（防登录 CSRF / Login Fixation）**：
  - `GET /auth/oauth/login/:providerId` 生成 256-bit 随机 `state`、PKCE `code_verifier`（S256）及 OIDC `nonce`，保存在有界内存表（上限 64 条，10 分钟 TTL）。
  - 同步种下短 TTL 绑定 Cookie（HTTPS 下为 `__Host-qwen_oauth_tx`，loopback HTTP 下为 `qwen_oauth_tx`；`HttpOnly; SameSite=Lax; Path=/`）。
  - `GET /auth/oauth/callback/:providerId` 校验回调 `state` 与绑定 Cookie 摘要一致，单次消费即删除事务，并立即清除绑定 Cookie。
  - 可选 `returnTo` 严格校验为安全同站相对路径（`/[^/\\]...`），非法值回退到 `/`。
- **GitHub OAuth**：
  - 向 `${webBaseUrl}/login/oauth/access_token` 提交 `code` 与 `code_verifier` 换取 token，再请求 `${apiBaseUrl}/user`。
  - 提取不可变数字 ID `String(user.id)` 与 `user.login`，匹配白名单，不持久化上游 access token。
- **标准 OIDC**：
  - 拉取 `${issuer}/.well-known/openid-configuration`（10s 超时、1 MiB 响应上限，校验 `discovery.issuer === normalizedIssuer` 防 issuer 混用攻击）。
  - 在 `token_endpoint` 使用 `code` + `code_verifier` 兑换 token。
  - 通过 `node:crypto` 使用 `jwks_uri` 公钥验证 `id_token` 签名（拒绝 `alg: "none"` 及对称 `HS*`，仅接受非对称 `RS*`/`PS*`/`ES*`/`EdDSA`；遇到未知 `kid` 自动刷新一次 JWKS）。
  - 严格校验 `iss`、`aud`（多受众时校验 `azp`）、`exp`/`nbf`（±60s 时钟偏移）、`nonce` 与非空 `sub`。
  - 仅在配置了 `allowedEmails`、`email_verified` 未显式为 `false` 且 `id_token` 至少缺少 `email`/`email_verified` 之一时回退调用 `userinfo_endpoint`（要求 `userinfo.sub === idToken.sub` 且 `email_verified === true`）。

### 3. 会话存储与 Cookie 生命周期

- 每次成功登录生成 256-bit 加密随机不透明 Cookie 值。服务端仅保存 SHA-256 摘要（`sessionHash`）、可公开吊销的短 `id`（`sha256(token).slice(0, 16)`）、身份元数据（`providerId`、`providerType`、`subject`、`displayName`）、时间戳（`createdAt`、`lastSeenAt`、`expiresAt`、`idleExpiresAt`）与净化后的设备摘要。
- 会话以 `0600` 权限原子落盘到 `$RUNTIME_DIR/daemon/oauth-sessions.json`（仅存哈希，绝不存明文 Cookie），使 Daemon 重启后手机无需每次重登，且即便哈希文件被读取也无法反推 Cookie。文件记录 `publicOrigin` 与各 Provider 身份/白名单配置的指纹；指纹与当前配置不匹配时忽略该文件，因此白名单变更、Provider/Client 配置变更或共享运行时目录的其他 Daemon 都无法复用这些会话。滑动续期落盘按 60 秒节流。
- 超过 `maxSessions` 时淘汰最久未活跃会话（LRU）。

### 4. 路由归属分类与中间件集成

所有新增路由均为 **process-global**，且仅对 **`primary` 监听** 生效（绝不穿透到 `local-control` 或 `remote-access` 二级监听）：

| 路由                                   | 鉴权阶段               | 作用域 / 归属            | 职责                                                                                                                           |
| -------------------------------------- | ---------------------- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| `GET /auth/oauth/config`               | Pre-auth               | Process-global (primary) | 公开元数据 `{ enabled, allowBearer, providers: [{ id, type, label }] }`（`Cache-Control: no-store`），不暴露任何密钥或白名单。 |
| `GET /auth/oauth/login/:providerId`    | Pre-auth               | Process-global (primary) | 发起授权跳转，写入事务绑定 Cookie，302 到 IdP。                                                                                |
| `GET /auth/oauth/callback/:providerId` | Pre-auth               | Process-global (primary) | 校验 state/tx/code/身份/白名单，写入会话 Cookie，302 回 `returnTo` 或 `/?oauth_error=<code>`。                                 |
| `GET /auth/oauth/session`              | Authenticated          | Process-global (primary) | 返回当前认证方式、当前 OAuth 会话摘要与活跃会话列表（不含 Cookie 明文）。                                                      |
| `POST /auth/oauth/logout`              | Authenticated          | Process-global (primary) | 撤销当前 OAuth 会话（如通过 Cookie 认证）并清除 Cookie（`204`）。                                                              |
| `DELETE /auth/oauth/sessions/:id`      | Authenticated (strict) | Process-global (primary) | 按公开 `id` 吊销指定浏览器会话。                                                                                               |
| `POST /auth/oauth/sessions/revoke-all` | Authenticated (strict) | Process-global (primary) | 吊销其他全部（或传 `includeCurrent: true` 吊销全部）浏览器会话。                                                               |

#### 门禁与 CSRF / CSWSH 不变量

1. **`CredentialStore` 与 `bearerAuth`（`packages/cli/src/serve/auth.ts`）**：
   - 启用远程 OAuth 时，`credentials.isOpen(primary)` 恒为 `false`。
   - 携带 `Authorization` 头的请求严格按 Bearer 路径校验（受 `allowBearer` 约束），不会静默回退到 Cookie。
   - `primary` 监听上未带 `Authorization` 头的请求通过 `credentials.verifyBrowserSession(req.headers.cookie, listener)` 校验 OAuth Cookie。
   - **Cookie CSRF 守卫**：凡通过 Cookie 鉴权的非安全方法（`POST`、`PUT`、`PATCH`、`DELETE`），必须满足 `Origin` 与直连同源或 `publicOrigin` 精确一致（缺少 `Origin` 时要求 `Sec-Fetch-Site: same-origin`）。任何跨站请求（即便其 Origin 在 `--allow-origin` 中）一律返回 `403`。
   - 合法 OAuth Cookie 请求标记 `AUTHENTICATED_REQUEST = true`，无缝兼容现有 `requestHasOperatorAuthority` 与 `mutationGate({ strict: true })`。
   - 当 `allowBearer` 为 `false` 时不挂载 Web Shell 配对邀请与兑换路由，避免签发主监听必然拒绝的设备凭据；`/web-shell/devices` 列表与撤销路由保持挂载并接受 OAuth Cookie 会话。
2. **同源中间件（`packages/cli/src/serve/server/self-origin.ts`）**：
   - `installRemoteSelfOriginMiddleware` 扩展支持 `credentials` 与 `trustedBrowserOrigin`（`publicOrigin`），保证浏览器在 TLS 终止反代或直连 HTTPS 下发起同源写操作能通过 CORS 墙，同时将已校验的原始 `Origin` 透传给 Cookie CSRF 守卫。
3. **WebSocket 升级（`packages/cli/src/serve/acp-http/index.ts`）**：
   - Origin 放行列表增加精确匹配 `Origin === publicOrigin`。
   - `primary` 监听上未携带 bearer 子协议/请求头的升级请求，仅在**存在且已通过同源检查的 `Origin` 请求头**时校验 OAuth Session Cookie（严防 CSWSH）。
4. **冷启动 Bootstrap（`packages/cli/src/serve/run-qwen-serve.ts`）**：
   - `createDelegatingServeApp` 将 `/auth/oauth/config`、`/auth/oauth/login/*`、`/auth/oauth/callback/*` 纳入 pre-auth 放行，并在 `bootstrapApp` 与 `runtimeApp` 间共享同一套 OAuth 会话验证器。
   - Bootstrap 阶段的 OAuth 登录/回调路由在启用限流时同样挂载配置的限流器，避免 runtime app 就绪前登录发起请求冲击。
   - 可恢复的 runtime 启动失败后，`bootstrapApp` 继续作为回退服务，其预鉴权限流器保持生效；该限流器只在服务器最终关闭时销毁，runtime app 的限流器仍在单次 runtime teardown 时销毁。

### 5. Web Shell 端到端集成

- **`StandaloneAuth.tsx`**：
  - 同源目标下请求 `GET /auth/oauth/config`，并在挂载时解析并擦除 URL 上的 `?oauth_error=<code>`。
  - 启用 OAuth 时，将第三方登录按钮（“使用 <Label> 登录”）作为主操作展示，点击后执行顶层导航至 `/auth/oauth/login/<id>?returnTo=...`。
  - 当 `allowBearer: true` 时，通过可展开开关保留“使用 Bearer Token 连接”次级入口；当 `allowBearer: false` 时在同源 OAuth 界面隐藏 Bearer 输入框。
  - 完整覆盖 Web Shell 全部 5 种语言（`en`、`zh-CN`、`zh-TW`、`ru`、`ar`）。
  - `/auth/oauth/config` 瞬态失败（`429`/`5xx`/网络错误）会清除请求闩锁，使下一次门禁探测可重试；确定性结果（未启用/无 Provider）保持闩锁。
- **`OAuthSessionCard.tsx`（挂载于 `DaemonStatusDialog.tsx`）**：
  - 请求 `GET /auth/oauth/session`；未启用 OAuth 时完全不渲染，对既有部署零视觉干扰。
  - 快照加载按请求代际排序，较慢的旧响应不会覆盖较新的操作后刷新结果。
  - 展示已登录身份、活跃浏览器会话列表，提供单条吊销、“退出其他设备”和“退出登录”（调用 `POST /auth/oauth/logout` 并重载返回登录门禁）。
  - 全部新增文案补齐 5 套语言翻译目录（`en`、`zh-CN`、`zh-TW`、`ru`、`ar`）。

## 验收标准

1. 未配置合法非 loopback HTTPS `publicOrigin`、缺少 Provider、缺少 `clientSecret` 或白名单为空时，启动 fail-closed 报错拒绝。
2. 仓库 `.qwen/settings.json` 中的 `serve.oauth` 被严格忽略并记入 `ignoredWorkspaceKeys`。
3. 完整 GitHub OAuth 流程（PKCE + state + tx Cookie + 数字 ID 白名单）与完整 OIDC 流程（Discovery + PKCE + nonce + RS256 JWKS 验签 + `sub`/`email_verified` 白名单）均可签发 `HttpOnly` Cookie，并在无 Bearer Token 情况下打通 REST、SSE 与 WebSocket 升级。
4. 未授权主体、未验证的 OIDC 邮箱、state/tx Cookie 不匹配、重放 `code`、伪造/无签名 JWT、跨站 Cookie 写请求（CSRF）以及跨站 Cookie WebSocket 升级（CSWSH）均被拒绝。
5. `allowBearer: false` 在主监听拒绝静态 Bearer Token 同时保持 OAuth Cookie 正常工作；`allowBearer: true` 二者并存。
6. 登出与远端会话吊销立即令对应 Cookie 在后续 REST/WS 请求失效；持久化会话哈希在 Daemon 重启后保持登录态且绝不泄露明文 Cookie。
7. Web Shell 在全部 5 种语言下正确展示 OAuth 登录按钮、处理 `?oauth_error=`、遵守 `allowBearer`，并在登录后支持会话查看与登出。
8. 通过真实隔离 `qwen serve` 进程 + 本地伪造 GitHub 与 OIDC JWKS 服务端完成端到端真实验证。
