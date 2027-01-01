# 本机作为 Personal Worker

[English](managed-local-personal-worker.md) | [简体中文](managed-local-personal-worker.zh-CN.md)

## 问题与范围

管理远端节点并不会启动本机 Worker。为 managed-local 增加可选 Worker，不涉及任务委派、新 Gateway 协议或 Java 变更。

## 设计

Web Shell 本地运维面板通过鉴权的进程级 `GET /managed/local/worker` 和 `POST /managed/local/worker/{pair,start,stop,disconnect}` 管理，仅支持本机回环访问。必须指定绝对目录及一次性注册令牌，Shell 默认关闭。目录授权包含写权限。更改授权需断开再配对。断开删除本机凭据，不注销远端节点。

`packages/serve` 为每个托管数据目录管理一个 CLI 子进程。令牌仅通过 stdin 传递，不放入 argv。复用 `packages/cli` 的 Worker 策略，私有配置独立于 CLI 默认配置。变更串行执行。配对不启动，启动即开启自动启动，显式停止则关闭自动启动。服务退出停止子进程但保留偏好。分别展示进程状态和网关连接状态。仅当前子进程近期收到网关确认才能判定已连接。进程异常退出后需要手动启动或重启服务。故障不得影响本地会话或泄露凭据。

控制端仅在配置可信且地址受支持的 Gateway 时开放同源 `/v1/personal-workers` 管理操作白名单：`https://`，或回环 `http://`（`localhost`、IPv6 `::1` 或 IPv4 `127.0.0.0/8`）。只有本机回环启动的官方内置 Gateway 会获得 Java 运维凭据；自定义启动入口和外部 Gateway 不会获得。若显式提供了管理令牌但无法启用同源管理（自定义入口、非回环/非 HTTPS 地址或带路径前缀的地址），本地服务和会话继续运行并打印不含敏感信息的警告。操作要求主运行时凭据。租户、操作者和管理凭据由服务端提供，浏览器不提供也不接收内部凭据。代理精确转发 `GET /v1/personal-workers/pairings/:id/node` 状态查询，非 2xx 上游错误返回结构化的 `{ error: { code, message } }`，避免配对失效错误码被误当成不支持的路由。列表中的工作区只返回经 Java 确认存在的记录；Java 查询失败时列表请求返回错误，而不是静默丢失已绑定项。配对对话框中，未手动修改的地址使用校验过的 Gateway 地址，用户明确修改后的地址用于生成配对命令。

创建工作区需要控制端本地 Java 服务确认，不能仅以 Gateway 记录为准。Gateway 响应在使用前会规范化并校验：工作区 ID 必须由物理键推导，虚拟挂载根必须为 `/personal/<workspaceId>`，路径和标识符须格式合法，租户和操作者须与服务端配置一致，且记录须与请求的节点和规范路径匹配。若 Java 缺少该工作区，控制端使用本机回环运维凭据，幂等注册并物化经过校验的 Gateway 记录，再要求 Java 可见后才返回成功。配对接受相同的 HTTP 回环范围，其他地址仍须 HTTPS。损坏的私有配置可通过重新配对替换；Worker 子进程的主目录指向隔离的私有配置目录。

托管 Worker 在父进程 IPC 连接断开时退出，启动时通道已关闭也同样中止，避免替换后的控制端仍留下旧 Worker 重连。WebSocket `welcome` 中的节点或连接身份不匹配时会被拒绝，不会计为已建立连接；后续重复 `welcome` 会被忽略。Worker 请求长时间未完成会在有限超时后中止，使管理状态轮询能够恢复。Worker 进程异常退出仍需手动恢复。

目录授权不保证本地和远端串行写入。并发编辑请使用独立目录或 Git worktree。Shell 命令以本机用户身份执行，不受目录沙箱限制。

## 验收

验证两个托管入口、鉴权、配对、启停、重启、断开、错误处理及独立 CLI 隔离。无待定协议问题。
