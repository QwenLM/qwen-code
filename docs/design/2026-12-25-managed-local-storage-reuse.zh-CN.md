# Managed Local：H2 会复用文件空间吗？

[English](2026-12-25-managed-local-storage-reuse.md) | [简体中文](2026-12-25-managed-local-storage-reuse.zh-CN.md)

## 问题与范围

已有的 0.31.1 样本（28 会话 × 5 轮，140 Turn）运行时 346 MiB，关闭后 365 MiB，离线副本压实后 7.44 MiB。这是三个快照，不是增长率。后续提交能否在已有文件高水位内写入？保持连接但停止写入，空间会还给文件系统吗？

在 `fdbef8eb6408`，Managed Local 至少保留一个 H2 空闲连接。[基准](../../packages/managed-agent-server/verification/src/test/java/com/alibaba/qwen/code/managedagent/config/ManagedLocalStorageReuseTest.java) 在全新 JUnit 临时库上使用生产文件 URL（`MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_ON_EXIT=FALSE;WRITE_DELAY=0`）和 `ManagedSchema.initialize`，不接受数据库路径。它绕过连接池、Flyway 历史和服务层，不是 Turn 回放、并发测试，也不能证明崩溃恢复或 MySQL 行为。

## 结果与决策

2026-12-25，Linux、JDK 21.0.9、Maven 3.9.11、H2 2.4.240，`reuse=true`、`versions=0`，保留期 45,000 ms。单次运行 199 秒通过。在 burst2、aged1、pin1、pin2 后分别静置 47 秒，文件长度、页数和累计写入均未变。释放后最老版本在最后一次静置期间推进至 1288。

```text
phase     events  file(B)   live/pages  oldest/current  written(B)  batch(ms)
seed           0  10928128   144/4861     496/496       10928128    -
burst1       128  13819904   230/7237     628/628       13819904    444
burst2       256  16945152   318/9920     760/760       16945152    303
aged1        384  16924672   412/5830     892/892       19730432    398
aged2        512  16924672   499/7429    1024/1024      22704128    301
pin1         640  16924672   598/10568   1024/1156      25608192    187
pin2         768  16924672   689/12631   1024/1288      28770304    592
released     896  16924672   783/12811   1420/1420      32047104    151
reopened     896  13774848   763/8481    1424/1424         40960    -
resumed     1024  13774848   858/11680   1556/1556       3125248    151
checked     1024   1568768   799/799     1560/1560             0    -
```

从 burst2 到 released 又写了 14.40 MiB，文件长度反而减少 20 KiB。固定版本限制了版本下界，但未耗尽空闲空间。八批合计每 1 MiB 载荷写入 23.08 MiB，不含初始化和维护。交叉核对时，在 pin2 前后每 100 ms 采样测试 JVM 的 `/proc/<pid>/io`，`write_bytes` 从 25,280,512 增至 28,188,672（22.19 倍，H2 为 24.13 倍）。进程级估算包含其他写入，受页缓存影响。

首次关闭 303 ms，重开 289 ms。第二次关闭 194 ms，剩余 1,650,688 字节。离线重写 118 ms，不含复制、校验，只再节省 80 KiB。四次完整性校验均通过。两次关闭结果都不保证关闭一定缩文件。

**保留默认值。** 为瞬时写入和维护预留空间。不缩短保留期、不延迟提交、不定时重启、不在线压实、不替换运行中的文件。单次小规模追加负载证明这里发生了复用，不能断言进入平台期或无限增长。只有多次代表性 Turn 轨迹显示跨保留期增长持续超出有效数据时才重新评估；改变策略前比较磁盘峰值、写量、尾延迟和故障恢复。升级 H2 时重新核对内部计数器。

## 复测

在 `packages/managed-agent-server` 下使用 JDK 21、Maven 3.8.9+ 和任务独占的新 Maven 仓库。Linux 上挑两个允许使用的核，错峰执行，失败即停。文件限制针对单个文件（Bash，KiB），依赖、构建产物和临时副本需另留空间。

```bash
set -e
export JAVA_TOOL_OPTIONS='-XX:ActiveProcessorCount=2 -Xmx1024m'
repo=$(mktemp -d)
ulimit -f 196608
low() { ionice -c3 nice -n 15 taskset -c 44,45 mvn -B -Dmaven.repo.local="$repo" "$@"; }
low -f ../sdk-java/qwencode/pom.xml -DskipTests -Dgpg.skip=true -Dmaven.javadoc.skip=true install
low -pl verification -am -Dtest=ManagedLocalStorageReuseTest -Dqwen.h2.reuse=true -Dsurefire.failIfNoSpecifiedTests=false test
```

要求实际执行一例、零跳过，`H5` 计数器非空。不显式开启时禁用耗时负载。每批轮转八条流提交 128 个事务，每个事务向 `ma_public_event` 追加一条 1,024 字节 ASCII JSON 载荷并在同一次提交中更新 `ma_event_stream`。保留全部事件。先连续写两批，再跨保留期写两批。随后显式持有一个 MVStore 版本（不模拟 SQL 读者）写两批，再释放。每次静置等待实测保留期加两秒，不关闭连接，不执行 SQL。关闭最后一个连接，在同一 JVM 重开、续写并关闭。此后才用 `MVStoreTool` 对独立副本做不启用压缩编码的压实。

关闭前、重开后、续写后和重写副本上均校验目录结构、事件总数、ID、所属流、序号、时间戳、载荷和八条流尾。耗时和体积是观测值，不是跨环境通过阈值。触及安全上限的运行不予采信。在同一打开区间内，以 `info.FILE_WRITE_BYTES` 差值除以每批 131,072 字节载荷。分子含索引和元数据写入，分母不含其他逻辑字段，不能表示设备磨损。页大小不一，有效页/总页数不等于字节使用率。内部空间复用和向操作系统归还块是两回事。
