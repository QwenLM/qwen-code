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
  （回环/私网/链路本地/CGNAT/组播拒绝，含 IPv4 映射 IPv6——映射字面量用
  core `ssrfGuard.extractMappedIPv4` 展开，覆盖 `new URL()` 产出的十六进制
  写法 `::ffff:7f00:1` 及点分、展开写法）；仅图片
  content-type（排除 SVG）；字节上限 10 MiB、超时 10 s；`nosniff`、
  `Content-Disposition: inline`、`Cache-Control: private, max-age=300`。
- 前端：直播模式下 `MarkdownImage` 把远程 `http(s)` src 改写为
  `/image-proxy?url=…`；同源/data/本地图不变。代理失败仍回退现有 alt 占位。
  文档/导出模式不变。
- 复制保真：渲染的 `<img>` 带 `data-markdown-image-src`（原始 URL）；
  turndown `image` 规则优先读它，选区复制重建原始引用而非中继 URL。

## 范围与限制

进程级路由，无工作区/会话选择器。远程 daemon 模式下中继跑在提供 shell 的
daemon 上。开发服务器若无该路由则代理 404，回退占位。不新增设置。地址校验在
fetch 前解析 DNS 但不固定解析 IP，故 rebinding 解析器可能校验时答公网、fetch
时答私网；因路由需 bearer 鉴权且 daemon 默认回环、非开放中继，此风险被接受。

## 验收

单测：SSRF/私网/协议/端口/类型/体积/重定向拒绝与同源中继；映射回环/元数据
字面量（`::ffff:7f00:1`、`::ffff:a9fe:a9fe`）在初始 URL 与重定向跳被拒绝、
公网映射放行；直播改写 + 文档模式占位 + 复制保真。E2E：真实 daemon +
WebKit，含远程图的助手 markdown 经 `/image-proxy` 加载且 `naturalWidth>0`，
浏览器对远程主机零请求。
