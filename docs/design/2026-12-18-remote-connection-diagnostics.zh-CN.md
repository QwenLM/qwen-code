# 远程连接失败诊断（源与目标双侧）

[English](2026-12-18-remote-connection-diagnostics.md) | [简体中文](2026-12-18-remote-connection-diagnostics.zh-CN.md)

## 状态与决策

已实现设计，2026-12-18。跨源远程连接失败在源侧 Web Shell 完成分类，源侧门禁与
目标侧远程连接设置卡片都展示可操作指引，目标侧记录被拒绝的页面来源并支持一键
允许。切片 S1–S6 一并落地。

## 问题陈述

由一个来源提供的 Web Shell 页面连接另一台 daemon 的远程入口时，浏览器会有三类
故意不向脚本区分的失败：网络不可达、目标 TLS 证书不受信任、目标 CORS 墙拒绝当前
页面来源。改动之前：

- 连接门禁把所有此类失败压成一条文案（"浏览器无法区分网络、证书或跨域失败"），
  并每 2 秒无限重试带认证的探针。
- 目标 CORS 墙返回 `403 {"error":"Request denied by CORS policy"}` 且不带
  `Access-Control-Allow-Origin`。认证探针带 `Authorization`，必然触发预检，而
  预检被拒在浏览器里永远是 opaque `TypeError`；已有的可读 403 文案根本到不了。
- 目标设置卡片只有一个手填的来源 textarea 和一个 `encrypted` 布尔：既不知道哪些
  页面来源被拒，也没有针对私有 CA（例如 mkcert 证书）的 TLS 信任引导。

2026-12-17 的一次真实事故暴露了全部层次：页面 `https://215.192.77.27:4170` 连接
daemon `https://30.220.88.158:14170`，目标白名单缺少该来源，且目标跑的是比当前
源码更旧的构建（预检/CORS 头行为不符）。

## 目标与非目标

目标：

- 不依赖目标 daemon 版本，把跨源失败分类为 `origin-denied`、
  `cross-origin-blocked`、`network-or-cert`、`allowed-probe-failed`。
- 每类给出具体可操作文案，并提供"复制页面来源"与"在新标签页打开目标地址"动作；
  帮助详情按类别裁剪。
- 让目标的来源拒绝对简单（非预检）跨源请求可读，并加机器可读的 code。
- 配置类失败不再用 2 秒探针轰炸目标，同时目标修好后仍能自动恢复。
- 目标侧记录被拒绝的页面来源，本地操作者可在目标设置卡片一键允许。
- 远程入口启用 TLS 时展示证书元数据与信任指引。

非目标：

- 不放松 CORS 读屏障：不加通配来源、不自动改白名单、不回显白名单细节或凭据。
- 不改 bearer 鉴权模型；管理路由仍仅限本地操作者。
- token 不进 URL 或日志；被拒来源诊断不持久化。
- 不改 Local Control 策略与 bootstrap 的 `denyBrowserOriginCors` 墙。

## 设计

### S1 — 源侧失败分类

`packages/web-shell/client/daemon/connection-diagnosis.ts` 只在认证探针以不透明错误
失败后、且目标跨源（`baseUrl` 与 `window.location.origin` 不同；同源保持原有
`unreachable` 文案）时运行。当探针本身可读地返回 `code: 'cors_origin_denied'` 的
`403`（无 token 的首次连接路径）时，门禁直接将它路由到同一个 `origin-denied`
状态、缓存与重试节奏，不运行诊断阶梯；其它或非 JSON `403` 保留通用
`policy-blocked` 文案。每一步 5 秒超时，`AbortController` 同时关联 `retireProbe`/手动
重试/卸载的中止。

1. 简单 `GET ${baseUrl}/capabilities`，`credentials: 'omit'`、`cache: 'no-store'`
   且不带任何自定义头（避免预检）：
   - 可读 `403` 且 JSON `code === 'cors_origin_denied'` → `origin-denied`；
   - 其它可读状态（如 `401`/`2xx`）→ `allowed-probe-failed`；
   - fetch 报错或超时 → 第 2 步。
2. `fetch(${baseUrl}/capabilities, { mode: 'no-cors', cache: 'no-store',
credentials: 'omit' })`：
   - resolve（opaque）→ `cross-origin-blocked`（目标可达且证书受信，被
     CORS/预检层阻挡；该兜底覆盖不支持可读 403 的旧 daemon）；
   - reject 或超时 → `network-or-cert`。

外部 abort 会让诊断直接拒绝，不进入 opaque 步骤，也不落状态。

### S2 — 可操作文案与动作

门禁文案用按类别的文本替换统一文案（EN 与 zh-CN，ru 复用 EN）：`origin-denied`
与 `cross-origin-blocked` 点名当前页面来源与目标 UI 路径（`设置 → 连接 → 高级
连接设置 → 额外页面来源`）；`cross-origin-blocked` 还提示"已添加仍失败则升级目标
daemon"。`network-or-cert` 指引在新标签页打开目标地址确认证书提示并检查网络。

任一远程失败分类下，门禁渲染两个动作："复制页面来源"（`writeClipboardText`，带
简短已复制/失败反馈）与"在新标签页打开目标地址"（真实 `<a target="_blank"
rel="noopener noreferrer">`）。`DaemonConnectionHelp` 接收失败分类：不再重复主
文案，保留页面来源行，并按类别裁剪通用条目（来源类 → `setupOrigins`；网络/证书
→ `setupHttps`；allowed-probe-failed → 不显示）。用户在无失败时手动展开，仍显示
原有四条通用指引。

### S3 — 重试策略

- 配置类失败（`origin-denied`、`cross-origin-blocked`）改为固定 15 秒重探测，不再
  走 2 秒循环；目标配置修好后仍自动恢复。探针直接返回可读
  `cors_origin_denied` `403` 的情况同样适用。
- 自动重试复用当前目标的已缓存失败分类，不再重复运行诊断阶梯：配置类每个 15 秒
  周期只发送认证探针（每 15 秒一个被拒请求，约每分钟 4 次）。若目标在重试期间
  失败模式发生变化，门禁保持上一次分类，直到用户主动重试或目标地址变化。
- `network-or-cert` 与 `allowed-probe-failed` 指数退避：2s → 4s → 8s → 15s →
  30s，封顶 30s。
- 用户主动探针（手动重试）立即探测、重新诊断并重置退避；切换目标地址也会重置
  退避并清空已缓存分类。
- 瞬态/冷启动路径不变：同源 `unreachable`、`503` starting/not-ready 与
  `Retry-After` 处理保持原有 2 秒节奏与上限。

### S4 — 目标侧可读拒绝

`packages/cli/src/serve/auth.ts` 的 `allowOriginCors` 未匹配来源分支（非 `null`
`Origin`）保留 `403`、`Vary: Origin` 与 pre-auth reject 标记，并新增：

- 原样回显 `Access-Control-Allow-Origin: <origin>`；
- 返回 `{ error: 'Request denied by CORS policy', code: 'cors_origin_denied' }`。

响应体是常量预鉴权响应，不含凭据或白名单细节，回声只告诉被拒来源"被拒绝了"。
`Origin: null` 早退分支与 bootstrap `denyBrowserOriginCors` 墙保持无 code、无任何
`Access-Control-*` 头的原样；预检被拒按 CORS 规范在浏览器侧仍是 opaque
`TypeError`——因此源侧分类第一步用简单 GET。

### S5 — 被拒来源记录与一键允许

`RemoteAccessService` 用有界内存表记录被拒绝的页面来源（最多 8 条，每条含
`count` 与 `lastSeenAt`，30 分钟 TTL 惰性清理）。`count` 按被拒的 HTTP 请求
（简单请求与预检）递增，而不是按用户层的连接尝试计数。只记录规范的 `http(s)` 来源且
长度 ≤ 512 字符；`null` 与非法值忽略。钩子只挂在 `remote-access` 监听器的 CORS
墙拒绝分支（通过监听器标识标签上的回调；`updateOrigins` 重新打标签时同样带上）。

`status()` 增加 `rejectedOrigins`（按最近见到排序）。非管理权限的
`GET /remote-access` 响应保持裁剪形状，绝不含该列表。`disable()` 清空、`enable()`
从空开始、`updateOrigins()` 移除已变为允许的条目。

目标 `RemoteAccessSettingsCard` 展示被拒来源（来源、次数、"允许"按钮，以及提示
应用来源会断开现有远程连接——沿用 `updateOrigins` 现有语义）。"允许"把该来源合入
配置列表并 POST 到既有 `POST /remote-access/origins` 路由。

### S6 — TLS 证书元数据与信任引导

远程入口加密时，`status()` 包含从配置的证书文件解析出的证书元数据（subject、
issuer、SHA-256 指纹、有效期），`RemoteAccessSettingsCard` 展示这些信息并给出
私有 CA 的信任指引：在浏览器所在机器信任签发根 CA（例如 mkcert 的
`rootCA.pem`）、直接打开一次目标地址接受证书，或用受信任的 HTTPS 代理前置
daemon。不提供根 CA 下载——daemon 只知道配置的证书与私钥路径，不知道 CA 文件位置。

## 约束与风险

- 早于当前 CORS 中间件装配顺序的旧目标构建，加完来源后跨源预检仍可能失败；分类
  文案会指向目标升级。源侧分类本身通过 `no-cors` 兜底兼容旧构建。
- 预检失败按规范对浏览器脚本始终不可读。
- 应用来源（含一键允许）会断开现有远程连接——`updateOrigins` 现有语义，现已在 UI
  提示。
- 被拒来源诊断只在进程内存中，有界且经校验，不落盘，仅授权本地操作者可见。
- 403 回声只向被拒来源暴露常量拒绝信息：任何白名单条目、token 或受保护路由数据
  都不可读。

## 验证计划与验收

- 单测：`packages/cli`（`auth.test.ts`、`remote-access.test.ts`、
  `server.test.ts`）验证非 `null` 来源可读 403 + `cors_origin_denied`、
  `Origin: null`/bootstrap 行为不变、被拒来源记录的上限/清理、非管理响应形状。
  `packages/web-shell` 覆盖诊断矩阵、按类别的文案与动作、help 裁剪、fake timers
  下的重试节奏、设置卡片一键允许（含来源合并）。
- 实测探针：对白名单缺页面来源的目标，简单 GET 得到可读 403 + `cors_origin_denied`
  且回显 `Access-Control-Allow-Origin`，认证探针仍失败；加入来源后简单 GET 可读、
  预检返回 `204`；门禁显示分类文案与复制/打开动作；目标卡片列出被拒来源并可一键
  允许；目标日志显示配置类失败为 15 秒慢探测。

## 后续工作

- 升级旧目标 daemon 仍是运维步骤；文案与本文档已明确提示。
