# 外部配置 `qwen serve` 的一键跨源页面来源审批

[English](2026-12-20-external-primary-origin-approval.md) | [简体中文](2026-12-20-external-primary-origin-approval.zh-CN.md)

## 问题背景

当 `qwen serve` 使用非回环 `--hostname` 启动（例如 `--hostname 0.0.0.0 --require-auth`）时，另一台机器上的 Web Shell 页面跨源连接会收到 `403 cors_origin_denied`。在本次改动前：

1. 源端 Web Shell（`packages/web-shell/client/components/StandaloneAuth.tsx`）指引用户到目标 daemon 的「设置 → 连接 → 高级连接设置 → 额外页面来源」添加该来源。
2. 在外部配置的主入口上，`packages/cli/src/serve/routes/remote-access.ts` 始终返回 `canManage: false`，导致 `packages/web-shell/client/components/RemoteAccessSettingsCard.tsx` 隐藏了整个「高级连接设置」区域。
3. `packages/cli/src/serve/auth.ts` 中的 `allowOriginCors` 仅记录运行时 `remote-access` 监听器拒绝的来源，不记录外部配置 `primary` 主监听器拒绝的来源。
4. 即便在默认回环模式开启了运行时远程访问，被拒绝的页面来源列表也藏在默认折叠的 `<details>` 内，无法第一时间看到。

用户只能手动编辑启动脚本增加 `--allow-origin` 并重启 daemon，导致正在运行的会话全部中断。

## 设计方案

### 1. 操作者级持久化配置：`serve.allowedOrigins`

- `packages/settings/src/config/settingsSchema.ts` 新增 `serve.allowedOrigins`（`string[]`，默认 `[]`，`requiresRestart: false`，`showInDialog: false`）。
- `packages/settings/src/config/settingsUtils.ts` 将 `{ section: 'serve', key: 'allowedOrigins' }` 加入 `WORKSPACE_RESTRICTED_SETTINGS`。
- `packages/cli/src/serve/fast-path-settings.ts` 仅从操作者作用域（`system-defaults`、`user`、`system`）读取 `serve.allowedOrigins` 并保留分作用域来源（`serveAllowedOriginScopes`），工作区中的同类键会直接忽略并记入 `ignoredWorkspaceKeys`。
- `packages/cli/src/serve/run-qwen-serve.ts` 仅在 `!isLoopbackBind(opts.hostname)` 同时配置了 bearer token 或远程 OAuth 时通过 `createPrimaryOriginBootState` 严格校验持久化条目（仅接受精确 `http:` / `https:` 来源，上限 32 条，禁止路径、查询串、凭据和通配符）。`system` 与 `systemDefaults` 条目保持为只读策略来源与命令行 `--allow-origin` 并列展示，绝不复制写入用户 `settings.json`；UI 仅编辑 `user` 作用域条目。普通本地回环启动和无鉴权绑定不会加载持久化的远程来源。

### 2. 主入口无重启热生效审批

- `packages/cli/src/serve/primary-origin-approval.ts` 抽离共享的 `exactOrigins`、`RejectedOriginTracker`（最多 8 条、30 分钟过期、仅记录规范 `http:`/`https:` 来源）、`createPrimaryOriginBootState`、`persistUserAllowedOrigins` 与 `PrimaryOriginApprovalManager`。
- `packages/cli/src/serve/auth.ts` 为 `MutableOriginAllowlist` 增加分组原子替换 `set(key, origins, { webSocket })` 和 `allowsExplicit(origin, { webSocket })`（始终排除 `*`，保持 WebSocket CSWSH 防护）；`allowOriginCors` 新增 `onPrimaryRejectedOrigin` 回调。
- `packages/cli/src/serve/acp-http/index.ts` 让 `allowedOrigins` 支持 `MutableOriginAllowlist`，使审批通过的来源同时对 REST、SSE 和 WebSocket 升级立即生效。
- `packages/cli/src/serve/server.ts` 仅在 `!isLoopbackBind(opts.hostname) && authConfigured` 时创建 `PrimaryOriginApprovalManager`，向 `allowOriginCors` 注入 `onPrimaryRejectedOrigin`，向 `mountAcpHttp` 共享 `originAllowlist`，并将 `primaryOrigins` 传入 `mountLazyRemoteAccessRoutes`。`packages/cli/src/serve/run-qwen-serve.ts` 的 `createBootstrapServeApp` 同步放行持久化来源并在启动窗口记录被拒来源，运行态就绪后无缝移交给 `PrimaryOriginApprovalManager`。
- `packages/cli/src/serve/routes/remote-access.ts` 保持 `canManage` 对开关和 token 操作的既有约束不变，新增 `canManageExternalOrigins`（`externallyConfigured && primaryOrigins !== undefined && listener.kind === 'primary' && requestWasAuthenticated(req)`）：
  - `GET /remote-access`：对已认证的外部主入口操作者返回 `{ active: false, canManage: false, canManageOrigins: true, externallyConfigured: true, origins, staticOrigins, rejectedOrigins }`；未授权或副入口调用方仍返回精简的 `{ active, canManage: false, externallyConfigured }`。
  - `POST /remote-access/origins`：校验精确来源后先持久化用户可编辑列表到用户 `settings.json`（若用户配置文件损坏则拒绝覆盖并报错），成功后原子更新 REST/WebSocket 白名单、清理已放行的 `rejectedOrigins`，全程不重启、不断开已有会话。启动参数 `--allow-origin` 以及 `system` / `systemDefaults` 策略来源保持只读展示在 `staticOrigins` 中。
  - `POST /remote-access/dismiss-rejected-origin`：移除单条被拒绝的来源记录而不将其加入白名单，同时支持运行时远程访问与外部主入口模式。

### 3. Web Shell 审批交互与深链直达

- `packages/web-shell/client/components/RemoteAccessSettingsCard.tsx`：
  - 将「被拒绝的页面来源」从折叠的 `<details>` 提至卡片顶部，只要存在待审批记录即刻可见，提供一键 **允许** 和 **忽略** 按钮。
  - 点击 **允许** 时基于服务端已提交的 `status.origins` 计算新列表，避免把高级设置文本框里未保存的草稿一并提交；并在允许成功后将新放行的来源合并进脏草稿，避免后续点击 **应用来源** 静默覆盖掉刚批准的来源。
  - 在 `externallyConfigured && canManageOrigins` 模式下展示顶部审批区与高级连接设置（隐藏远程开关与端口输入框，并将启动参数 `--allow-origin` 与系统策略来源只读展示）。
- `packages/web-shell/client/components/StandaloneAuth.tsx`：
  - 针对 `origin-denied` 和 `cross-origin-blocked` 失败，动作按钮直接深链到 `${baseUrl}/settings?category=Connections`（文案为「打开目标连接设置」/ `Open target connection settings`）。
  - `network-or-cert` 与 `allowed-probe-failed` 仍保持链接到 `${baseUrl}`。
- `packages/web-shell/client/components/remote-access-approval-messages.ts` 同步补齐全部五种语言包（`en`、`zh-CN`、`zh-TW`、`ru`、`ar`），并在 `--mode transcript` 构建中排除，确保导出渲染器体积零增长。

## 安全与兼容性约束

- 工作区 `.qwen/settings.json` 无法设置 `serve.allowedOrigins`。
- 未鉴权 daemon 与副监听器凭据（`local-control`、`remote-access`）无法查看或修改主入口来源白名单。
- 通配符 `*` 与回环端口通配符仍仅限命令行 `--allow-origin`，会被 `exactOrigins` 和 `parsePersistedAllowedOrigins` 拒绝。
- 外部主入口上 `enable` / `disable` / `reveal` / `reset-token` 仍保持拒绝。
- 用户 `settings.json` 格式损坏时绝不覆盖原文件，也不会修改内存白名单。

## 验收标准

1. 已鉴权的 `--hostname 0.0.0.0` daemon 拦截跨源请求后，目标端「设置 → 连接」卡片顶部立即可见该来源（或在一次轮询周期内出现）。
2. 点击 **允许** 后，来源持久化到用户级 `serve.allowedOrigins`，REST、SSE 与 WebSocket 立即放行且不重启、不断开现有会话，重启 daemon 后继续生效。
3. 点击 **忽略** 后，仅清除该条待处理记录，不放行该来源。
4. 源端 `StandaloneAuth` 遇到 CORS 拒绝时，点击操作按钮直接打开 `${baseUrl}/settings?category=Connections`。
5. 工作区配置、未鉴权请求与副监听器凭据均无法查看或篡改主入口允许来源。
