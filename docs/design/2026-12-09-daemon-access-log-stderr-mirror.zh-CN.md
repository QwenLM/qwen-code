# Daemon 访问日志的 stderr 镜像策略

[English](2026-12-09-daemon-access-log-stderr-mirror.md) | [简体中文](2026-12-09-daemon-access-log-stderr-mirror.zh-CN.md)

- **状态：** 已实现
- **日期：** 2026-12-09
- **Issue：** [QwenLM/qwen-code#19603](https://github.com/QwenLM/qwen-code/issues/19603)
- **范围：** `qwen serve` daemon logger 对常规 HTTP 访问记录的 stderr 镜像

## 问题

访问日志中间件为每个未被排除或聚合的 HTTP 请求打一条 `request completed`：状态码低于 400 用 INFO，达到或超过 400 用 WARN。（`304` 重验证后来改为周期汇总——见[访问日志的 304 轮询聚合](2026-12-09-access-log-304-aggregation.md)。）`DaemonLogger` 的 tee 在所有日志模式下都无条件把每条 `info` / `warn` / `error` 记录镜像到 stderr。

自带轮转的文件 sink 是有上限的（活动文件 10 MiB，四个归档）。外部守护进程的捕获文件没有：`launchd`、`systemd`，或 `qwen serve > ~/qwen-serve.log 2>&1` 这类 shell 重定向会一直追加。在一台运行中的 v0.29.7 daemon 上（8 个已注册工作区、一个打开的 Web Shell 客户端），该捕获文件达到 442.3 MB，绝大部分是常规 INFO 访问记录。

在后续聚合之前，空载轮询低于访问日志令牌桶的阈值（突发 60、每秒补充 2 条），所以令牌桶不会折叠它：每 10 秒约十条 `304` 响应，加上 5 秒周期的状态轮询，每条都产生独立记录，并且每条都被镜像。上文链接的聚合设计已经取代了这种逐请求 `304` 行为。

## 决策

stderr 镜像策略由 daemon logger 自己拥有。当 stable 文件 sink 健康且仍在接收文件记录时，常规访问记录只写文件。发射方用 `info(message, ctx, { accessLog: true })` 显式选择加入；策略读的是这个 flag，而不是消息文本，因此打到同样文字的无关调用方仍保留 stderr 副本。文件记录本身不变。

| 记录                                                 | logger 状态                       | stderr | 文件 |
| ---------------------------------------------------- | --------------------------------- | ------ | ---- |
| INFO `request completed` / `access polls aggregated` | `stable`、health `ok`、正在接收   | 否     | 是   |
| INFO `request completed` / `access polls aggregated` | `stable`、health `degraded`       | 是     | 是   |
| INFO `request completed` / `access polls aggregated` | `stable`、`close()` 之后          | 是     | 否   |
| INFO `request completed` / `access polls aggregated` | `fallback`                        | 是     | 是   |
| INFO `request completed` / `access polls aggregated` | `stderr-only`（退出或初始化失败） | 是     | 否   |
| WARN / ERROR `request completed`（状态 >= 400）      | 任意                              | 是     | 是   |
| 其它任何 INFO / WARN / ERROR 记录                    | 任意                              | 是     | 是   |

「health `ok`」就是公开的 `getStatus().health`，即完全没有任何 logger issue（`init_failed`、`rotation_failed`、`retention_failed`、`queue_overflow`、`write_failed`、`lease_compromised`）。因此一次无关的启动期清理失败会让镜像继续保留。这是刻意的：对文件副本的任何疑虑都恢复 stderr 副本，使该策略不会藏起 daemon 能观察到的丢失。

`close()` 之后 logger 停止接收文件副本，但结构化 stderr 调用仍可用，所以迟到的访问记录仍会到 stderr，而不是凭空消失。

emit 时刻的健康并不构成全部保证。文件副本是在镜像判定之后才提交的，而 sink 仍可能拒收或丢掉它：pending 队列可能溢出，poisoned 或租约受损的 sink 会拒绝变更，append 可能失败或返回 `dropped`。因此被抑制的记录带一个丢弃点补发——`submitFileRecord` 接收一个 `onLost` 回调，当记录被同步拒收、或结算结果不是 `written` 时，补发同一份 stderr 行。表格第一行描述的是健康结果；只要运行中的 daemon 观察到文件副本没落地，该记录就会到 stderr，而不是从两个 sink 同时消失。丢失计数（`droppedRecords`、`droppedBytes`、issue 告警）不变。该保证以进程存活为界：进程退出时仍在 pending 队列里的记录没有第二份副本（见「约束与风险」）。

这个选择加入是 `info` 的可选第三参，因此 `warn`、`error`、`raw` 与所有既有调用点都保持原签名，不传它的调用方完全不受影响。由于只有 `info` 接受它，WARN 与 ERROR 记录根本不可能被抑制——这条保证是结构性的，而不是又一条策略条件。更早的一版曾按共享的消息字面量判定；那会让任何 `info('request completed', …)` 无论发射方是谁都只写文件，对下一个作者是隐形的。改成 flag 只花一个可选参数，就消除了这层耦合。它也让显式的 `level !== 'INFO'` 条件变成冗余——没有任何调用路径能在非 INFO 记录上带上该 flag——因此删掉了这一项，而不是留一条无法测试的守卫。

这就把[最初 daemon logger 设计](2026-05-26-daemon-logger-design.md)中「daemon 日志是 additive、绝不替代」的规则，收窄到恰好两个选择加入的访问 INFO 记录类：逐请求 `request completed` 与汇总 `access polls aggregated`。其它所有 stderr 写入都保留。

## 范围边界

- 不改访问日志令牌桶、它的排除项（`GET /health`、`POST */heartbeat`、成功的 `GET */events`）、五个抑制计数器，以及 WARN `access logs suppressed` 汇总。
- 不改文件格式、记录截断、轮转、保留、租约，以及 daemon status 载荷。
- 不新增环境变量、配置项或 CLI flag。`QWEN_DAEMON_LOG_FILE=0|false|off|no` 仍选择 `stderr-only`，该模式下每条访问记录都保留 stderr 副本。
- Issue 第 2 点（免打或聚合稳态 `304` 记录）不在本次范围内，已另由[访问日志的 304 轮询聚合](2026-12-09-access-log-304-aggregation.md)实现。分诊否决了「直接丢掉 304」，因为它是客户端正常轮询的信号；后续改动改为聚合。

## 约束与风险

- 习惯 tail stderr 看访问记录的运维人员要改读文件：`tail -F ~/.qwen/debug/daemon/daemon.log`，并在轮转后重新打开该路径名。
- 抑制在运行中 daemon 能观察到的两个点上都是 fail-open 的：degraded 的 stable 运行在 emit 时刻恢复镜像，被拒收或丢失的文件副本在丢弃点补发该记录。
- 退出窗口是「只写文件」这一选择的刻意代价。被抑制记录的唯一副本在 append 结算前只存在于内存 pending 队列里。若进程先退出——SIGKILL 或 OOM、二次信号在 250 ms flush 预算后强制退出、或 sink 卡住使 `close()` 撞上 2 s 排水预算后 `process.exit()`——该记录在两个 sink 都缺席。改动前那份无条件同步 stderr 副本能在这种退出中存活。没有任何代码能覆盖 SIGKILL，因此该保证写成有界而非绝对；被杀前最后几条请求可能两处都查不到，且 `droppedRecords` 不计它们。
- stderr 自身也会失败。`process.stderr.write` 在 EPIPE 或描述符关闭时抛错，捕获文件写满时也可能失败，而 logger 对普通记录并不吞掉它。两个后果都是实测而非推断。对被抑制的记录，本次改动严格更安全：文件副本的提交不再伴随 emit 时刻的 stderr 写，所以抛错的 stderr 不会再让记录失去文件副本——改动前 emit 写在前，它一抛错就整个放弃了文件提交。剩下的暴露是「文件副本丢失**且**补发的 stderr 写也失败」的记录；此时两个 sink 都没了，这与无条件 tee 在两次写都失败时的结果相同。补发写加了保护，使断掉的 supervisor 管道不会把一次日志调用变成请求路径里的异常。
- 有一处既有的 stderr 写仍然无保护，且不在本次范围内：丢弃会计里那条一次性的 `daemon log queue limit reached` 横幅。该横幅上的 stderr 抛错会传播出日志调用，与改动前完全一致。
- issue 在一个运行内是累积的（`issues` 只增不减），所以一次瞬时的 `rotation_failed`、`queue_overflow` 或启动期 `retention_failed`，会让该 daemon 余生恢复逐请求镜像。该优化是按运行生效、不会自愈；清除 issue 会改变公开的 `logHealth` / `logIssues` 语义，而本次改动明确不动它。运维可凭 `logIssues` 与 status 的 `daemon_log_degraded` 字段判断优化已关闭。
- 补发的副本在「得知丢失」时才写，对已入队的记录来说，这会排在它后面入队的记录之后。只有被抑制的访问记录可能这样重排；其它记录都保持同步 stderr 顺序，正如[最初 daemon logger 设计](2026-05-26-daemon-logger-design.md)所要求。
- 补发只属于被抑制的记录。`raw()` 不传 `onLost`，所以被丢弃的子进程 stderr 记录或文件丢弃汇总只计数、不补发。这说的是**日志记录**，不是子进程的输出本身：bridge 的 stderr forwarder 会先把每一行子进程输出自己写进 `process.stderr`，再交给 `raw()`，因此话多的 ACP 子进程仍是外部捕获上的无界生产者，本次改动不处理它。
- 策略按发射方的按次选择加入判定，而不是按消息文本。`info` 只增加一个可选参数；`warn`、`error`、`raw` 与所有既有调用点都保持原签名。

## 验证

单元覆盖在 `packages/cli/src/serve/daemon-logger.test.ts`（`access-log stderr mirror policy`，17 例）：健康 stable sink 上只写文件、只写文件的记录仍保留 trace 上下文、WARN 与 ERROR 访问记录仍镜像、degraded stable 恢复副本、fallback 保留副本、退出文件日志保留副本、`close()` 之后保留副本。四例覆盖丢弃点补发：sink 失效后的第一条记录、触发队列溢出的那一条、sink poisoned 时已在队列里的记录，以及被失败轮转丢弃的记录。一例钉住健康条件的广度——文件仍可写时的启动期 `retention_failed` 也会恢复镜像，而只判 `write_failed` 的条件做不到。一例钉住补发的适用范围：emit 时已镜像的记录，即使文件副本被丢弃，也只上 stderr 恰好一次，且保持 emit 顺序。三例覆盖评审的第二条保留意见：不带 flag 打到同样消息文本的无关调用方仍镜像、抛错的 stderr 写不会让被抑制记录失去文件副本、补发里抛错的 stderr 写不会传播给调用方。

接缝本身由 `packages/cli/src/serve/server/access-log.stderr-mirror.test.ts` 覆盖：把真实中间件装到真实 `initDaemonLogger` logger 上，stderr 用捕获 sink。20 条常规请求加一条 404 → stderr 零访问 INFO、一条 WARN，文件 21 条全在；退出文件日志那一臂把 3 条常规请求全部放回 stderr 且不创建文件；fallback 家族 3 条全镜像且同样落文件。去掉发射方的 `{ accessLog: true }` 会打红第一例，报 20 条访问行回到 stderr——正是本 issue 要防的回归，且是在接线处而非策略处被抓到。

每个策略条件与每条补发路径都有区分性用例，并已在最终代码形状上复跑。一次删掉一个镜像条件，恰好打红对应用例；删掉整个补发，恰好打红那四条丢弃点用例；只删异步结算回调，打红三条异步用例而同步溢出用例仍绿；把健康条件收窄成 `write_failed`，只打红广度那一例；无条件传补发回调，只打红「恰好一次」那一例并出现重复 stderr 行；把策略改回按消息字符串判定，只打红无关调用方那一例；去掉补发的抛错保护，只打红传播那一例；完全去掉抑制（即改动前行为）打红四例，其中包含抛错 stderr 那一例——这正是「本次改动是消除一处暴露而非新增一处」的实测依据。

进程级验证使用构建后的 bundle 与隔离的 `QWEN_RUNTIME_DIR`，并把 stderr 重定向到外部文件：`stable`/`ok` 下的稳态轮询不向外部文件增加任何访问 INFO，而轮转文件保留每条记录；404 WARN 与生命周期行仍出现在 stderr；`QWEN_DAEMON_LOG_FILE=0` 让每条访问 INFO 都留在 stderr；`fallback` 与 degraded 的 stable 运行仍保留镜像。运行中把活动日志改为不可写，可实测丢弃点补发：12 条并发请求的文件副本全部丢失，stderr 得到 12 条访问记录、`droppedRecords=11`——与「首条 poisoning 记录结算为 `unknown`、不计数」精确吻合。

## 验收标准

- 健康的 `stable` daemon 把常规 INFO 访问记录只写入轮转文件。
- daemon 运行期间文件副本被拒收或丢失的常规访问记录仍会到 stderr；运行中 daemon 能观察到的丢失，不会让记录在两个 sink 同时缺席。上述退出窗口是如实披露，而不是被承诺掉。
- WARN/ERROR 访问记录、生命周期记录、`fallback`、`stderr-only`，以及任何 degraded 状态，都保留原有 stderr 行为。
- 文件记录、轮转上限与 status 载荷逐字节不变。
- `docs/users/qwen-serve.md` 与 `docs/developers/daemon/19-observability.md` 说明哪些记录到 stderr、哪些只到文件。
