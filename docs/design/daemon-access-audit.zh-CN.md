# Daemon 访问审计

[English](daemon-access-audit.md) | [简体中文](daemon-access-audit.zh-CN.md)

## 问题与范围

诊断日志会聚合请求，本地 Managed 模式的 Java 服务看到的是 Node 代理。因此 S1 在 `qwen serve`、`qwen serve --managed` 以及纯 `qwen serve --managed --managed-only` 网关的 Node 前门记录直连对端。这是访问历史，不是员工身份或业务操作的证明。共享令牌无法区分个人。反向代理会显示为对端，转发头不参与判断。

## 事件

HTTP 和 SSE 在完成或断开时产生一条 JSONL 终止记录，成功的存活探测除外（`GET`/`HEAD` `/health` 或 `/health/`，以及成功的 `POST` `*/heartbeat`）；未认证的 `/health` 拒绝即使挂载在次级监听器上也会被记录，但不计为认证失败。WebSocket 升级成功后产生相同 UUID 的 `opened` 和 `closed`，握手失败则记录最终结果，上游 5xx 记为错误，101 之后的上游控制面故障记为 `upstream_error`，服务端主动关闭和 WebSocket 关闭码（`ws_<code>`）在直连和 Managed 路径上都保留为 `closeReason`。等待启动的升级请求不会在重放前计为成功。

记录包含 `timestamp`、服务端生成的 `requestId`、`method`、`route`、`transport`、`auth`、`outcome`、`durationMs`，以及可用时的 `sourceIp`、`status` 和 `traceId`。用路由模板或固定分类代替原始路径。不保存查询串、Bearer 值、Cookie、载荷或客户端提供的请求 ID。`none` 表示未观察到认证决策。认证和响应结果分别记录。

## 存储与查询

本地发现记录中同时发布 `auditLogPath` 和 `logPath`。关闭文件日志（`QWEN_DAEMON_LOG_FILE=off`）在 managed-only 模式下同样禁用审计存储：发现记录保留 `logPath` 但省略 `auditLogPath`，`/daemon/audit` 返回 503 `audit_disabled`。异步写入器为稳定运行在当前 Daemon 日志旁创建 `audit.log`，备用运行则写入同级的 `audits/run-<runId>/audit.log` 目录，POSIX 权限为 `0600`；符号链接形式的审计目录会被拒绝。备用保留清理会连同对应运行目录一起删除审计运行目录，旧 run-log 清理也会按相同截止时间删除同级 `audits/<run>` 目录。达到 10 MiB 时轮转，保留一个 `audit.log.1`；已有备份文件不安全时移到 `audit.log.1.foreign` 而不丢弃记录。待写数据限制为 4 MiB，文件系统卡住时 `close` 最多等待 250 ms，超时仍未落盘的排队记录会计入丢弃数。队列溢出、磁盘错误和关闭超时会累计丢弃数，每分钟最多向 stderr 告警一次（关闭超时会立即输出一次），不导致请求失败。本地历史不保证零丢失或防篡改。

`qwen daemon audit --port <port> --lines 50` 读取当前文件，加 `--follow` 可跟随轮转。S2/S3 为两种前门增加进程级 `GET /daemon/audit` 快照和按需加载的 Daemon 状态面板；纯 managed-only 模式将同一面板挂载到“本地服务状态”弹窗中，该网关的发现记录也会发布 `auditLogPath`。接口要求主监听器管理权限、直连回环对端和本机 Host（包括 `127/8` 回环别名），拒绝转发和跨站请求。请勿代理此路由：剥离转发头的本机代理可能看起来像本机请求。响应禁止缓存。仅返回本次运行最近 500 条事件（最新在前）与文件丢弃计数。关闭文件日志也会关闭此视图。不暴露文件路径、关联 ID 或此前运行记录。面板仅在同源回环目标上挂载；IP 概览明确标注覆盖窗口内的全部记录并显示快照时间，刷新时在新响应到达前保留已有行。存储不可用（404/503）时显示独立的不可用提示；Inbox 提醒读取在预期的禁用或拒绝状态（403/404/503）下静默清空，仅在异常响应或传输失败时显示失败提示，且不展示缓存或被拒响应体。在客户端按 IP、远程对端或认证拒绝筛选并分页。验证其他监听器与非本机对端被拒、重启隔离和界面刷新、空状态、错误状态。

## 在线访问与本机提醒

S4 独立于 500 条历史记录统计在线 SSE 和 WebSocket 连接。IP 概览反映可见窗口，不代表人数；刷新后过滤结果变少时收敛分页索引。S5 在进程内保留最近 20 条提醒。提醒和失败计数按归一化远程前缀（IPv4 `/24`、IPv6 `/64`）聚合，记录和提醒本身保留完整观测地址，回环豁免优先判断。同一远程前缀首次通过认证并成功访问，或 60 秒内认证失败五次时触发提醒。成功后清空失败记录，重复失败提醒冷却十分钟。最多保留最近观察到的 1024 个远程对端，淘汰或重启后重新识别。Event Inbox 使用相同管理权限检查和 `?alerts=1`，不向工作区发布。验证断开清理、去重和仅本机可见性。

## 验证与验收

用隔离监听器对比认证成功与拒绝请求、伪造的转发头、SSE 断开以及普通和 Managed WebSocket 握手。验证每个请求只有一条终止记录、对端与认证正确、不含秘密值、轮转有上限、拒绝不安全文件，且 CLI 正确选择实例。
