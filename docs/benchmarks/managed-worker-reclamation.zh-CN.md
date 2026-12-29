# S5.5c-3 · Managed Worker 共享与回收

[English](managed-worker-reclamation.md)

**两个场景中，两个 Workspace 都共享一个物理 Worker。注销最后一个 Workspace 不一定会终止进程。** 在原池中，最后一个槽位注销后 65.005 秒，Worker 仍然存活。接管后，最后一次注销明确要求在池空时关闭进程。两次退出都不能证明系统会自动回收空闲进程。

## 共享 Worker 的生命周期

两个场景各在 Linux 上运行一次，实测提交为 [607147cd423e32f588bad388e8bdaeb0f8d552b7](https://github.com/QwenLM/qwen-code/commit/607147cd423e32f588bad388e8bdaeb0f8d552b7)。实验使用真实的 `managed-runtime-worker` 和两个合成 Workspace A、B，每个场景使用独立的持久化存储。每个场景内，两条注册记录的端点相同。进程句柄与 Worker HTTP 事件的 PID 和进程启动时钟均匹配，并非仅凭 PID 判断。统计内存时，这个进程只计一次。

- **原池。** 两次注销都未请求 `closeIfEmpty=true`。A 注销后，调用 `trimIdleWorker` 没有终止仍在服务 B 的进程。B 注销后，实验特意在下述观察窗口内不调用 trim。随后显式清理空闲 Worker，**从开始 trim 到观察到退出为 20 ms**。
- **接管后。** 两个槽位仍在使用时关闭原 provisioner，Worker 继续存活，新 provisioner 核对两条注册记录后均得到 `READY`。两次注销都请求了 `closeIfEmpty=true`。A 注销未影响 B。B 注销后，**从最后一次 `stopDrained` 返回到观察到退出为 16 ms**，未另行调用 trim。只有在没有活动、正在关闭或正在注册的槽位时，Worker 才会按请求安排关闭。

这两段时间的起点不同，记录的是观察到退出的时间，不能当作精确退出时刻或用于性能比较。两次退出均在最终关闭 provisioner 前得到确认；宿主清理检查未发现残留测试进程。接管过程没有重启 JVM 或服务。

## 原池最后一次注销后的内存

从最后一次 `stopDrained` 返回开始，每隔约 1 秒读取一次 `smaps_rollup`，共采集 66 个非原子样本，期间不再向 Worker 发送请求。

| 经过时间 |     RSS (KiB) |   PSS (KiB) |
| -------- | ------------: | ----------: |
| 首个样本 |        119040 |       49080 |
| 60 s     |        119048 |       48956 |
| 65 s     |        119048 |       48870 |
| 范围     | 119040–119048 | 48692–49697 |

这段 65 秒的观察不能证明进程会永久驻留、存在特定空闲超时或发生内存泄漏。服务停机后的时间不计入该窗口。

## 本次实验中各层的释放行为

1. **会话。** `activateWorkspace(false)` 关闭固定配置的会话访问入口。每个场景都记录到 3 次成功的释放响应。这不等于通过公开会话 API 删除会话。
2. **绑定。** 使用持久化存储时，调用 `provisioner.release()` 后仍可确认绑定，A 仍为 `READY`。仅凭该调用不能认定 Broker 已将绑定置为 `RELEASED`。
3. **Workspace 槽位。** 夹具向 `stopDrained` 传入 `DRAINING` 记录，核对回执及本地 `RETIRED` 状态。注销的是 Worker 上的上下文，不是删除 Workspace 目录。A 注销后，B 仍为 `READY`，新会话在同一进程上再次读到了 B 的文件。
4. **进程。** 在实测提交中，只有 Broker 的 `idleOnly` 路径会在持久化 `RELEASED` 后调用 trim，常规 drain 重载默认不调用。Trim 通过 `process.destroy` 显式终止空 Worker，而不是定时器。夹具未调用公开资源释放 API，也未执行 Broker 数据库状态变更，因此未测量该 API 的耗时。

## 证据边界

夹具在仅有回环网络的隔离环境中直接调用工具，没有使用模型服务。Java 内容断言核对 A、B 在使用相同会话 ID 和文件名时，读取结果只含各自标记；A 注销后再次核对了 B。观察器记录到 40 条 HTTP 完成事件（原池 19 条、接管后 21 条），状态码均为 200。观察器白名单覆盖 V1、V3 和 V4，**未覆盖这些读取使用的 V2 execute 路由**。因此，最初的 HTTP execute 次数检查失败。修正后的限定校验明确确认没有 execute 样本，原始数据未变。文件读取结果以 Java 内容断言和阶段记录为据，没有独立的 HTTP execute 轨迹佐证。
