# Managed Local H2 诊断

[English](managed-local-db-diagnostics.md) | [简体中文](managed-local-db-diagnostics.zh-CN.md)

## 缺口与范围

0.31.1 在 28 并发下曾需 JVM 插桩才测得提交 P95 为 75 ms。连接池指标只显示当前等待人数，不能反映耗时；JDBC span 依赖活跃追踪。只观测文件 H2，不改 MySQL、URL、连接池生命周期、事务、列表查询、调度和 HTTP 接口。

## 采集与使用

启动 Managed Local 时设置 `QWEN_MANAGED_AGENT_TELEMETRY_METRICS_EXPORT_ENABLED=true` 和 `QWEN_MANAGED_AGENT_TELEMETRY_OTLP_METRICS_ENDPOINT=http://127.0.0.1:4318/v1/metrics`，指向可信的本地 OTLP HTTP 接收端。这会启用现有服务端指标流，不仅是数据库指标。无需开启追踪。移除开关后重启即关闭。

仅开启时，`ManagedLocalConfiguration` 在连接池初始化前安装 `ManagedLocalDbDiagnostics`。`ManagedTelemetryConfiguration` 的 Druid 绑定器将其接入 Micrometer。从绑定时起读取计时器的次数和总耗时（包括失败）：

- `managed.local.db.execute`：JDBC 执行、查询、更新和批处理调用，每批计一次，不含结果消费。
- `managed.local.db.commit`：显式 JDBC 提交，不含回滚或隐式提交。读取进程内滑动窗口的近似 P95，不是集群分位数。
- `managed.local.db.acquire`：从池中获取连接，包含等待、校验及建连，不只是排队时间。

开启追踪时，`execute` 还包含追踪过滤器解析 SQL 的耗时，`commit` 也包含同步结束 span 的耗时；比较 H2 延迟时应保持追踪配置一致。

`managed.local.db.file.bytes` 只在读取指标时获取 MVStore 主文件大小，不跟随末级符号链接。不可用为 NaN 而非零。诊断本身不解析 SQL、不新增查询与线程、不增加诊断标签；指标不含 SQL 正文、参数、路径或密钥。只有提交配置客户端分位数。关闭时不增加过滤器或文件探测。

## 验收

使用私有临时文件 H2 运行 `ManagedLocalDbDiagnosticsTest`。检查开关接线、精确增量、失败 SQL、回滚、池耗尽、分位数、安全文件指标及有界元数据。单独对照开关两组预热查询，耗时不作为 CI 阈值。历史 P95 仅为背景，不是目标。无待决事项。
