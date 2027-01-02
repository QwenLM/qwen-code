# Web Shell 实时预览点选审查与运行时诊断桥接

[English](web-shell-live-preview-inspector.md) | [简体中文](web-shell-live-preview-inspector.zh-CN.md)

- **状态**：已定稿 — 已实现阶段 1 与阶段 2（对应 [#16209](https://github.com/QwenLM/qwen-code/issues/16209)）
- **前置依赖**：[Web Shell 实时开发预览](web-shell-live-preview.zh-CN.md)、Desktop 实时预览导航白名单修复（[#21395](https://github.com/QwenLM/qwen-code/issues/21395) / [#21397](https://github.com/QwenLM/qwen-code/pull/21397)，已合入）

## 范围与决策

默认预览使用不执行脚本的 `srcDoc` 外层页面。同源策略阻止 Web Shell 读取嵌入应用的 DOM 和控制台。用户打开点选或控制台时，独立来源的回环代理才会向应用的 HTML 注入脚本。开发者无需改动应用或启动调试浏览器，父页面也无需获得跨域读取权限。

桥接只支持本地开发服务器。控制台输出按脱敏摘要分组并区分采集轮次；可独立开启的请求诊断开关能够记录同源 fetch 的 HTTP 400–599 失败，详见[网页预览诊断](../web-preview-diagnostics.zh-CN.md)与[网页预览请求诊断](../web-preview-request-diagnostics.zh-CN.md)。桥接不自动操作浏览器，也不代替用户发送消息。

## 会话生命周期

- Daemon 在既有鉴权之后维护进程级会话表。`POST /api/preview-bridge/sessions` 接收 `targetUrl` 和 `hostOrigin`，返回 `bridgeId`、`proxyUrl`、`proxyOrigin`、随机的 128 位 `nonce` 和 `expiresAt`。创建会话无需读取工作区文件或对话历史。
- 每个监听器绑定 `127.0.0.1:0`。预览框架使用独立来源 `http://localhost:<port>`，避开 Desktop 对 `127.0.0.1` 的特权匹配规则。Desktop 在挂载框架前注册当前预览地址。
- 仅点选或控制台会启动采集。切换目标、停止采集、刷新或卸载时，通过 `DELETE /api/preview-bridge/sessions/:bridgeId` 释放旧会话。刷新时若仍开启采集，则新建会话。创建请求中途取消时，代理关闭对应监听器。
- 每个进程最多登记 16 个桥接会话，达到上限时淘汰最久未活动的会话。HTTP 流量与 WebSocket 帧都会重置 30 分钟的空闲计时。撤销会话或关闭 Daemon 时，关闭套接字并终止进行中的上游请求。

## 转发与隔离

- 仅接受使用 HTTP(S) 的回环目标。拒绝带凭据的地址、以点结尾的主机名、端口零，以及任何回环别名下的 Daemon 自身端口。路径即使以双斜线开头，也要将路径、查询参数与片段保留在代理来源下。
- 转发 HTTP 和用于热更新的 WebSocket 升级请求。重写 Host、Origin、Referer 和匹配的重定向地址。向上游发送前移除 Authorization、Proxy-Authorization 和 Cookie。同一主机的不同端口共享 Cookie，因此预览应用无法依靠 Cookie 在代理重载后保持登录。本地 HTTPS 上游可以使用自签名证书。
- GET 和 HEAD 请求要求上游使用 identity 编码。仅对不超过 4 MiB 的未压缩 HTML 注入脚本，位置在 head 起始元数据之后、应用脚本之前。其他响应正文原样流式转发。移除代理响应中的嵌入限制，并在适用的 CSP 脚本指令中通过哈希授权注入脚本。改写后的 HTML 使用 `no-store`。
- 直接预览通过 CSP 限定内层框架来源。采集时直接以代理地址作为 iframe 来源，让脚本与父页面通信。两种模式下的应用框架都使用 `no-referrer` 和 `sandbox="allow-scripts allow-same-origin allow-forms"`。

## 消息与用户操作

Web Shell 校验发送框架、精确来源、通道、nonce 和消息字段。页面能读取注入的脚本，因此即便消息格式合法，页面也不能自行开启点选。收到 `bridge-ready` 或模式改变时，工具栏发送 `set-inspect-mode`。

- 点选时高亮指针下的元素。点击后将路由、选择器、标签、可选的角色与无障碍名称、边界、文本和 HTML 插入所属会话的可编辑草稿。按住 Shift 可连续选择。在父页面或框架中按 Escape 均可取消。非点选状态忽略选取消息。
- 先对密码框、隐藏输入框和敏感子树脱敏，再提取文本（200 字符）和 HTML（1,500 字符）。克隆失败时省略片段。外部打开链接时将代理路由映射回目标，仅允许 HTTP(S)。
- 控制台采集警告、错误、未捕获异常和未处理的 Promise 拒绝。消息上限 1,000 字符、堆栈上限 2,000 字符，随后按脱敏摘要分组，每轮最多 50 组并保留计数与最新堆栈，存储前遮盖常见凭据与网址参数。抽屉提供轮次与级别筛选、可展开堆栈，以及单组或最多 15 个匹配组的显式修复草稿（上限 12,000 字符）；草稿为 fail-closed 的结构化信封，仅含固定类型、次数、稳定组 id 与最多一个经脱敏并裁剪到 120 字符的首个堆栈帧位置，不含页面产生的消息原文，并标记为不可信数据，且不会自动提交。独立的请求诊断开关默认关闭，通过专用 MessagePort 观察同源 fetch 失败，仅报告状态码、方法、耗时和掩码路径层级；边界与重置行为见上述设计文档。

## 验证

自动化测试覆盖目标拒绝、CSP 和脚本注入顺序、HTTP 和热更新转发、Cookie 移除、空闲回收、并发上限、取消、脱敏、消息校验、输入框路由和模拟的 Desktop 注册。端到端验收时，在 Web Shell 和 Desktop 中打开本地开发应用，确认直接预览不创建代理、点选期间热更新正常、选取内容与错误仅进入目标草稿、停止后恢复直接预览。真实 Desktop 注册与 Vite 热更新仍需运行时验证。
