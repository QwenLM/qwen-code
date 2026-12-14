# 通过同源代理在 Web Shell 显示远程图片

[English](web-shell-image-proxy.md) | [简体中文](web-shell-image-proxy.zh-CN.md)

## 问题

Web Shell HTML 带 `Content-Security-Policy: img-src 'self' data: blob:`
（`packages/cli/src/serve/web-shell-static.ts`）。助手 markdown 里的远程
`https:` 图片在浏览器中永远加载不了；`MarkdownImage` 降级为 alt 占位块，
表格里单元格也只显示占位块。图床与网络均正常——是 CSP 有意拦截远程加载。

## 设计

让 daemon 中继远程图片，浏览器只加载同源字节，现有 CSP 已允许。不改 CSP。

- 后端：`GET /image-proxy?url=<encoded>`（`routes/image-proxy.ts`），挂在
  `bearerAuth` 之后、且未加入预鉴权静态白名单，故继承 daemon 标准 bearer
  策略（未配置 token 的回环监听本地信任，与所有 API 路由一致）。防护：仅 http/https 且端口
  80/443；URL 不带凭据；每个解析地址与每个重定向跳（≤3）必须为公网
  （复用 core `ssrfGuard.isBlockedAddress`、`extractMappedIPv4`、`expandIPv6Groups`，
  并补充回环与保留 IPv4 段 `192.0.0.0/24`（含 Oracle Cloud 元数据 `192.0.0.192`、
  NAT64 发现 `192.0.0.170`）、`192.0.2.0/24`、`192.88.99.0/24`（6to4 中继任播）、
  `198.18.0.0/15`、`198.51.100.0/24`、`203.0.113.0/24`、`>=224`，保持
  `192.0.0.0/24` 窄边界不误杀公网 `192.0.64.0/18`；
  映射 IPv6 覆盖 `new URL()` 产出的十六进制写法 `::ffff:7f00:1` 及点分、展开写法；
  非映射 IPv6 数值限定为 Global Unicast `2000::/3` 且排除 6to4（`2002::/16`）、
  `2001::/23` 保留块（Teredo `2001::/32`、benchmarking `2001:2::/48`、ORCHID
  `2001:10::/28` 与 `2001:20::/28`、`2001:1::/32`、`2001:3::/32`）、文档段
  （`2001:db8::/32`）与 `3fff::/20`——与 `packages/network-policy` 对齐——
  一并拒绝 `::/96`（IPv4-compatible）、NAT64（众所周知与本地前缀）、site-local
  （`fec0::/10`）、ULA、链路本地与组播）；仅图片 content-type（排除 SVG）；
  声明与流式 bodies 均受 10 MiB 上限；10 s 建立阶段绝对超时同时与 DNS 解析、
  重定向及上游响应头竞速（Node 22 的 `dns.promises.lookup` 忽略 `AbortSignal`，
  竞速将请求延迟约束在 deadline 内，但已启动的底层 libuv `getaddrinfo` 无法取消），
  200 响应头发出后转为按 chunk/drain 进展重置的空闲超时，使慢但持续推进的大图可完整
  下发、卡死不读仍按超时终止；拒绝跨站 `Sec-Fetch-Site`；客户端断开即中止上游拉取并
  尊重背压（等待 drain、断开或空闲超时唤醒且不堆积监听器）；debug 拒绝日志通过 URL
  解析加共享 `redactUrlCredentials` 脱敏 `userinfo`；`nosniff`、
  `Content-Disposition: inline`、`Cache-Control: private, max-age=300`。
- 前端：`MarkdownImage` **仅在 `renderMode === 'interactive'` 模式下**（daemon 托管的
  聊天页）把远程 `http(s)://` src 改写为 `/image-proxy?url=…`；嵌入式 `readonly`
  转写组件、`document`/导出模式以及同源/data/本地图均不变。代理失败仍回退现有 alt
  占位。
- 复制保真：渲染的 `<img>` 带 `data-markdown-image-src`（原始 URL）；
  turndown `image` 规则优先读它，选区复制重建原始引用而非中继 URL。该规则
  镜像 turndown 内置的 escaping/归一化（alt 元字符、目的地空格/括号、引号
  title、空 src 不输出），故覆盖内置规则不会回归其他图片。兄弟规则
  `imageFallback`（中继失败时的 alt 占位块）施加同样的转义，因此同一段回复
  无论中继成功与否复制结果一致。

## 范围与限制

进程级路由，无工作区/会话选择器。远程 daemon 模式下中继跑在提供 shell 的
daemon 上。开发服务器若无该路由则代理 404，回退占位。不新增设置。地址校验在
fetch 前解析 DNS 但不固定解析 IP，故 rebinding 解析器可能校验时答公网、fetch
时答私网。drive-by 面在于默认无 token 的回环模式：任意网页可嵌
`<img src="http://127.0.0.1:<port>/image-proxy?url=…">`，图片加载不带 `Origin`，
origin 墙不适用。拒绝跨站 `Sec-Fetch-Site` 以在发送 fetch metadata 的浏览器上
关闭该面；不带该头的遗留浏览器仍暴露于盲 GET/可达性 oracle（响应字节不可
外泄：content-type 门、无 CORS 头）。配置 token 的部署以 401 阻断 drive-by。
残余 rebinding 窗口在上述边界下被接受，而非仅因 bearer。保留网段清单目前与
`packages/network-policy` 对齐但本地维护（本路由容忍明文 `http:` 且须拒绝回环，
共享策略并不如此）；把两者收敛为单一容忍 http 的公网判定属后续工作，故今后仅
加到 `network-policy` 的网段需在此同步补充。

## 验收

单测：SSRF/私网/协议/端口/类型/体积/重定向（`redirect: 'manual'`）拒绝与同源中继；
全量 IPv4 非公网分支（含 `192.0.0.192` 元数据与 `198.18.0.1` benchmarking，公网
`192.0.78.1` 放行）、映射回环/元数据字面量（`::ffff:7f00:1`、`::ffff:a9fe:a9fe`、
展开写法）及 NAT64（众所周知与本地前缀）、6to4、IPv4-compatible、Teredo、
site-local、文档段 IPv6 在默认端口与重定向跳被拒绝，公网 IPv6 与公网映射放行；
`createServeApp` 挂载位置测试（无鉴权/错 bearer 401，正确 bearer 私网目标 400）；
无 content-length 的流式上限截断；忽略 signal 的慢 DNS 与上游停滞在 deadline
被中止；debug 拒绝日志脱敏 URL userinfo（含空格与畸形 host）；TCP socket 背压、
背压空闲超时唤醒与慢但持续推进跨过 `timeoutMs` 完整下发；跨站拒绝/同源放行；
`interactive` 改写、`readonly` 不改写、无 authority 的 `https:foo` 不代理，以及
复制保真与 escaping。
E2E：真实 daemon + WebKit，含远程图的助手 markdown 经 `/image-proxy` 加载且
`naturalWidth>0`，浏览器对远程主机零请求。
