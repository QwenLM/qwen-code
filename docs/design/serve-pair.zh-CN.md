# 本机 serve 启动对照

[English](serve-pair.md) | [简体中文](serve-pair.zh-CN.md)

## 目的与用法

[交互与无头启动基准](2026-09-25-startup-benchmark-harness.md)测量客户端启动，[Managed 冒烟测试](../../scripts/run-managed-local-smoke.mjs)验证功能。两者均不对照旧 Daemon 和独立 Managed 网关。本[脚本](../../scripts/startup-benchmark/serve-pair.mjs)按需运行，复用已有 Linux 进程采样、启动行解析及 JAR 定位逻辑。不设 CI 门禁或性能目标。

需要 Linux、`/proc`、`/usr/bin/bwrap`（Bubblewrap，允许创建用户、网络和 PID 命名空间）、独立 JDK 21（`JAVA_HOME`）、Node 22+ 和已安装的工作区依赖。先准备同版本本地产物。若本机已缓存 Maven 依赖及匹配的 Java SDK：

```sh
npm run build && npm run bundle
mvn -o -f packages/managed-agent-server/pom.xml -pl server-local -am -Pmanaged-local-aot package -DskipTests -Dcheckstyle.skip=true -Dspotbugs.skip=true
node scripts/startup-benchmark/serve-pair.mjs
```

## 口径与限制

- 一份 JSON 报告，顺序为 legacy 冷、legacy 暖、managed-only 冷、managed-only 暖。冷启动使用全新的项目、HOME、QWEN_HOME 和数据目录；暖启动在关停后复用同模式的磁盘状态，另起新进程。每次都有新的 `/tmp`。脚本在采样前一次性复制 Managed 运行时产物并以只读方式挂载，这部分不计入 `readyMs`。计时启动不含下载或构建，也不复用 JVM；主机不重启，也不清理页缓存。Managed 冷启动的 `readyMs` 包含 CLI 解包 JAR 和建立启动缓存的时间；即使 CDS 训练未完成，暖启动也可复用该缓存。固定顺序和系统负载可能引入偏差，建议在空闲主机重复运行并保留原始样本。
- 两组均在空项目下使用同一 bundle 的 `serve --hostname 127.0.0.1 --port 0`。Managed 追加 `--managed --managed-only --managed-data-dir /state/data`，其工作区不等同于旧模式的工作区绑定。`readyMs` 用单调时钟，从创建 CLI 进程前到模式对应启动行出现后 `/health` 首次返回 HTTP 200 且 `status: ok`。仅 Managed 探针使用启动行中的临时 Bearer 令牌，只访问回环且不跟随重定向。计时包含探针开销，仅表示入口可用，不代表模型回合、工作进程容量或界面渲染。
- `idleMs`（无业务负载 5000 ms）后，`idleRssMiB` 汇总 CLI 及其进程树的 `/proc` VmRSS，包括采样时在树中的 Java 和工作进程。`processes` 是枚举到的进程数。不计观察器和沙箱。共享页重复计算，进程并发退出可能导致低估。不是 PSS、峰值或长期稳态。采样后再次探活。

对 Managed 而言，“空闲”仅表示没有用户负载，不代表 JVM 空闲。就绪后 5 秒的快照会计入仍在运行的后台应用 CDS 训练 JVM。本机三次观测中，归档在就绪后 16.6–19.0 秒才可用（中位数 17.5 秒）。关停可能取消尚未完成的训练。暖启动复用磁盘状态，但不保证命中 `application.jsa`。默认运行到此快照为止。

## 可选的应用 CDS 观测

运行 `node scripts/startup-benchmark/serve-pair.mjs --post-cds`，仅为 Managed 样本追加 `cds`。就绪计时和 5 秒快照不变。延长冷启动观察可能改变暖启动继承的磁盘状态，两种测法不可混合统计。

- 冷启动：额外等待最多 60 秒，检查服务缓存中与解包目录 `app/` 同级的非空 `application.jsa`。在全新状态下，启动器只在训练成功退出后发布它。确认进程树中已无训练进程后，记录 `archivePresent: true`、`training: completed`、`afterReadyMs`、`rssMiB` 和 `processes`，再探活。这是第二张快照，不是稳态。`timeout` 返回 `training: timeout` 与观测到的 `archivePresent`（`true` 或 `false`）；`unknown` 返回 `archivePresent: null`。两者都不提供第二次测量值。
- 暖启动：分开报告观测时的 `archivePresent` 和 `hit`。只有服务 JVM 的 `/proc/<pid>/smaps` 中该归档精确路径的 `archiveRssKiB` 为正才算命中。零表示未观察到驻留，不说明原因。启动参数和缓存元数据均不能证明命中。证据缺失（包括无法唯一识别服务或无法读取映射）时，未知值为 `null`。不等待暖启动重新训练。

## 隔离与验收

每次启动使用独立 PID 命名空间、仅有回环的网络命名空间、白名单环境、只读构建输入和一个可写的临时状态挂载点。不需要宿主 Daemon 发现、凭据或外部端点。无法隔离则不运行。关停发 SIGTERM，30 秒后强制终止；单个沙箱限时 210 秒用于回收，不用于评分。CLI 以非零状态退出或被信号终止（包括 SIGKILL）时，整轮中止，避免将崩溃恢复计为暖启动。命名空间销毁覆盖脱离进程组的子进程。中断会停止整轮；不可捕获的强杀可能遗留临时文件。

运行 `npm run test:scripts:unit -- scripts/tests/serve-pair.test.js`。验证四个健康样本、不输出令牌和服务原始日志、正常结束或中断后无残留进程。遇到混合 Managed 启动行、探针失败或缺前置条件时不应输出虚假测量值。
