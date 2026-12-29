# 守护进程模式（`qwen serve`）

[English](./qwen-serve.md) | [简体中文](./qwen-serve.zh-CN.md)

将 Qwen Code 作为 HTTP 守护进程运行，让多个客户端（IDE 插件、Web 界面、CI 脚本、自定义 CLI）通过 HTTP + Server-Sent Events 共享智能体会话，而不必各自启动子进程。

> 守护进程支持本地和远程的 Web Shell/API 部署。在将它暴露到回环地址之外之前，请先阅读[访问与安全](./qwen-serve-security.zh-CN.md)。

要通过 Wi-Fi 连接并把 Web Shell 安装到主屏幕，请参阅[在手机或平板上使用 Qwen Code](./qwen-serve-mobile.zh-CN.md)。不在家时，可以[通过私有 VPN 连接](./qwen-serve-remote.zh-CN.md)。

## 它能做什么

- **内置 Web Shell 界面**——`qwen serve` 开箱即在根路径（`http://127.0.0.1:4170/`）提供基于浏览器的 Web Shell；运行 `qwen serve --open` 可自动在浏览器中打开。它与 API 同源提供，不需要第二个端口或反向代理。传入 `--no-web` 可运行仅提供 API 的守护进程。

  侧栏中的 **No-workspace sessions** 分组在列表加载完成且没有会话时会隐藏，与 **Pinned** 相同。分组隐藏时，可以点击主 **New session** 按钮，并在输入区选择 **No workspace** 来开始对话。

- **最多一个主 ACP 子进程，外加每个受信任次要工作区一个按需子进程，服务多个客户端**——生产环境会尝试预热主桥接，失败后在首次使用时重试；受信任的次要运行时按需启动自己的子进程，不受信任的次要工作区则从不启动子进程。在默认的 `sessionScope: 'single'` 下，指向同一工作区的客户端共享一个 ACP 会话，在同一段对话、文件差异和权限提示上协作。
- **可安全重连的流式传输**——基于 SSE 和 `Last-Event-ID` 的重连让客户端断开后能从断点准确续上（在环形缓冲区的重放窗口内）。
- **分页读取持久化会话记录**——`GET /session/:id/transcript` 以重放分页的形式返回磁盘上完整的活动会话记录，不需要挂接客户端，也不会改变实时 SSE 重放窗口。
- **先答先得的权限审批**——智能体请求运行工具的权限时，每个已连接的客户端都会看到请求；最先回答的客户端生效。
- **一个守护进程，一个或多个工作区**——重复传入 `--workspace`，即可在同一个监听器下注册彼此隔离的工作区运行时。第一个工作区为主工作区，也是省略 `cwd` 的请求的默认目标。参见[会话与工作区](./qwen-serve-sessions.zh-CN.md)。
- **实验性的守护进程托管渠道**——使用 `qwen serve --channel <name>` 启动，或者不带渠道启动，之后再用 `qwen channel set` 选择。工作进程是独立的进程，生命周期归守护进程管理。无需重启守护进程，就可以查询、替换、重新加载和停止所选渠道。参见[守护进程下的渠道](./qwen-serve-channels.zh-CN.md)。
- **远程运行时控制**——修改会话的审批模式（`POST /session/:id/approval-mode`）、启用或停用工作区工具（`POST /workspace/tools/:name/enable`）、按名称更新工作区 Skill 设置（`POST /workspace/skills/:name/enable`）、生成一个空的 `QWEN.md`（`POST /workspace/init`，仅做机械生成，并不会调用模型；如需 AI 填写，请再调用 `POST /session/:id/prompt`）、经过预算预检后重启单个 MCP 服务器（`POST /workspace/mcp/:server/restart`），或在运行时增删 MCP 服务器而无需重启守护进程（`POST /workspace/mcp/servers`、`DELETE /workspace/mcp/servers/:name`）。默认的免令牌回环监听器可以使用以上全部操作；在其他部署模式下，严格的工作区变更操作还需要运维者凭据。
- **会话回顾**——获取活动会话的一句话「我上次做到哪了」摘要（`POST /session/:id/recap`，SDK 辅助方法 `client.recapSession(sessionId)`）。在声明 `session_recap_cached` 的守护进程上，自动请求（`{"trigger":"automatic"}`）会按未变化的可见对话复用最近一次成功结果，并合并并发的相同生成；省略 `trigger` 则通过快速模型的旁路查询重新生成。两条路径都既不改变主聊天历史，也不影响 SSE 流，因此多个客户端可以同时调用而无需协调。未命中缓存的请求与手动刷新都会消耗模型 token，而且该路由没有速率限制，所以在共享主机上暴露守护进程之前，请先配置令牌（并可选择启用 `--require-auth`）。

## 对外暴露之前

- **默认信任回环地址**——`127.0.0.1:4170` 启动时不启用 bearer 认证，任何能访问它的本地进程都会获得完整的 API 权限，包括以守护进程用户的身份执行代码。在共享或不受信任的主机上，请配合 `--require-auth` 使用固定的 `QWEN_SERVER_TOKEN`。
- **非回环监听器始终要求 bearer 令牌**——可以自行提供令牌，也可以使用启动时打印的临时令牌。自动生成的令牌在重启后会更换，因此需要重复使用的客户端应使用固定令牌。HTTP 不加密；跨越不受信任的网络之前，请配置 TLS。
- **后台启动有两种方式**——需要内置的本地生命周期管理时，使用 `qwen daemon start`；需要服务管理器监管或开机启动时，使用 [systemd / launchd / tmux / nohup 模板](./qwen-serve-deploy-local.md)。
- **令牌持久化需主动开启**——`qwen daemon start --save-token` 会把显式提供的 bearer 令牌存入仅所有者可访问的 sidecar 文件，供 `qwen daemon token` 使用；普通的 `qwen serve` 和自动生成的令牌不使用该文件。参见[运行和管理守护进程](./qwen-serve-manage.zh-CN.md)。
- **多工作区面向单一运维者**——已注册的工作区共享守护进程的 bearer 令牌、监听器、配额和进程故障边界。面向相互独立的用户或安全主体时，请使用多个独立的守护进程，并配合外部编排器；参见[会话与工作区](./qwen-serve-sessions.zh-CN.md)。

完整规则见[访问与安全](./qwen-serve-security.zh-CN.md)；当前会话模型的已知限制见[会话与工作区](./qwen-serve-sessions.zh-CN.md#已知限制)。

## 快速开始

### 1. 启动守护进程（回环，无认证）

```bash
cd your-project/
qwen serve
# → qwen serve listening on http://127.0.0.1:4170 (mode=http-bridge, workspace=/path/to/your-project)
# → qwen serve: trusted loopback mode; local callers have full API access without bearer authentication, including code execution as the daemon user. Use --require-auth with QWEN_SERVER_TOKEN on shared or untrusted hosts.
```

默认绑定 `127.0.0.1:4170`。Bearer 认证处于**关闭**状态，且主监听器受信任，因此任何能访问该端口的本地进程都可以使用完整的运维 API，包括以守护进程用户的身份执行代码。各路由自身的工作区信任、会话归属、`X-Qwen-Client-Id`、权限、功能、校验和资源检查仍然适用。守护进程会把当前工作目录注册为主工作区；可以用绝对路径 `--workspace /path/to/dir` 覆盖，重复该参数可注册更多隔离的运行时。

如需仅提供 API 的守护进程，请禁用 Web Shell。会话、提示、工作区、权限和 SSE 路由保持不变；与 Web Shell 绑定的功能会随之移除：在所有平台上启用本地控制都会被直接拒绝，`/live/*` 路由（以及在 macOS 上设置 `QWEN_SERVE_LIVE_NATIVE_HOST=1` 时的 `/live/host` WebSocket）也不会注册：

```bash
qwen serve --no-web
```

**打开 Web Shell 界面。** 在浏览器中访问 `http://127.0.0.1:4170/`（或使用 `qwen serve --open` 启动守护进程以自动打开），即可使用完整的浏览器终端：聊天、差异、提交历史、工具调用和权限提示。界面由守护进程的根路径提供，与 API 同源。本指南其余部分使用原始 HTTP，方便你直接针对 API 编写脚本。

你可以直接通过 `/pr-watches` 打开或刷新 PR 监视页面，即使守护进程启用了 bearer 保护也可以。页面文档本身是公开的；它的数据请求仍需通过守护进程的常规认证。

如果想用 bearer 令牌而不是默认的免令牌回环方式打开 Web Shell，请使用 `qwen serve --open-with-auth`；参见[带认证启动 Web Shell](./qwen-serve-security.zh-CN.md#带身份验证的-web-shell-启动)。

### 2. 检查运行状态

```bash
curl http://127.0.0.1:4170/health
# → {"status":"ok"}

curl http://127.0.0.1:4170/capabilities
# → {"v":1,"mode":"http-bridge","features":["health","daemon_status","capabilities","session_create",...],"workspaceCwd":"/path/to/your-project"}

curl http://127.0.0.1:4170/daemon/status
# → {"v":1,"detail":"summary","status":"ok","runtime":{...}}
```

`workspaceCwd` 字段给出主兼容工作区，客户端可以据此在 `POST /session` 中有意省略 `cwd`。当前的客户端在明确指定运行时时，应从 `workspaces[]` 中选择受信任的条目，并发送该条目的 `cwd`。
`limits.maxPendingPromptsPerSession` 字段公布当前生效的单会话提示准入上限；`null` 表示未启用该上限。`limits.maxTotalSessions` 公布可选的守护进程级新会话上限；`null` 表示不限。

### 3. 打开会话

```bash
curl -X POST http://127.0.0.1:4170/session \
  -H 'Content-Type: application/json' \
  -d '{}'
# → {"sessionId":"<uuid>","workspaceCwd":"…","attached":false}
```

`cwd` 可以省略，此时路由会回退到守护进程的主工作区。如果提交的 `cwd` 规范化后不对应任何已注册的工作区，会返回 `400 workspace_mismatch`。

在默认的 `sessionScope: 'single'` 下，第二个客户端针对同一个解析后的工作区运行时向 `/session` 发起请求，会得到 `"attached": true`，即两者此时共享该运行时的智能体会话。省略 `cwd` 会解析到主工作区；选择另一个已注册的工作区，则会创建或挂接该运行时独立的默认会话。

### 4. 订阅事件流（先在另一个终端中执行）

```bash
SESSION_ID="<from step 3>"
curl -N http://127.0.0.1:4170/session/$SESSION_ID/events
# → id: 1
#   event: session_update
#   data: {"id":1,"v":1,"type":"session_update","data":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"…"}}}
```

`data:` 行是**完整的事件信封** `{id?, v, type, data, originatorClientId?}`，序列化为单行 JSON。ACP 负载（本例中的 `sessionUpdate` 块）位于信封内的 `data` 字段下。SSE 层的 `id:` / `event:` 行是为 EventSource 客户端提供的便利；相同的值也出现在 JSON 信封中，因此直接使用 `fetch` 的消费方也能拿到。

请在发送提示**之前**打开事件流：SSE 重放缓冲区在默认 8 MiB 的字节预算内最多保留 8000 个事件，其中包括最新的完整命令快照。迟到的订阅者只要游标仍在覆盖范围内，就可以通过 `Last-Event-ID` 追上；更早的游标则需要重新同步。对于单个提示，最简单的做法是先订阅，再让事件实时推送。

事件流会发出 `session_update`（LLM 分块、工具调用、用量）、`permission_request`（工具需要审批）、`permission_resolved`（有人投票）、`model_switched`、`model_switch_failed`，以及终止帧 `session_died`（智能体子进程崩溃，随后 SSE 关闭）和 `client_evicted`（你的队列溢出，随后 SSE 关闭）。

### 5. 发送提示（回到原来的终端）

```bash
curl -X POST http://127.0.0.1:4170/session/$SESSION_ID/prompt \
  -H 'Content-Type: application/json' \
  -d '{"prompt":[{"type":"text","text":"What does src/main.ts do?"}]}'
# → {"stopReason":"end_turn"}
```

第 4 步中的 `curl -N` 会在帧到达时将其打印出来。

## Qwen Live（实验性）

Qwen Live 在所有平台上都通过 Web Shell 运行：浏览器标签页充当麦克风和扬声器（WS `/live/web`），因此请通过 `https` 或 `localhost` 打开 Web Shell，以便使用麦克风。原生 macOS 应用 `Qwen Live Host` 默认关闭；如需试用，请在 macOS 上用 `QWEN_SERVE_LIVE_NATIVE_HOST=1` 启动守护进程，这样开启 Live 时会恢复 `/live/host` WebSocket、`realtime_voice` 能力和 Host 下载。未设置该变量时，已经安装的 `Qwen Live Host.app` 仍然无法连接（守护进程不会注册 `/live/host`）；请退出它并改用 Web Shell。Web Shell 中的设置和用法请参阅 [Qwen Live（实时语音）](./features/qwen-live.md)。

## 深入了解守护进程

| 页面                                                         | 内容                                                                         |
| ------------------------------------------------------------ | ---------------------------------------------------------------------------- |
| [运行和管理守护进程](./qwen-serve-manage.zh-CN.md)           | `qwen daemon start/status/logs/stop/restart/cleanup/token`，守护进程日志文件 |
| [本地启动模板](./qwen-serve-deploy-local.md)                 | systemd、launchd、tmux 和 nohup 监管                                         |
| [访问与安全](./qwen-serve-security.zh-CN.md)                 | 远程访问、bearer 令牌、HTTPS、OAuth 登录、部署威胁模型                       |
| [在手机或平板上使用 Qwen Code](./qwen-serve-mobile.zh-CN.md) | Wi-Fi 配对、手机上的 HTTPS、将 Web Shell 安装为应用                          |
| [通过私有 VPN 用手机访问](./qwen-serve-remote.zh-CN.md)      | 离开家后访问守护进程                                                         |
| [会话与工作区](./qwen-serve-sessions.zh-CN.md)               | 多会话与多工作区、加载和恢复会话、持久性、在远程守护进程上登录               |
| [守护进程下的渠道](./qwen-serve-channels.zh-CN.md)           | 将消息渠道作为守护进程托管的工作进程运行                                     |
| [配置参考](./qwen-serve-config.zh-CN.md)                     | 所有 `qwen serve` 参数、容量和负载限制、截止时间、防护措施、存储位置         |
| [备份与灾难恢复](./backup-recovery.zh-CN.md)                 | 加密快照、OSS、离线 Managed H2 导出、恢复演练、定时目录备份                  |

要构建客户端，请参阅 [DaemonClient TypeScript 快速入门](../developers/examples/daemon-client-quickstart.md)和 [HTTP 协议参考](../developers/qwen-serve-protocol.md)。桥接代码位于 `packages/serve/src/`；SDK 客户端位于 `packages/sdk-typescript/src/daemon/`。
