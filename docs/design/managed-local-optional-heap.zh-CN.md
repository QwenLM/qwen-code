# S5.7f：本地 Managed 控制面的可选堆设置

[English](managed-local-optional-heap.md) | [简体中文](managed-local-optional-heap.zh-CN.md)

**提案，尚未实现，2026-12-31。** 默认仍由 JVM 自适应。仅为个人 managed-only 启动评估一个显式选择的 `-Xms64m -Xmx512m` 档位。实验同时设置了这两个参数。`512m` 只是候选，不是已支持的配置、安全下限或进程内存上限。

## 证据与局限

- [#23366](https://github.com/QwenLM/qwen-code/pull/23366)：一次暖启动回合后，仅调堆组的 Java PSS 比默认组低 205.4 MiB。再加 Serial GC 只多省 14.1 MiB，却出现一次 167.926 ms 的 Full GC。
- [#23394](https://github.com/QwenLM/qwen-code/pull/23394)（[报告](../reports/s57c12.zh-CN.md)）：CPU 自适应时，最大堆从 768 降到 512 MiB，四并发终态 PSS 降低 58.1 MiB，暂停从 13 次增至 18 次。复测默认组的回合耗时中位数就相差 2160 ms。PSS 最低组还改了 CPU 数。
- 本地脱敏 S5.7e（[#23409](https://github.com/QwenLM/qwen-code/blob/ca68c2d1c0bd9227c5ac03c9132c440300f9ec5d/docs/reports/s57e.zh-CN.md)）正序/反序对照：四并发回合后，原启动器和延迟加载版的 Java PSS 相对各自默认组分别降低 228.8/204.6 MiB 和 233.7/309.3 MiB。暂停从 2–3 次增至 21–25 次。原启动器默认组暖启动就绪耗时漂移 13860 ms。不能把调堆收益归给加载方式变化。

这些是 Linux x64 单机模拟模型流量下的快照，不代表峰值、持续容量或延迟保证。不同构建不合并统计。原生内存、Harness、Worker 和并行运行的训练器仍需要余量。

## 现有启动路径

[前台](../../packages/serve/src/support/commands/serve.ts) `qwen serve --managed --managed-only` 和[后台](../../packages/serve/src/support/commands/daemon.ts) `qwen daemon start --managed --managed-only` 最终都进入 `runManagedLocalServe`。[手动重启](../../packages/serve/src/support/commands/daemon-managed.ts)从发现记录重建参数；[更新重启](../../packages/serve/src/managed-local-serve.ts)使用 `updateRestartArgv` 和重建的环境。systemd 下的[独立启动脚本](../../scripts/package-managed-agent-reference.mjs)和[容器](../../packages/managed-agent-server/Dockerfile)直接运行 Java。它们的部署环境独立，JAR 后的参数属于应用。

## 提议的行为

1. 仅作用于个人 managed-only 的 Java 服务端。排除隐含 managed-only 的团队模式、双轨模式、Legacy、独立部署、Harness、Worker、探测、解包和训练。不强制指定 CPU 数或收集器。
2. [managed 配置定义](../../packages/settings/src/config/managed-settings-schema.ts)已有 Java 位置与数据库设置，没有堆选项。优先复用其可信作用域合并规则（SystemDefaults、User、System）和 [Java 查找](../../packages/serve/src/managed-local-runtime.ts)的隔离方式：跳过 Workspace 和环境文件。不复用 `managed.javaHome` 存堆值。每次启动含重启都独立于 Java 选择重新解析。不允许 CLI 或环境变量覆盖，不写发现记录，不热更新。
3. 未配置时参数、缓存键和行为完全不变。只接受精确匹配的获批档位；空值、格式错误、类型不符、未知值或显式堆参数冲突均在拉起 Java 前拒绝。提示配置位置和修正方法，不回显原始输入。不拆分字符串，不透传任意 JVM 参数。继续过滤 `JAVA_TOOL_OPTIONS`、`JDK_JAVA_OPTIONS` 和 `_JAVA_OPTIONS`，它们不参与配置竞争。
4. 首次启动和重试都沿用现有 AOT 判断，在 `-jar` 前只加入一次这对参数。失败后不得静默放宽堆限制。

## CDS 与恢复

[运行时缓存](../../packages/serve/src/managed-local-runtime-cache.ts)以结构版本、服务端摘要及 Java 路径、大小和修改时间为键，不含堆设置。启动后的隔离训练（`-XX:ArchiveClassesAtExit`）保持不变。只有默认 → 候选 → 默认能使用同一归档才复用缓存。等训练完成并重启后，在 `smaps` 核实 `application.jsa` 的 RSS 为正；`-Xshare:auto` 可能跳过共享。若不兼容，暂不开放候选档位，另行决定缓存方案。

保留无归档时的解包 JAR 启动，以及缓存关闭或不可用时的已验证完整 JAR 启动。仅当缓存启动失败且符合现有回退条件时，停止失败子进程、使缓存条目失效，以相同堆和 AOT 选择重试已验证的完整 JAR 一次。最终失败明确报错，不因 OOM 循环重启。

## 上线与验收条件

- 任何自愿试用前，覆盖全部启动和重启路径、缺省和无效输入、作用域冲突、环境过滤、AOT 开关、冷暖启动、缓存损坏及重试。核对 JVM 实际参数、排除范围内的进程和默认行为均符合预期。回滚时移除生效的选择并重启，不删除数据，确认恢复自适应且原会话可用。
- 在多种主机规格上，用相同构建交替顺序做配对实验，反复复测默认组。覆盖 1、4 和更高并发、长上下文、大工作区与持续工具回合。核验请求重叠、工具结果和唯一终态事件。记录就绪耗时、回合延迟 p95/p99、暂停次数/累计/最长时间、Full GC、Java 与整棵进程树的 PSS 和内存峰值。
- 在隔离环境中逐级降低内存限额，覆盖训练、负载与恢复。在声明的支持范围内，OOM、进程被杀、失败或丢失的回合、重启循环均须为零。超出范围后，失败须可诊断，恢复内存余量后须能恢复运行。Java PSS 降幅须可重复且超过基线漂移，整棵进程树峰值不得回退，延迟和 GC 须符合预先约定的预算。否则停止试用；通过也不更改默认值。

## 未决项

是否批准配置名与档位名，具体用什么名称？支持哪些 JDK、主机限额、负载时长、重复次数，以及具体的延迟和暂停预算？正式验收前确定。
