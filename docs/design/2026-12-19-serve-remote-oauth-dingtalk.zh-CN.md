# `qwen serve` 内置钉钉 OAuth 2.0 登录设计

> 语言：[English](2026-12-19-serve-remote-oauth-dingtalk.md) | **中文**
>
> 状态：已实现 — 方案 B 已由 #21517（`eacfefb029c2`，2026-12-20）与跟进 #21546（`050559097cea`，2026-12-21）合入 `main`；现状基线盘点基于 `5e03aefe1085`（2026-12-19）
>
> 关联设计：[`qwen serve` 内置第三方 OAuth 登录设计](2026-12-14-serve-remote-oauth.zh-CN.md)

## 问题背景

`qwen serve` 已支持 `github` 与标准 `oidc` 两种内置远程浏览器 OAuth 登录（见 [2026-12-14-serve-remote-oauth.zh-CN.md](2026-12-14-serve-remote-oauth.zh-CN.md)）。尽管初版设计文档曾把钉钉列在 OIDC 示例中，但钉钉开放平台原生的网页扫码 / OAuth 2.0 登录**并非标准 OIDC**：

1. 不提供 `/.well-known/openid-configuration` discovery 文档，也不返回 `id_token` JWT 或 JWKS 端点。
2. 钉钉开放平台公开 OAuth 2.0 文档不支持 PKCE（`code_challenge` / `code_verifier`）。
3. 授权回调通过 `authCode`（部分流程亦传 `code`）返回授权码，用户拒绝授权时可能返回 `error=deny`。
4. 换取用户令牌采用 JSON `POST` 请求 `/v1.0/oauth2/userAccessToken`，使用驼峰字段名（`clientId`、`clientSecret`、`code`、`grantType`），而非标准 `application/x-www-form-urlencoded`。
5. 拉取用户信息调用 `GET /v1.0/contact/users/me`，令牌通过自定义请求头 `x-acs-dingtalk-access-token` 传递，而非 `Authorization: Bearer`。
6. 返回的 `email` 字段不含 `email_verified` 校验状态，若将其用作邮箱白名单会破坏既有 `email_verified === true` 安全不变量。

因此，在阿里及企业内网等以钉钉为主要身份与移动端入口的环境中，运维者若不额外架设 OIDC 聚合网关（如 Casdoor、Authing 或 IDaaS），当前无法通过 `type: "oidc"` 直接接入钉钉原生登录。

## 现状与消费方盘点

基于 `5e03aefe1085` 核实（按文件路径与符号名指代，避免行号漂移）：

| 领域                   | 文件与符号                                                                                                                                                                                                                                                                                                         | 当前限制                                                                                                                         |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| Provider 类型定义      | `packages/cli/src/serve/remote-oauth/types.ts`（`RemoteOAuthProviderType`、`RemoteOAuthProviderInput`、`ResolvedRemoteOAuthProvider`）                                                                                                                                                                             | 仅允许 `'github' \| 'oidc'`。                                                                                                    |
| 配置校验               | `packages/cli/src/serve/remote-oauth/config.ts`（`resolveProvider`）                                                                                                                                                                                                                                               | 拒绝 `'github'` 和 `'oidc'` 之外的任何 `type`。                                                                                  |
| 上游协议客户端         | `packages/cli/src/serve/remote-oauth/providers.ts`（`RemoteOAuthProviderClient.buildAuthorizationUrl`、`RemoteOAuthProviderClient.exchangeCodeAndVerify`）                                                                                                                                                         | 仅分发 `'github'` 与 `'oidc'`；两者均发送 PKCE `code_challenge`。                                                                |
| 路由与配置指纹         | `packages/cli/src/serve/remote-oauth/routes.ts`（`computeOAuthConfigFingerprint`、`registerRemoteOAuthPreAuthRoutes`）                                                                                                                                                                                             | 配置指纹仅覆盖 `'github'` 与 `'oidc'`；回调仅读 `req.query['code']`，仅将 `error === 'access_denied'` 映射为拒绝授权。           |
| 会话持久化恢复         | `packages/cli/src/serve/remote-oauth/session-store.ts`（`RemoteOAuthSessionStore.#loadFromDisk`）                                                                                                                                                                                                                  | 硬编码 `entry.providerType !== 'github' && entry.providerType !== 'oidc'`，Daemon 重启时会静默丢弃新类型 Provider 的持久化会话。 |
| 模块导出               | `packages/cli/src/serve/remote-oauth/index.ts`                                                                                                                                                                                                                                                                     | 仅导出 GitHub 默认基础 URL 及 GitHub/OIDC 解析类型。                                                                             |
| Web Shell 登录门禁     | `packages/web-shell/client/components/StandaloneAuth.tsx`（`PublicOAuthProvider`、`/auth/oauth/config` 过滤逻辑）                                                                                                                                                                                                  | 硬编码 `p.type === 'github' \|\| p.type === 'oidc'`，会静默过滤掉新类型 Provider 的登录按钮。                                    |
| Web Shell 401 重登横幅 | `packages/web-shell/client/components/DaemonConnectionBanner.tsx`（`BannerOAuthProvider`、`/auth/oauth/config` 过滤逻辑）                                                                                                                                                                                          | 硬编码 `'github' \|\| 'oidc'`，钉钉会话过期或被吊销时会错误退回 Bearer 提示。                                                    |
| Web Shell 会话卡片     | `packages/web-shell/client/components/OAuthSessionCard.tsx`（`OAuthSessionItem.providerType`）                                                                                                                                                                                                                     | 将 `providerType` 类型收窄为 `'github' \| 'oidc'`。                                                                              |
| Schema、CLI 帮助与文档 | `packages/settings/src/config/serve-oauth-settings-schema.ts`、`packages/vscode-ide-companion/schemas/settings.schema.json`、`packages/cli/src/commands/serve.ts`、`packages/cli/src/serve/types.ts`、`docs/users/qwen-serve-security*.md`、`docs/users/qwen-serve-config*.md`、`docs/users/qwen-serve-remote*.md` | 描述中仅列出 GitHub / OIDC。                                                                                                     |

## 目标与非目标

### 目标

- 为 `qwen serve` 远程 OAuth 新增原生 `type: "dingtalk"` 支持，对接钉钉开放平台 OAuth 2.0（`https://login.dingtalk.com/oauth2/auth`、`POST https://api.dingtalk.com/v1.0/oauth2/userAccessToken`、`GET https://api.dingtalk.com/v1.0/contact/users/me`）。
- 完整保留既有远程 OAuth 安全不变量：操作员专属配置边界、启动期 fail-closed 校验、强制显式用户白名单（`allowedSubjects` 匹配不可变 `unionId`）、`HttpOnly; SameSite=Lax` 会话 Cookie、`state` + 事务绑定 Cookie 防登录 CSRF、同源写请求 CSRF 与 WS CSWSH 防护、会话吊销主动断开活跃 WS/SSE、出站代理兼容，以及零新增 npm 依赖。
- 支持可选组织级二次约束 `allowedCorpIds`（在 `allowedSubjects` 之上按严格 AND 语义生效）与可选登录页组织提示参数 `corpId`。
- 解除 Web Shell 前端限制（`StandaloneAuth`、`DaemonConnectionBanner`、`OAuthSessionCard`），合并重复的 Provider 解析逻辑，使钉钉（及后续新增后端 Provider）都能完整展示与重登，不再因前端白名单遗漏而静默消失。
- 留出克制且最小的扩展接缝（`isRemoteOAuthProviderType`、`extractCallbackCode`、`mapCallbackError`），方便后续如需接入企业微信、微信开放平台、支付宝、微博等非 OIDC 平台时直接复用，不引入投机性的重型插件框架。

### 非目标

- 本次不实现微信、支付宝、微博或企业私有 SSO（如 BUC）；如需接入，后续单独评估并立项设计。
- 不支持仅配置 `allowedCorpIds` 而不配置 `allowedSubjects` 来放行整个企业所有成员。`qwen serve` 仍是单操作员 Daemon，命中授权的任意身份均获得完整主机操作员权限。
- 不支持按钉钉邮箱、手机号或昵称做授权白名单（对 `type: "dingtalk"` 显式拒绝 `allowedEmails` / `allowedLogins`）。
- 不实现钉钉客户端内 JSAPI 静默免登（`dd.runtime.permission.requestAuthCode`），也不涉及钉钉消息渠道机器人（`packages/channels/dingtalk`）。
- 不在 `managed-local` 融合前门、`local-control` 或 `remote-access` 二级监听器上启用远程 OAuth。

## 方案设计

### 1. 配置模型与启动期 Fail-Closed 校验

在 `packages/cli/src/serve/remote-oauth/types.ts` 中扩展 `RemoteOAuthProviderType`：

```ts
export const REMOTE_OAUTH_PROVIDER_TYPES = [
  'github',
  'oidc',
  'dingtalk',
] as const;

export type RemoteOAuthProviderType =
  (typeof REMOTE_OAUTH_PROVIDER_TYPES)[number];
```

新增 `isRemoteOAuthProviderType(value: unknown): value is RemoteOAuthProviderType`，由 `config.ts` 与 `session-store.ts`（`#loadFromDisk`）共享，防止磁盘会话恢复与配置解析之间的枚举漂移。

新增 `ResolvedDingTalkOAuthProvider`，并在 `RemoteOAuthProviderInput` 中补充可选字段：

```json
{
  "enabled": true,
  "publicOrigin": "https://daemon.example.com",
  "allowBearer": true,
  "providers": [
    {
      "id": "dingtalk",
      "type": "dingtalk",
      "label": "DingTalk",
      "clientId": "dingxxxxxxxx",
      "clientSecretEnv": "QWEN_SERVE_DINGTALK_CLIENT_SECRET",
      "allowedSubjects": ["unionId_xxxxxxxx"],
      "allowedCorpIds": ["ding9f50xxxx"],
      "corpId": "ding9f50xxxx"
    }
  ]
}
```

`packages/cli/src/serve/remote-oauth/config.ts`（`resolveProvider`）对 `input.type === 'dingtalk'` 的校验规则如下：

1. `clientId` 与 `clientSecret` / `clientSecretEnv`：与 `github` 和 `oidc` 保持一致的 fail-closed 校验（非空、禁止 ASCII 控制字符；推荐 `clientSecretEnv`）。
2. `label`：默认 `'DingTalk'`（去首尾空白，上限 64 字符）。
3. `allowedSubjects`：**必填且非空**的字符串数组（去首尾空白，大小写敏感的钉钉 `unionId`）。即使配置了 `allowedCorpIds`，`allowedSubjects` 为空时启动仍直接失败。
4. **三种 Provider 之间的专属字段对称拒绝。** `rejectForeignProviderFields` 由单一 `PROVIDER_EXCLUSIVE_FIELDS` 表驱动（`issuer`/`allowedEmails` → `oidc`；`allowedLogins`/`webBaseUrl` → `github`；`apiBaseUrl` → `github`/`dingtalk`；`authBaseUrl`/`allowedCorpIds`/`corpId` → `dingtalk`），只要某字段出现在从不读取它的类型上（含空数组）即在启动期 fail-closed 报错。因此 `dingtalk` 拒绝 `allowedEmails`、`allowedLogins`、`issuer` 与 `webBaseUrl`；`github` 拒绝 `issuer` 与 `allowedEmails`；`oidc` 拒绝 `allowedLogins`、`webBaseUrl` 与 `apiBaseUrl`。钉钉专属提示保留 `email_verified` 的理由说明并指向 `allowedSubjects` / `authBaseUrl`。
5. `allowedCorpIds`：可选的非空字符串数组（在去空白前先校验禁止 ASCII 控制字符；大小写敏感的钉钉 `corpId`）。非空时作为 **AND** 约束：仅当 `unionId` 命中 `allowedSubjects` **且** `/v1.0/oauth2/userAccessToken` 返回的 `corpId` 命中 `allowedCorpIds` 时才允许登录。
6. `corpId`：可选的非空字符串（在去空白前先校验禁止 ASCII 控制字符），作为授权跳转查询参数预选钉钉登录页组织；仅用于前端引导，绝不替代 `allowedCorpIds` 服务端校验。当同时配置 `allowedCorpIds` 时，若 `corpId` 不属于 `allowedCorpIds`，启动期直接 fail-closed 报错（避免自相矛盾的配置导致全员登录被拒）。对称地，`github` 与 `oidc` Provider 若传入钉钉专属字段（含空数组在内的 `allowedCorpIds`、`corpId`、`authBaseUrl`）也会在启动期 fail-closed 报错。
7. `authBaseUrl` 与 `apiBaseUrl`：可选基础地址，均通过共享的 `parseOptionalBaseUrl`（`parseBaseUrlStrict`；非 loopback 主机强制 `https://`；禁止凭据、查询参数与片段；去除末尾斜杠）校验。默认值：
   - `DEFAULT_DINGTALK_AUTH_BASE_URL = 'https://login.dingtalk.com'`
   - `DEFAULT_DINGTALK_API_BASE_URL = 'https://api.dingtalk.com'`
8. `scopes`：可选字符串数组（在去空白或按空格拆分前先对原始项校验 ASCII 控制字符），归一化规则：
   - 默认 `['openid']`。
   - 始终确保包含 `'openid'`（缺失时前置补齐，与 OIDC 行为一致）。
   - 当 `allowedCorpIds.size > 0` 时，自动确保包含 `'corpid'`，使 `/v1.0/oauth2/userAccessToken` 返回 `corpId`。

### 2. 协议流程

以下协议字段已对照钉钉开放平台 OAuth 2.0 文档端点及生产级开源实现（`logto-io/logto` `connector-dingtalk-web`、`casdoor/casdoor` `idp/dingtalk.go`、`justauth/JustAuth` `AuthDingTalkV2Request`）交叉核实；上线前仍需通过真实钉钉企业内部应用完成一次实测确认（见验证计划）。

#### 步骤 1：发起授权跳转（`GET /auth/oauth/login/:providerId`）

- 复用 `sessionStore.createTransaction(provider.id, returnTo)` 生成 256-bit 随机 `state`，并与单次消费的 `HttpOnly; SameSite=Lax` 事务绑定 Cookie（HTTPS 下为 `__Host-qwen_oauth_tx`，loopback HTTP 下为 `qwen_oauth_tx`）绑定。
- `RemoteOAuthProviderClient.buildAuthorizationUrl` 通过 `URL.searchParams.set` 构造 `${provider.authBaseUrl}/oauth2/auth` 查询参数：
  - `response_type=code`
  - `client_id=<provider.clientId>`
  - `redirect_uri=<publicOrigin>/auth/oauth/callback/<encodeURIComponent(provider.id)>`
  - `scope=<provider.scopes.join(' ')>`
  - `state=<tx.state>`
  - `prompt=consent`
  - `corpId=<provider.corpId>`（仅在配置时附带）
- 不发送 `code_challenge`、`code_challenge_method` 与 `nonce`（钉钉开放平台未提供 PKCE 与 OIDC ID Token）。

#### 步骤 2：回调处理（`GET /auth/oauth/callback/:providerId`）

保持既有事务校验与单次消费逻辑不变（`consumeTransaction` + `clearTxCookie`），在 `packages/cli/src/serve/remote-oauth/routes.ts` 中新增两个按 Provider 分发的小辅助函数：

- `mapCallbackError(provider, rawError)`：将所有 Provider 的 `rawError === 'access_denied'` 及 `provider.type === 'dingtalk' && rawError === 'deny'` 映射为 `'access_denied'`；其他非空 `error` 一律映射为 `'provider_error'`。
- `extractCallbackCode(provider, query)`：返回 `{ ok: true; code }` 或 `{ ok: false; reason }`（回调路由在 `!ok` 时记录 `reason` 并 302 重定向到 `provider_error`）：
  - 对 `'github'` 与 `'oidc'`：校验单个 `query['code']` 并返回 `{ ok: true, code }`（重复 `code` 查询参数返回 `{ ok: false, reason }`）。
  - 对 `'dingtalk'`：校验单个 `query['authCode']` 与 `query['code']`。任一参数重复，或两者均非空且不相等时，返回 `{ ok: false, reason }`（防参数混淆）；否则返回 `{ ok: true, code }`（优先 `authCode`，无则回退 `code`）。

#### 步骤 3：令牌兑换与用户信息校验（`packages/cli/src/serve/remote-oauth/dingtalk.ts` 中的 `exchangeDingTalkCode`，由 `RemoteOAuthProviderClient.exchangeCodeAndVerify` 调用）

全部出站请求复用既有 `createOutboundFetch`（支持 `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY`）与 `#fetchJson`（10s 超时、1 MiB 响应上限、`redirect: 'error'`）：

1. **用授权码换取用户 Access Token**：
   - `POST ${provider.apiBaseUrl}/v1.0/oauth2/userAccessToken`
   - 请求头：`Accept: application/json`、`Content-Type: application/json`、`User-Agent: qwen-code-daemon`
   - JSON 请求体：
     ```json
     {
       "clientId": "<provider.clientId>",
       "clientSecret": "<provider.clientSecret>",
       "code": "<callbackCode>",
       "grantType": "authorization_code"
     }
     ```
   - 校验 `tokenPayload['accessToken']` 为非空字符串，否则抛出 `RemoteOAuthFlowError('provider_error', ...)`；绝不记录日志或持久化 `accessToken` 与 `refreshToken`。
2. **可选组织约束校验（`allowedCorpIds`）**：
   - 若 `provider.allowedCorpIds.size > 0`：要求 `typeof tokenPayload['corpId'] === 'string'` 且 `provider.allowedCorpIds.has(tokenPayload['corpId'].trim())`。缺失或未命中白名单时抛出 `RemoteOAuthFlowError('not_authorized', ...)`，并在服务端 `daemonLog.warn` 记录收到的 `corpId`（或 `<missing>`）。
3. **拉取用户身份**：
   - `GET ${provider.apiBaseUrl}/v1.0/contact/users/me`
   - 请求头：`Accept: application/json`、`x-acs-dingtalk-access-token: <accessToken>`、`User-Agent: qwen-code-daemon`
   - 提取 `unionId`（必填非空字符串，缺失则 `provider_error`）、`nick`（可选去空白字符串）与 `visitor`（可选布尔值）。
4. **白名单授权与访客拒绝**：
   - 若 `userPayload['visitor'] === true`，抛出 `RemoteOAuthFlowError('not_authorized', ...)`。
   - 若 `!provider.allowedSubjects.has(unionId)`，抛出 `RemoteOAuthFlowError('not_authorized', 'DingTalk user (unionId=...) is not in the allowlist for provider "..."')`。仅在服务端 `daemonLog.warn` 打印 `unionId`（浏览器侧仍只收到通用 `?oauth_error=not_authorized`），使运维者首次扫码时可直接从本机日志获取自己的 `unionId` 填入配置，而不向未鉴权浏览器泄露任何信息。
5. **返回已验证身份**：
   - 返回 `{ providerId: provider.id, providerType: 'dingtalk', subject: unionId, displayName: nick || unionId }`。
   - 不填充 `VerifiedOAuthIdentity.email`，因为钉钉未声明 `email_verified`。

### 3. 配置指纹与持久化会话恢复

- 在 `packages/cli/src/serve/remote-oauth/routes.ts` 的 `computeOAuthConfigFingerprint` 中补齐 `dingtalk` 分支，纳入 `clientId`、`authBaseUrl`、`apiBaseUrl`、排序后的 `scopes`、排序后的 `allowedSubjects` 与排序后的 `allowedCorpIds`（不包含展示字段 `label` 与纯前端提示 `corpId`）。更换 OAuth 应用 `clientId`、收紧 `allowedSubjects` / `allowedCorpIds`、变更 `scopes` 集合或变更端点后重启均自动失效旧磁盘会话；仅重排相同 `scopes` 顺序或修改 `corpId` 提示不失效会话。为从规范化前的旧版文件升级，`createRemoteOAuthRuntime` 还会按当前配置精确计算旧版规则指纹（未排序 `scopes` + `corpId`）并通过 `legacyConfigFingerprints` 传入；磁盘文件命中该精确旧指纹时，`RemoteOAuthSessionStore.#loadFromDisk` 会保留同文件内所有有效会话（含 GitHub 与 OIDC 会话），并在对外提供任何请求之前将文件原地迁移写回为新的规范指纹。
  - **升级边界（按设计精确匹配）**：旧版候选指纹由**当前**配置推导，因此只有「升级时不改动旧指纹覆盖的任何内容」才会触发迁移。若升级同时做了规范指纹有意忽略的编辑——重排同一 `scopes` 集合，或修改/移除纯前端提示 `corpId`——旧文件将同时不匹配两个候选指纹，于是**全部**同文件会话（含 GitHub 与 OIDC）都会失效、所有浏览器都需重新登录。想要零重登的运维者应先在配置不变的情况下升级、让存储写回规范指纹，之后再调整 scope 顺序或 `corpId` 等展示项。
- 在 `packages/cli/src/serve/remote-oauth/session-store.ts` 的 `RemoteOAuthSessionStore.#loadFromDisk` 中改用 `isRemoteOAuthProviderType(entry.providerType)`，替代手写的 `'github'` / `'oidc'` 判断。

### 4. 路由归属分类与安全边界

本设计**不新增任何 HTTP 路由**，全部复用既有 OAuth 端点并保持原有归属分类不变：

- **Process-global，仅限 `primary` 监听器**（在 `local-control` 与 `remote-access` 上返回 404 / 未启用）：
  - Pre-auth：`GET /auth/oauth/config`、`GET /auth/oauth/login/:providerId`、`GET /auth/oauth/callback/:providerId`
  - Authenticated：`GET /auth/oauth/session`、`POST /auth/oauth/logout`、`DELETE /auth/oauth/sessions/:id`、`POST /auth/oauth/sessions/revoke-all`
- 既有信任边界全部不变：仓库 `.qwen/settings.json` 忽略 `serve.oauth`；`managed-local` 融合前门拒绝 OAuth；Cookie CSRF、WS CSWSH、吊销主动断连活跃 WS/SSE 以及 Bootstrap 限流对钉钉会话同等生效。

### 5. Web Shell 端到端集成

`StandaloneAuth.tsx` 与 `DaemonConnectionBanner.tsx` 当前重复实现了 `/auth/oauth/config` 响应过滤，并硬编码拒绝 `'github'` 与 `'oidc'` 之外的 `provider.type`。两者在运行时均不按 `provider.type` 做协议分支：`StandaloneAuth` 按 Provider 渲染 `provider.label` 并使用 `provider.id` 跳转 `/auth/oauth/login/<provider.id>`，而 `DaemonConnectionBanner` 渲染单个通用的本地化重登按钮，仅在配置了单个 Provider 时通过 `provider.id` 直接跳转，多 Provider 时调用 `onReload()`。

- 在 `packages/web-shell/client/utils/oauth-login-url.ts` 中抽取共享辅助函数 `parsePublicOAuthProviders(raw: unknown): PublicOAuthProvider[]`（保持工具模块精简单一）。
- 校验每个条目具备合法 slug `id`（`/^[a-z0-9][a-z0-9_-]{0,31}$/`）、合法 slug `type`（`/^[a-z0-9][a-z0-9_-]{0,31}$/`）及非空字符串 `label`。
- 将 `PublicOAuthProvider.type` 与 `OAuthSessionItem.providerType` 类型更新为 `'github' | 'oidc' | 'dingtalk' | (string & {})`（见已拍板决策第 3 条）。
- 更新 `StandaloneAuth.tsx`、`DaemonConnectionBanner.tsx` 与 `OAuthSessionCard.tsx` 复用该共享类型与解析函数。

## 设计决策与权衡

| 决策项                         | 选择                                                                                                         | 理由与权衡                                                                                                                                    |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------- |
| 主体标识键                     | 仅使用 `unionId`（`allowedSubjects`）                                                                        | 同一开发者/企业下跨应用稳定，钉钉官方推荐 `unionId` 而非 `openId`；`email` 无 `email_verified` 标志，`nick`/`mobile` 可修改。                 |
| 组织白名单（`allowedCorpIds`） | 作为 `allowedSubjects` 之上的可选 AND 过滤条件                                                               | 坚守 `qwen serve` 单操作员威胁模型，同时允许企业运维者把登录限定在指定公司组织，防止个人钉钉组织账号混入。                                    |
| 钉钉不发 PKCE                  | 省略 `code_challenge`，依靠机密 `clientSecret` + `state` + `HttpOnly` 事务绑定 Cookie + HTTPS `publicOrigin` | 钉钉开放平台未公开支持 PKCE，发送未定义参数可能被上游拒绝或制造虚假安全感；服务端 `clientSecret` 与事务绑定 Cookie 可防登录注入与未授权换票。 |
| 回调参数兼容                   | `dingtalk` 同时接受 `authCode` 或 `code`，冲突对 fail-closed                                                 | 钉钉新版文档回调传 `authCode`，部分流程/集成传 `code`；两者同时存在且不等时直接拒绝，避免参数混淆歧义。                                       |
| `prompt=consent`               | 固定携带 `prompt=consent`                                                                                    | 与钉钉官方网页授权文档一致，确保签发主机操作员会话 Cookie 前经过用户显式确认。                                                                |
| Web Shell `type` 过滤          | 共享 slug 校验解析函数，替代各组件硬编码 `'github' \| 'oidc'`                                                | 消除重复代码，且后续再新增后端 Provider 类型时前端不会静默吞掉登录按钮。                                                                      |
| 扩展方式                       | 直接按 `provider.type` 分发 + 两个小路由辅助函数，不造通用插件框架                                           | 符合仓库「Simplicity First」原则：以最小代码解决钉钉诉求，同时为后续企业微信/微信/支付宝保留清晰接缝。                                        |

## 约束与风险

1. **公网/可解析 HTTPS 回调域名登记**：钉钉开放平台要求在应用后台登记精确的回调域名/地址（`<publicOrigin>/auth/oauth/callback/<providerId>`）。纯内网 IP 通常无法通过登记，运维者需要访问设备浏览器可达的 HTTPS 域名（含内网 DNS + 受信任 TLS 或反向代理）。
2. **接口权限前提**：调用 `GET /v1.0/contact/users/me` 需要在钉钉开发者后台为应用开通个人通讯录读取权限（`Contact.User.Read` /「通讯录个人信息读权限」）；未开通时接口返回 HTTP 403 -> `provider_error`，详细原因记入 `daemonLog.warn`。
3. **无非对称签名 ID Token**：与既有 GitHub Provider 相同，钉钉身份校验依赖与 `apiBaseUrl` 的直接 TLS 通信（`redirect: 'error'`，不跟随重定向），而非签名 JWT 验签。
4. **真实钉钉联调核验**：钉钉公开文档页为 SPA 动态渲染；上述字段拼写（`authCode` 与 `code`、`error=deny`、`scope=openid corpid` 下的 `corpId`）已对照开源生产连接器交叉核实，仍需在运维侧使用真实钉钉企业内部应用完成一次人工冒烟确认。

## 切片提案

本次工作自然拆分为两个小而清晰、可独立验证的切片（若偏好单 PR 闭环，亦可直接合并为单个端到端 PR——方案 B 实测生产代码改动约 +520 / 净 +410 行，覆盖 CLI、Web Shell、settings 与 VS Code schema）：

| 切片                                                 | 范围                                                                                                                                                                                                                                                                         | 主要文件                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | 依赖关系                                            | 验证方式                                                                                                                                                                                                    |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **S1：Web Shell OAuth Provider 解耦**                | 抽取共享 `parsePublicOAuthProviders` 解析函数；移除 `StandaloneAuth` 与 `DaemonConnectionBanner` 中硬编码的 `'github' \| 'oidc'` 运行时过滤；扩展 `OAuthSessionCard` 类型；补充 `dingtalk` 登录按钮、401 重登横幅与会话卡片单测。                                            | `packages/web-shell/client/utils/oauth-login-url.ts`、`packages/web-shell/client/components/StandaloneAuth.tsx`、`packages/web-shell/client/components/DaemonConnectionBanner.tsx`、`packages/web-shell/client/components/OAuthSessionCard.tsx` 及同目录 `.test.tsx`                                                                                                                                                                                                                                                            | 无（直接基于 `origin/main`）                        | 运行 Web Shell vitest 套件（`oauth-login-url.test.ts`、`StandaloneAuth.oauth.test.tsx`、`OAuthSessionCard.test.tsx`、`DaemonConnectionBanner.test.tsx`）+ `npm run build && npm run typecheck`              |
| **S2：`qwen serve` 内置 `dingtalk` Provider 与文档** | 新增 `'dingtalk'` Provider 类型、配置解析与 fail-closed 守卫、授权跳转与 JSON 换票 + `contact/users/me` 校验、回调 `authCode`/`code` 与 `deny` 映射、配置指纹与磁盘会话恢复、出站代理兼容、settings schema 与 CLI 帮助、双语用户文档、单测及真实隔离 `qwen serve` E2E 验证。 | `packages/cli/src/serve/remote-oauth/{types,config,dingtalk,providers,routes,session-store,index}.ts`、`packages/cli/src/serve/remote-oauth/dingtalk{,.validation,.field-symmetry}.test.ts`、`packages/cli/src/serve/remote-oauth/dingtalk.test-helpers.ts`、`packages/cli/src/commands/serve.ts`、`packages/cli/src/serve/types.ts`、`packages/settings/src/config/serve-oauth-settings-schema.ts`、`packages/vscode-ide-companion/schemas/settings.schema.json`、`docs/users/qwen-serve-{security,config,remote}{,.zh-CN}.md` | 代码层面独立于 S1；与 S1 合流后完成浏览器全链路登录 | `packages/cli/src/serve/remote-oauth/*.test.ts`、`process-env-guard.test.ts`、`run-qwen-serve.oauth-boot.test.ts`，以及真实隔离 `qwen serve` + 本地伪造钉钉服务 E2E rig（覆盖重启恢复、吊销断连与出站代理） |

### 交付形态选择

- **方案 A（两片并行 PR：S1 + S2）**：Web Shell 前端与 CLI 后端评审关注点分离，适合并行派发两个子会话；完整浏览器端到端截图验证需等两片合流后执行。
- **方案 B（单端到端 PR：合并 S1 + S2）**：首版实测生产代码增量约 +520 / 净 +410 行，单 PR 即可提供从登录按钮到会话吊销的完整真实浏览器前后对比截图。

## 验证计划与验收标准

### 自动化测试

1. **配置与 fail-closed 校验**（`dingtalk.test.ts`、`dingtalk.validation.test.ts`、`dingtalk.field-symmetry.test.ts`、`config-and-store.test.ts`、`run-qwen-serve.oauth-boot.test.ts`）：
   - 合法 `dingtalk` 配置正确解析（`clientSecretEnv`、默认 `label: 'DingTalk'`、默认字面量 URL、`scopes: ['openid']`、配置 `allowedCorpIds` 时自动追加 `'corpid'`）。
   - 拒绝空 `allowedSubjects`（含 `runQwenServe` 启动级校验与配置了 `allowedCorpIds` 的情形）；对从不读取该字段的类型对称拒绝全部专属字段（`dingtalk`：`allowedEmails`/`allowedLogins`/`issuer`/`webBaseUrl`；`github`：`issuer`/`allowedEmails`/`allowedCorpIds`/`corpId`/`authBaseUrl`；`oidc`：`allowedLogins`/`webBaseUrl`/`apiBaseUrl`/`allowedCorpIds`/`corpId`/`authBaseUrl`）；拒绝 `corpId` 不在 `allowedCorpIds` 中；拒绝非 loopback `http://` 的 `authBaseUrl`/`apiBaseUrl`；拒绝 `corpId`、`allowedCorpIds` 与 `scopes` 中的控制字符或非法类型。
   - 正向对照钉住每个 Provider 仍接受自己真正消费的专属字段（`github`：`allowedLogins`/`webBaseUrl`/`apiBaseUrl`；`oidc`：`issuer`/`allowedEmails`；`dingtalk`：`authBaseUrl`/`apiBaseUrl`/`allowedCorpIds`/`corpId`）。
   - 指纹一致时持久化 `dingtalk` 会话在 Daemon 重启后保留（包括仅重排 `scopes` 顺序或修改纯前端提示 `corpId`），丢弃未知的持久化 `providerType` 条目；变更 `clientId`、`allowedSubjects`、`allowedCorpIds`、`scopes`、`authBaseUrl` 或 `apiBaseUrl` 时自动失效。
   - 旧版格式存储升级时保留 GitHub/OIDC/DingTalk 会话**并且**在加载阶段改写磁盘指纹——断言放在构造 runtime 之后、任何 `verifyCookieHeader` 调用之前，因为该路径首次触达也会落盘规范指纹，否则会掩盖加载期改写缺失。
2. **协议与路由测试**（`dingtalk.test.ts`、`dingtalk.validation.test.ts` 共用 `dingtalk.test-helpers.ts`，`routes-and-providers.test.ts`）：
   - 授权跳转指向 `${authBaseUrl}/oauth2/auth`，包含 `response_type=code`、`prompt=consent`、`scope`、`state`、可选 `corpId`（未配置时省略），且**不含** `code_challenge` 与 `nonce`。
   - 回调同时覆盖仅 `authCode`、仅 `code`、相等的 `authCode === code` 三种成功路径；`authCode !== code` 冲突或重复 `code`/`authCode`/`error` 查询参数（覆盖钉钉与 GitHub）均 fail-closed 返回 `provider_error`；钉钉 `error=deny` 与 `error=access_denied` 映射为 `access_denied`，且 `deny` 仅限钉钉。
   - 换票发送 JSON `POST /v1.0/oauth2/userAccessToken`，用户信息携带 `x-acs-dingtalk-access-token`、`Accept: application/json` 与 `User-Agent: qwen-code-daemon` 请求 `GET /v1.0/contact/users/me`；校验 `unionId` 白名单、`allowedCorpIds` AND 门禁（含服务端告警日志）、`visitor: true` 拒绝、上游非 2xx 错误与纯空白字段守卫。
   - 钉钉换票与用户信息请求走 `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY` 代理通路，且 `process-env-guard.test.ts` 保持全绿。
3. **Web Shell 测试**（`oauth-login-url.test.ts`、`StandaloneAuth.oauth.test.tsx`、`DaemonConnectionBanner.test.tsx`、`OAuthSessionCard.test.tsx`）：
   - `StandaloneAuth` 能从 `/auth/oauth/config` 渲染钉钉按钮，点击后跳转 `/auth/oauth/login/dingtalk?returnTo=...`。
   - `DaemonConnectionBanner` 在 401 时识别钉钉 OAuth 会话并提供一键重登。
   - `OAuthSessionCard` 使用编译期 `OAuthSessionItem` 类型校验展示并吊销活跃 `dingtalk` 会话。
4. **真实隔离 Daemon E2E**：
   - 启动打包后的 `dist/cli.js serve` 对接本地伪造钉钉服务；验证登录 -> `HttpOnly` Cookie -> REST/SSE/WS 通路 -> Daemon 重启会话保持 -> 吊销主动断开活跃 WS/SSE -> 浏览器截图证据。
5. **真实钉钉人工冒烟（运维侧）**：
   - 使用真实钉钉企业内部应用（开通 `Contact.User.Read` 并登记回调 URL）完成一次联调，确认真实回调查询参数与 `unionId` / `corpId` 返回一致。

### 验收标准

1. `dingtalk` 配置非法、白名单为空或误配 `allowedEmails`/`allowedLogins` 时，`qwen serve` 启动 fail-closed 报错拒绝（由 `run-qwen-serve.oauth-boot.test.ts` 与 `dingtalk*.test.ts` 覆盖验证）。
2. 仓库 `.qwen/settings.json` 依然无法配置或篡改 `dingtalk` OAuth。
3. 完整钉钉登录流可签发 `HttpOnly; SameSite=Lax` 会话 Cookie、跨 Daemon 重启保持、遵守 CSRF/CSWSH 墙并在吊销时主动断开活跃 WS/SSE。
4. 未授权 `unionId`、未命中或缺失 `corpId`（启用 `allowedCorpIds` 时）、`visitor: true`、`authCode`/`code` 冲突、非法 `state`/事务 Cookie 以及重放授权码均被拒绝。
5. Web Shell 登录页、401 重登横幅与 Daemon Status 会话管理卡片在 `type: "dingtalk"` 下端到端正常工作。
6. 双语用户文档（`qwen-serve-security*.md`、`qwen-serve-config*.md`、`qwen-serve-remote*.md`）、settings schema 与 CLI 帮助同步更新，且零新增 npm 依赖。

## 已拍板决策

1. **组织白名单语义（`allowedCorpIds`）**：已确认 — `allowedCorpIds` 严格作为必填 `allowedSubjects` 之上的 **AND** 二次约束（不放行未列入 `unionId` 的全企业成员）。
2. **自定义端点覆盖（`authBaseUrl` / `apiBaseUrl`）**：已确认 — 暴露可选的 `authBaseUrl` 与 `apiBaseUrl`（默认公有钉钉域名，非 loopback 强制 `https://`），以兼顾专属钉钉 / 私有化部署与本地集成测试。
3. **Web Shell 前端 `type` 校验策略**：已确认 — 在共享的 `parsePublicOAuthProviders` 解析器中按合法 slug（`/^[a-z0-9][a-z0-9_-]{0,31}$/`）放行 `type`，避免后续新增后端 Provider 时反复修改各组件前端白名单。
4. **交付形态**：已确认 — **方案 B**（将 S1 Web Shell 与 S2 CLI 合并为单个端到端 PR）。
