# Daemon 访问审计

[English](daemon-access-audit.md) | [简体中文](daemon-access-audit.zh-CN.md)

## 问题与范围

诊断日志会聚合请求，本地 Managed 模式的 Java 服务看到的是 Node 代理。因此 S1 在 `qwen serve`、`qwen serve --managed` 以及纯 `qwen serve --managed --managed-only` 网关的 Node 前门记录直连对端。这是访问历史，不是员工身份或业务操作的证明。共享令牌无法区分个人。反向代理会显示为对端，转发头不参与判断。

## 事件

HTTP 和 SSE 在完成或断开时产生一条 JSONL 终止记录，成功的 GET `/health` 探测除外。WebSocket 升级成功后产生相同 UUID 的 `opened` 和 `closed`，握手失败则记录最终结果。等待启动的升级请求不会在重放前计为成功。

记录包含 `timestamp`、服务端生成的 `requestId`、`method`、`route`、`transport`、`auth`、`outcome`、`durationMs`，以及可用时的 `sourceIp`、`status` 和 `traceId`。用路由模板或固定分类代替原始路径。不保存查询串、Bearer 值、Cookie、载荷或客户端提供的请求 ID。`none` 表示未观察到认证决策。认证和响应结果分别记录。

## 存储与查询

本地发现记录中同时发布 `auditLogPath` 和 `logPath`。关闭文件日志时不生成审计文件。异步写入器在当前 Daemon 日志旁创建 `audit.log`，包括备用运行目录，POSIX 权限为 `0600`。达到 10 MiB 时轮转，保留一个 `audit.log.1`。待写数据限制为 4 MiB。队列溢出和磁盘错误会累计丢弃数，每分钟最多向 stderr 告警一次，不导致请求失败。本地历史不保证零丢失或防篡改。

`qwen daemon audit --port <port> --lines 50` 读取当前文件，加 `--follow` 可跟随轮转。S2/S3 为两种前门增加进程级 `GET /daemon/audit` 快照和按需加载的 Daemon 状态面板；纯 managed-only 模式将同一面板挂载到“本地服务状态”弹窗中，该网关的发现记录也会发布 `auditLogPath`。接口要求主监听器管理权限、直连回环对端和本机 Host（包括 `127/8` 回环别名），拒绝转发和跨站请求。请勿代理此路由：剥离转发头的本机代理可能看起来像本机请求。响应禁止缓存。仅返回本次运行最近 500 条事件（最新在前）与文件丢弃计数。关闭文件日志也会关闭此视图。不暴露文件路径、关联 ID 或此前运行记录。在客户端按 IP、远程对端或认证拒绝筛选并分页。验证其他监听器与非本机对端被拒、重启隔离和界面刷新、空状态、错误状态。

## 在线访问与本机提醒

S4 独立于 500 条历史记录统计在线 SSE 和 WebSocket 连接。IP 概览反映可见窗口，不代表人数。S5 在进程内保留最近 20 条提醒。远程地址首次通过认证并成功访问，或 60 秒内认证失败五次时触发提醒。成功后清空失败记录，重复失败提醒冷却十分钟。最多保留最近观察到的 1024 个远程对端，淘汰或重启后重新识别。Event Inbox 使用相同管理权限检查和 `?alerts=1`，不向工作区发布。验证断开清理、去重和仅本机可见性。

## 验证与验收

用隔离监听器对比认证成功与拒绝请求、伪造的转发头、SSE 断开以及普通和 Managed WebSocket 握手。验证每个请求只有一条终止记录、对端与认证正确、不含秘密值、轮转有上限、拒绝不安全文件，且 CLI 正确选择实例。
