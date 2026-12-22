# `qwen serve` 内置微信开放平台网页扫码 OAuth 登录提供商设计

> 语言：[English](2026-12-22-serve-remote-oauth-wechat.md) | **中文**
>
> 状态：已拍板 — 单端到端 PR（现状基线基于 `3e38189d6985` 核实，2026-12-22）
>
> 关联设计：[远程 Web Shell 内置第三方 OAuth 登录](2026-12-18-serve-remote-oauth.zh-CN.md) · [`qwen serve` 内置钉钉 OAuth 登录提供商](2026-12-19-serve-remote-oauth-dingtalk.zh-CN.md)

## 背景与动机

`qwen serve` 当前内置三种远程浏览器 OAuth 登录提供商（`github`、`oidc`、`dingtalk`），Web Shell 也已按合法小写 slug 放行 `GET /auth/oauth/config` 返回的任意提供商，不再在前端硬编码类型白名单。

在中文个人或团队远程部署场景下，运维者常希望直接启用**微信开放平台网站应用扫码登录**（`qrconnect`），让用户通过微信扫码登录远程 Web Shell，而无需分发长期静态 bearer 令牌或额外部署 OIDC 桥接网关。

微信开放平台网站应用登录**并非**标准 OIDC，存在五项协议差异，需要独立的内置 `'wechat'` 提供商类型而非硬套 `type: "oidc"`：

1. **非标准授权入口与参数名**：使用 `GET https://open.weixin.qq.com/connect/qrconnect`，客户端标识参数名为 `appid`（而非 `client_id`），`scope` 以逗号分隔（默认 `snsapi_login`），不支持 PKCE / `nonce`，且末尾必须附带 `#wechat_redirect` 锚点。
2. **字母数字 `state` 字符集限制**：微信文档规定 `state` 为 `a-zA-Z0-9` 且最多 128 字节。`RemoteOAuthSessionStore.createTransaction` 此前生成 32 字节的 `base64url` 字符串（43 字符，含 `-` 与 `_`），在严格校验的微信入口存在被拒风险。
3. **用户拒绝授权回调同时省略 `error` 与 `code`**：用户在微信扫码页拒绝授权时，微信仅重定向回 `redirect_uri?state=STATE`，既不带 `error` 也不带 `code`。在通过 `state` 与一次性事务 Cookie 校验后，回调路由需要对 `'wechat'` 将缺失/空的 `code` 映射为 `access_denied`，而不是 `provider_error`。
4. **HTTP 200 业务错与查询串凭据**：`GET /sns/oauth2/access_token` 与 `GET /sns/userinfo` 强制将 `secret` 与 `access_token` 放在 URL 查询串中，且错误时常以 HTTP 200（`text/plain` 或 `application/json`）返回非 0 `errcode`。适配器必须对任意非 0 / 非数字 `errcode` 失败关闭，拒绝快照/虚拟账号（`is_snapshotuser`），并对所有错误消息与守护进程日志中的凭据做脱敏。
5. **无邮箱字段**：微信不提供邮箱地址，授权必须绑定不可变的微信 `unionid`（配置在 `allowedSubjects` 中），启动期配置 `allowedEmails` 或 `allowedLogins` 须直接拒绝。

## 已拍板的设计决策

1. **主体标识键（`allowedSubjects`）——严格仅用 `unionid`**：
   - 能使用 `qrconnect` 的微信开放平台网站应用均归属于已认证的开放平台账号，天然返回不可变的 `unionid`。
   - 适配器强制要求非空 `unionid`（当 `/sns/oauth2/access_token` 与 `/sns/userinfo` 同时返回 `unionid` 时交叉核验一致）；缺失、类型非法或不一致一律以 `provider_error` 失败关闭。
   - 不静默回退到 `openid`，也不新增 `subjectField` 配置开关，避免 `unionid`/`openid` 命名空间混用并保持配置面精简。
2. **自定义端点覆盖——暴露可选 `authBaseUrl` / `apiBaseUrl`**：
   - 与 `dingtalk` 对称，`'wechat'` 通过 `parseOptionalBaseUrl` 接受可选的 `authBaseUrl`（默认 `https://open.weixin.qq.com`）与 `apiBaseUrl`（默认 `https://api.weixin.qq.com`），非回环地址强制 `https://`，回环地址允许 `http://` 以便本地测试与内网转发网关。
3. **交付形态——单端到端 PR**：
   - Web Shell 前端已按 slug 解耦，整个 `'wechat'` 接入可在一个精简 PR 内端到端收口，涵盖 `packages/cli`、`packages/settings`、`packages/vscode-ide-companion`、`packages/web-shell` 1 行类型字面量提示、中英文设计与用户文档、单元测试、变异见证及真实打包 `dist/cli.js serve` 端到端验证。

## 详细设计

### 1. 配置 Schema 与失败关闭校验

- 在 `packages/cli/src/serve/remote-oauth/types.ts` 中将 `REMOTE_OAUTH_PROVIDER_TYPES` 扩展为 `['github', 'oidc', 'dingtalk', 'wechat'] as const`，并新增 `ResolvedWeChatOAuthProvider`：
  ```ts
  export interface ResolvedWeChatOAuthProvider {
    id: string;
    type: 'wechat';
    label: string;
    clientId: string;
    clientSecret: string;
    authBaseUrl: string;
    apiBaseUrl: string;
    scopes: string[];
    allowedSubjects: Set<string>;
  }
  ```
- 在 `config.ts` 与 `index.ts` 中导出 `DEFAULT_WECHAT_AUTH_BASE_URL = 'https://open.weixin.qq.com'` 与 `DEFAULT_WECHAT_API_BASE_URL = 'https://api.weixin.qq.com'`。
- 默认展示名称 `label`：`'WeChat'`。
- **跨提供商专属字段对称拒绝**（`config.ts` 中 `PROVIDER_EXCLUSIVE_FIELDS`）：
  - `apiBaseUrl` 归属：`['github', 'dingtalk', 'wechat']`
  - `authBaseUrl` 归属：`['dingtalk', 'wechat']`
  - 其余专属字段（`issuer`、`allowedEmails`、`allowedLogins`、`webBaseUrl`、`allowedCorpIds`、`corpId`）在 `'wechat'` 上按存在性检查（`input[field] !== undefined`，覆盖空串/假值/`null` 标量）全部拒绝。
  - 针对性报错提示：
    - `wechat.allowedEmails`：说明微信不提供已验证邮箱，提示改用 `allowedSubjects` 中的 `unionid`。
    - `wechat.allowedLogins`：提示改用 `allowedSubjects` 中的不可变 `unionid`。
    - `wechat.webBaseUrl`：提示改用 `authBaseUrl`。
- **必填白名单**：`'wechat'` 必须配置非空 `allowedSubjects`，否则启动失败关闭。
- **`scopes` 规范化**：
  - 省略时默认为 `['snsapi_login']`。
  - 传入时先由 `parseStringList(input.scopes, ..., { rejectControlChars: true })` 在裁剪前拒绝 ASCII 控制字符与空项，再按空白或逗号（`/[\s,]+/`）拆分，拒绝拆分后无有效 scope 名（如 `','`）的条目，自动前置 `'snsapi_login'` 并去重。

### 2. 纯字母数字事务 `state`

- 在 `packages/cli/src/serve/remote-oauth/session-store.ts` 中，将 `createTransaction()` 的 `state` 改为 `randomBytes(32).toString('hex')`（64 位小写十六进制字符，严格满足微信 `^[a-zA-Z0-9]{1,128}$` 要求，同时保持完整的 256-bit 密码学熵并兼容全部提供商）。

### 3. 协议流程（`packages/cli/src/serve/remote-oauth/wechat.ts`）

1. **授权跳转 URL（`buildWeChatAuthorizationUrl`）**：
   - 基础路径：`${provider.authBaseUrl}/connect/qrconnect`
   - 查询参数：`appid`、`redirect_uri`、`response_type=code`、`scope`（`provider.scopes.join(',')`）、`state`
   - URL 片段：`#wechat_redirect`
   - 不发送 `code_challenge`、`code_challenge_method` 与 `nonce`。
2. **回调处理（`routes.ts`）**：
   - 优先执行既有 CSRF 事务校验（`state` + 一次性 `HttpOnly` tx Cookie），无效或缺失一律折叠为 `invalid_state`。
   - 显式 `error` 查询参数沿用既有逻辑（`access_denied` → `access_denied`，重复或其他错误 → `provider_error`）。
   - 重复 `code` 查询参数继续按 `provider_error` 失败关闭。
   - 事务校验通过且无 `error`、但 `code` 缺失或为空时：`'wechat'` 重定向为 `oauth_error=access_denied`（微信用户取消授权）；`'github'`、`'oidc'`、`'dingtalk'` 仍返回 `provider_error`。
   - `authCode` 仅限钉钉读取，`'wechat'` 不会误读 `authCode`。
3. **换票接口（`GET <apiBaseUrl>/sns/oauth2/access_token`）**：
   - 查询参数：`appid`、`secret`、`code`、`grant_type=authorization_code`；请求头：`Accept: application/json`、`User-Agent: qwen-code-daemon`。
   - 非 2xx HTTP 状态、非 JSON 响应体或微信 `errcode !== undefined && errcode !== 0`（含非数字与字符串 `"0"`）一律以 `provider_error` 失败关闭。
   - 若 `is_snapshotuser` 存在且不为 `0` / `false`，一律以 `not_authorized` 拒绝。
   - 要求非空字符串 `access_token` 与 `openid`；若返回 `unionid`，必须为非空字符串。
4. **用户信息接口（`GET <apiBaseUrl>/sns/userinfo`）**：
   - 查询参数：`access_token`、`openid`、`lang=zh_CN`；请求头：`Accept: application/json`、`User-Agent: qwen-code-daemon`。
   - 对 HTTP 错误、非 JSON、`errcode !== undefined && errcode !== 0` 或非 0 `is_snapshotuser` 失败关闭。
   - 若响应包含 `openid`，必须为非空字符串且与换票返回的 `openid` 一致（否则 `provider_error`）。
   - 若响应包含 `unionid`，必须为非空字符串；若换票与用户信息两处均返回 `unionid`，二者必须一致（否则 `provider_error`）。
   - 取 `unionId = userUnionId || tokenUnionId`；缺失 `unionId` 则以 `provider_error` 失败关闭。
   - 白名单校验：`provider.allowedSubjects.has(unionId)`；未命中时抛出 `not_authorized`，仅在服务端日志打印 `unionid=${unionId}` 以便运维者发现并回填（不向浏览器泄露）。
   - 返回 `{ providerId, providerType: 'wechat', subject: unionId, displayName: nickname || unionId }`，不填 `email`。
5. **凭据脱敏**：
   - 由于微信强制通过 GET 查询串传递 `secret` 与 `access_token`，换票与用户信息请求抛出的所有错误均经过 `redactWeChatSecrets` 清洗，将查询串赋值（`secret=...`、`access_token=...`）以及 `clientSecret` / `accessToken` 的原文、`encodeURIComponent` 和表单编码形态统一替换为 `[REDACTED]` 后再抛出或记录日志。

### 4. 会话持久化与配置指纹

- `session-store.ts` 已通过 `isRemoteOAuthProviderType(entry.providerType)` 校验持久化记录，`'wechat'` 会话自动支持落盘与重启恢复。
- `routes.ts` 的 `computeOAuthConfigFingerprint` 为 `'wechat'` 纳入 `id`、`type`、`clientId`、`authBaseUrl`、`apiBaseUrl`、排序后的 `scopes` 与排序后的 `allowedSubjects`，排除纯展示的 `label`。既有 `github`、`oidc`、`dingtalk` 的指纹保持逐字节不变（无需旧指纹迁移逻辑）。

### 5. Web Shell、Schema、CLI 帮助与用户文档

- **Web Shell**：`parsePublicOAuthProviders` 运行时已按 `OAUTH_SLUG_RE` 放行 `'wechat'`。仅在 `packages/web-shell/client/utils/oauth-login-url.ts` 的 TypeScript 联合类型 `PublicOAuthProviderType` 中补充 `'wechat'` 并在 `oauth-login-url.test.ts` 中覆盖。
- **CLI 帮助与设置 Schema**：更新 `packages/cli/src/commands/serve.ts` 的 `--oauth-config` 说明、`packages/cli/src/serve/types.ts` JSDoc、`packages/settings/src/config/serve-oauth-settings-schema.ts`，并运行生成器同步 `packages/vscode-ide-companion/schemas/settings.schema.json`。
- **用户文档**：同步更新 `docs/users/qwen-serve-{security,config,remote}{,.zh-CN.md}`（含所有入链标题锚点），补充微信开放平台配置示例、前置条件（已认证微信开放平台网站应用、授权回调域配置、首次被拒服务端日志获取 `unionid`）与安全说明。

## 风险与缓解

1. **查询串凭据泄露到日志/报错**：通过 `redactWeChatSecrets` 对所有微信出站请求报错执行查询串正则 + 原文/编码字面量脱敏，并由单测钉住 `clientSecret` 与 `accessToken` 不会出现在报错或守护进程告警日志中。
2. **HTTP 200 + `text/plain` 业务错误**：`#fetchJson` 不限制响应 `Content-Type` 直接解析 JSON；`assertWeChatOk` 在两步接口上均严格检查 `errcode !== undefined && errcode !== 0`。
3. **真实微信开放平台联调核验**：微信开放平台网站应用需企业认证与已备案回调域名；协议字段拼写（`qrconnect`、`#wechat_redirect`、`appid`/`secret`、`snsapi_login`、`errcode`、`unionid`）已对照微信开放平台官方规范并在本地隔离伪造微信服务端上全链路验证，真实租户冒烟留作运维环境核验项。

## 验证计划与验收标准

1. **单元测试**（`wechat.test.ts`、`wechat.test-helpers.ts`、`dingtalk.field-symmetry.test.ts`、`run-qwen-serve.oauth-boot.test.ts`、`oauth-login-url.test.ts`）：
   - 合法 `wechat` 配置解析（默认值、`clientSecretEnv`、自定义 `authBaseUrl`/`apiBaseUrl`、逗号/空白 `scopes` 规范化与 `snsapi_login` 前置）。
   - 失败关闭校验：空 `allowedSubjects`（含 `runQwenServe` 启动级）、非回环 `http://` 基础地址、含控制字符或仅分隔符的 `scopes`、全部外类型专属字段（`issuer`、`allowedEmails`、`allowedLogins`、`webBaseUrl`、`allowedCorpIds`、`corpId`，含假值/`null` 标量）及 4 类提供商的正向对照。
   - 协议与路由行为：授权 URL 参数 + `#wechat_redirect` + 64 位十六进制 `state`（`^[0-9a-f]{64}$`）+ 无 PKCE/nonce；回调缺 `code` 在 `wechat` 上映射 `access_denied` 而 `github`/`dingtalk` 保持 `provider_error`；重复 `code` → `provider_error`；`text/plain` 200 JSON 非 0 `errcode` 或字符串 `"0"` → `provider_error`；`is_snapshotuser: 1` → `not_authorized`；`unionid` 缺失/空白/不一致与 `openid` 不一致 → `provider_error`；未放行 `unionid` → `not_authorized` 并在服务端记录 `unionid`；`nickname` 缺省回退 `unionid`；错误与日志中凭据脱敏；重启持久化、改 `label` 保留、改 `clientId`/`allowedSubjects`/`scopes`/`authBaseUrl`/`apiBaseUrl` 失效；`HTTPS_PROXY` 代理路由。
2. **构建、类型检查、schema 同步、静态检查与棘轮**：
   - `npm run generate:settings-schema` 干净；`npm run build`、`npm run typecheck`、`npm run bundle`、`oxlint`、`eslint`、`prettier --check`、`scripts/ts-file-size-ratchet.mjs --base origin/main` 全过。
3. **变异见证**：
   - 对 `wechat.ts`、`config.ts`、`routes.ts` 与 `session-store.ts` 注入定向变异（全部 KILLED 并字节级还原）。
4. **本地真实环境验证**：
   - 使用新打包的 `dist/cli.js serve` 与隔离 `HOME`/runtime 搭配本地伪造微信开放平台服务端：真实 `/auth/oauth/config` 暴露微信入口、完整 `qrconnect` 登录 + 回调 + 会话 API、守护进程重启持久化、用户取消授权（仅带 `state` → `access_denied`）、`errcode` 40029 失败、`is_snapshotuser: 1` 拒绝以及启动期 fail-closed 检查。
