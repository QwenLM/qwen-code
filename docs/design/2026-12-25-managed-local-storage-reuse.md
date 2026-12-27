# Managed Local: does H2 reuse file space?

[English](2026-12-25-managed-local-storage-reuse.md) | [简体中文](2026-12-25-managed-local-storage-reuse.zh-CN.md)

## Question and scope

The reported 0.31.1 run (28 sessions × 5 rounds, 140 Turns) measured 346 MiB open, 365 MiB closed and 7.44 MiB after compacting an offline copy. These are three snapshots, not a growth rate. Can later commits write inside that high-water mark? Does leaving the database open but idle return space to the filesystem?

At `fdbef8eb6408`, Managed Local keeps at least one H2 connection idle. The [probe](../../packages/managed-agent-server/verification/src/test/java/com/alibaba/qwen/code/managedagent/config/ManagedLocalStorageReuseTest.java) uses the production file URL (`MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_ON_EXIT=FALSE;WRITE_DELAY=0`) and `ManagedSchema.initialize` on a new JUnit temporary database. It accepts no database path. It bypasses the pool, Flyway history and the service. This is not a replay of Turns, a concurrency test, or evidence about crash recovery or MySQL.

## Results and decision

2026-12-25, Linux, JDK 21.0.9, Maven 3.9.11, H2 2.4.240, `reuse=true`, `versions=0`, retention 45,000 ms. One run passed in 199 s. Four 47 s idle intervals after burst2, aged1, pin1 and pin2 changed neither file length, page counts nor cumulative writes. After release the oldest version advanced to 1288 during the last interval.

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

From burst2 to released, another 14.40 MiB of writes fit while length fell 20 KiB. The pin held the version floor but did not exhaust free space. Eight batches wrote 23.08 MiB per 1 MiB of payload, excluding setup and maintenance. As a cross-check, sample the test JVM's `/proc/<pid>/io` every 100 ms around pin2: `write_bytes` rose from 25,280,512 to 28,188,672 (22.19× vs H2's 24.13×). This process-wide estimate includes unrelated writes and page-cache effects.

First close took 303 ms, reopen 289 ms. Second close took 194 ms and left 1,650,688 bytes. Offline rewrite took 118 ms excluding copy and validation, saving only 80 KiB more. All four integrity checks passed. Neither close is a guaranteed shrink operation.

**Keep defaults.** Allow headroom for transient writes and maintenance. Do not shorten retention, delay commits, schedule restarts, compact online or replace a live file. One small append workload proves reuse here, not a plateau or unbounded growth. Revisit only with repeated representative Turn traces showing growth beyond live data across retention windows; compare peak disk, write volume, tail latency and fault recovery before changing policy. Recheck internal counters on H2 upgrades.

## Reproduce

From `packages/managed-agent-server` with JDK 21 and Maven 3.8.9+, use a fresh task-local Maven repository. On Linux, pick two allowed CPUs and run off peak. Stop on failure. The file limit is per file (Bash, KiB); allow separate space for dependencies, build output and temporary copies.

```bash
set -e
export JAVA_TOOL_OPTIONS='-XX:ActiveProcessorCount=2 -Xmx1024m'
repo=$(mktemp -d)
ulimit -f 196608
low() { ionice -c3 nice -n 15 taskset -c 44,45 mvn -B -Dmaven.repo.local="$repo" "$@"; }
low -f ../sdk-java/qwencode/pom.xml -DskipTests -Dgpg.skip=true -Dmaven.javadoc.skip=true install
low -pl verification -am -Dtest=ManagedLocalStorageReuseTest -Dqwen.h2.reuse=true -Dsurefire.failIfNoSpecifiedTests=false test
```

Require one executed test, zero skips and non-null `H5` counters. Without the opt-in property the timed workload is disabled. Each batch commits 128 transactions across eight streams in rotation. Each transaction appends one 1,024-byte ASCII JSON payload to `ma_public_event` and updates `ma_event_stream` in the same commit. All events remain live. Two bursts precede two aged batches. For the next two batches, explicitly hold one MVStore version (not a simulated SQL reader), then release it. Each idle interval waits the observed retention time plus two seconds without closing or issuing SQL. Close the last connection, reopen in the same JVM, write again and close. Only then compact a separate copy with `MVStoreTool` without compression.

Check the catalog, event count, IDs, stream assignment, sequences, timestamps, payloads and all eight tails before close, on reopen, after resumed writes and on the rewritten copy. Timing and size are observations, not portable pass thresholds. Reject a run that hits the safety cap. Compare `info.FILE_WRITE_BYTES` deltas within one open interval against 131,072 payload bytes per batch. This includes index and metadata writes, excludes the other logical fields from the denominator, and does not measure device wear. Pages vary in size; live/total page counts are not byte utilization. Space reuse and returning blocks to the OS are different outcomes.
