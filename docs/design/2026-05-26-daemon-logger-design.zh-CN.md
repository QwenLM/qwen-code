# `qwen serve` Daemon 文件日志 —— 设计

[English](2026-05-26-daemon-logger-design.md) | [简体中文](2026-05-26-daemon-logger-design.zh-CN.md)

- **Issue**：[QwenLM/qwen-code#4548](https://github.com/QwenLM/qwen-code/issues/4548)
- **分支**：`feat/support_daemon_logger`
- **状态**：已实现；本文件是最初设计的历史记录
- **日期**：2026-05-26

> **部分已被取代。** 本文记录的是最初设计。后续设计改变了其中两项决策，当前行为由它们定义：
>
> - [稳定的 daemon 日志轮转](2026-07-15-daemon-log-stable-rotation.md)用「每工作区命名空间一个稳定路径名」取代了按进程分文件，补上了本文延后的体积上限与归档保留，并把 `initDaemonLogger` 改为异步。
> - [Daemon 访问日志的 stderr 镜像策略](2026-12-09-daemon-access-log-stderr-mirror.md)收窄了 §6 与 §8 的「additive、绝不替代」tee 规则：stable sink 健康时，常规访问记录只写文件。
>
> 下文的模块名与文件名是本设计当时提出的；实现最终采用 `packages/cli/src/serve/` 下的 kebab-case 命名。

## 1. 问题

`qwen serve` 把 daemon 级诊断（生命周期、路由错误、ACP 子进程 stderr）输出到 `process.stderr`。这在 systemd/Docker 下可行，但对 SDK / Desktop / 本地 daemon 用法很脆弱：当客户端看到 `POST /session/:id/prompt` 返回 HTTP 500 时，除非运维手动重定向了 stderr，否则路由 + 会话 + 堆栈上下文就丢了。

`createDebugLogger`（位于 `packages/core/src/utils/debugLogger.ts`）是会话级的：它要求存在活跃的 `DebugLogSession`，并写入 `${runtimeBaseDir}/debug/<sessionId>.txt`。serve daemon 在任何会话存在**之前**就启动，因此 daemon 级调用会静默变成空操作。它也无法在不改变按会话 `debug/latest` 语义的前提下被复用。

本设计新增一个 daemon 专用的文件 sink，对既有 stderr 行为是**追加**的，使 daemon 诊断无需 shell 重定向也能留存。

## 2. 范围

### 范围内

- 每个 `runQwenServe` 进程初始化一次的新 logger。
- 文件位于 `${QWEN_RUNTIME_DIR or ~/.qwen}/debug/daemon/<daemon-id>.log`，追加模式。
- 对以下内容做 tee：
  - `runQwenServe.ts` 的生命周期 / 关停 / 信号消息
  - `sendBridgeError`（`server.ts`）的路由错误
  - `bridge.ts` 的 `writeServeDebugLine`（设置了 `QWEN_SERVE_DEBUG` 时）
  - `spawnChannel.ts` 的 ACP 子进程 stderr 转发
- 通过 `QWEN_DAEMON_LOG_FILE=0|false|off|no` 退出。
- daemon 目录下的 `latest` 符号链接，便于 `tail -f`。
- serve CLI 文档中的说明。

### 范围外（issue 中的非目标）

- 替换 OpenTelemetry 或新增 daemon tracing。
- 结构化企业错误日志导出（issue #2014）。
- 既有会话 debug 日志的轮转或删除。
- daemon 日志自身的轮转 / 体积上限（延后到后续 PR）。若既有文件异常大会在启动时给一条 stderr 告警；不做自动处理。

## 3. 架构

### 3.1 模块边界

| 层                                                      | 新增 / 变更 | 职责                                                                                                                            |
| ------------------------------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `packages/cli/src/serve/daemonLogger.ts`                | **新增**    | Sink：初始化、格式化、追加写文件、tee 到 stderr、flush、latest 符号链接                                                         |
| `packages/cli/src/serve/runQwenServe.ts`                | 变更        | 启动时初始化 logger；把生命周期 `writeStderrLine` 换成 `daemonLog.*`；关停时 `await flush()`；把 `onDiagnosticLine` 传入 bridge |
| `packages/cli/src/serve/server.ts`                      | 变更        | `sendBridgeError(...)` 改走 `daemonLog.error(...)`                                                                              |
| `packages/acp-bridge/src/types.ts`（`BridgeOptions`）   | 变更        | 新增可选 `onDiagnosticLine?: (line: string, level?: 'info' \| 'warn' \| 'error') => void`                                       |
| `packages/acp-bridge/src/bridge.ts:writeServeDebugLine` | 变更        | 若注入了 `onDiagnosticLine`，把同一行 tee 过去                                                                                  |
| `packages/acp-bridge/src/spawnChannel.ts`               | 变更        | 子进程 stderr 转发器把每条带前缀的行 tee 进 `onDiagnosticLine`                                                                  |

**设计意图**：`daemonLogger.ts` 是单文件、cli 本地、无全局单例。`acp-bridge` 仍不认识 cli —— 它只看到一个回调。依赖图不变。

### 3.2 无全局单例

logger 在 `runQwenServe` 中创建，通过闭包传给需要它的 serve 内部模块（或通过回调传给 `acp-bridge`）。理由：

- 与 `BridgeOptions` 既有的依赖注入方式一致。
- 避免 `debugLogger` 历史上遇到的跨测试状态泄漏（`resetDebugLoggingState()` 正是为此存在）。

## 4. Daemon ID 与文件路径

- 路径：`Storage.getGlobalDebugDir() + '/daemon/<daemon-id>.log'`
  - 解析为 `${QWEN_RUNTIME_DIR or ~/.qwen}/debug/daemon/<daemon-id>.log`。
  - 复用 `Storage.getGlobalDebugDir()`，因此 runtime-dir 覆盖（环境变量、上下文）自动生效。
- `daemon-id` = `serve-${pid}-${workspaceHash}`
  - `workspaceHash` = `crypto.createHash('sha256').update(boundWorkspace).digest('hex').slice(0, 8)`
  - `pid` 用于区分同一工作区上的多个 daemon。
  - `workspaceHash` 定长、文件名安全，且对同一工作区路径稳定。
- `latest` 符号链接：`~/.qwen/debug/daemon/latest` → 当前进程的日志文件。初始化时用既有 `updateSymlink` 助手（`packages/core/src/utils/symlink.ts`）更新。符号链接失败会被记录并忽略 —— 不影响主写入。按非目标要求，它与 `${runtimeBaseDir}/debug/latest`（会话级）不同。
- 文件模式：`'a'`（`O_APPEND | O_CREAT` 追加）。既有文件在重启后保留，便于取证。

## 5. 公开 API

```ts
// packages/cli/src/serve/daemonLogger.ts

export interface DaemonLogContext {
  route?: string;
  sessionId?: string;
  clientId?: string;
  childPid?: number;
  channelId?: string;
  [key: string]: unknown;
}

export interface DaemonLogger {
  info(message: string, ctx?: DaemonLogContext): void;
  warn(message: string, ctx?: DaemonLogContext): void;
  /**
   * `err.stack` 作为缩进续行追加在消息之后。
   * `err` 与 `ctx` 都是可选且相互独立的。
   */
  error(message: string, err?: Error | null, ctx?: DaemonLogContext): void;
  /**
   * 只写文件的 tee，用于调用方自己已经在写 stderr 的行
   * （ACP 子进程 stderr 转发器、`writeServeDebugLine`）。该行以标准
   * `<timestamp> [<LEVEL>] [DAEMON] ` 前缀追加到 daemon 日志；
   * 不会再回显到 stderr（那会让运维输出翻倍）。
   */
  raw(line: string, level?: 'info' | 'warn' | 'error'): void;
  /** daemon 日志文件的绝对路径。 */
  getLogPath(): string;
  /** `serve-<pid>-<workspaceHash>`。 */
  getDaemonId(): string;
  /** 排空待写追加。由 runQwenServe 关停处理器调用。 */
  flush(): Promise<void>;
}

export interface InitDaemonLoggerOptions {
  boundWorkspace: string;
  pid?: number; // 默认 process.pid
  now?: () => Date; // 默认 () => new Date()
  stderr?: (line: string) => void; // 默认 writeStderrLine
  baseDir?: string; // 默认 Storage.getGlobalDebugDir()
}

export function initDaemonLogger(opts: InitDaemonLoggerOptions): DaemonLogger;
```

`initDaemonLogger` 同步地：

1. 计算 `daemonId` 与日志路径。
2. `mkdirSync(parentDir, { recursive: true })` —— 失败则返回空操作 logger，并写一条 stderr 告警。启动继续。
3. `appendFileSync(path, '<first line>\n', { flag: 'a' })` —— 同步写入 `daemon started pid=<pid> workspace=<boundWorkspace> version=<cli version>`。这同时充当可写性探针；遇到 EACCES/ENOSPC 时，失败模式 = 空操作 logger + 一条 stderr 告警。
4. 更新 `latest` 符号链接（尽力而为，错误吞掉）。
5. 返回 logger；后续 `info/warn/error/raw` 调用把 `fs.promises.appendFile` 入队异步执行。

若 `process.env['QWEN_DAEMON_LOG_FILE']` 是 `0|false|off|no` 之一，`initDaemonLogger` 在任何文件系统调用之前就短路为空操作 logger。

## 6. 日志行格式

对齐 `debugLogger.buildLogLine` 以保持视觉一致：

```
2026-05-26T03:14:15.926Z [ERROR] [DAEMON] [trace_id=... span_id=...] route=POST /session/:id/prompt sessionId=abc clientId=xyz daemon failed to ...
  at fn (file.ts:42:7)
  at ...
```

- 时间戳：ISO 8601，UTC。
- 级别：`INFO` | `WARN` | `ERROR`。（初期没有 DEBUG —— `QWEN_SERVE_DEBUG` 通过 `raw()` 以 `INFO` 流入。）
- 标签：字面量 `DAEMON`。
- Trace 上下文：可用时取 `trace.getActiveSpan()`；逻辑与 `debugLogger.getActiveSpanTraceContext` 相同。助手抽到共享模块（`packages/core/src/utils/traceContext.ts`？）还是本地复制 —— 留给实施计划决定。
- 上下文字段：渲染为 `key=value`，固定顺序（`route`、`sessionId`、`clientId`、`childPid`、`channelId`），其余键按字典序排序。含空白或 `=` 的值用 `JSON.stringify` 加引号。
- 错误堆栈：作为缩进续行追加在消息之后。
- `raw(line, level)` 在标准前缀 `<timestamp> [<LEVEL>] [DAEMON] ` 之后原样写入该行，不做额外处理。

**Tee 语义（重要）：**

- `info` / `warn` / `error` **同时**写 daemon 日志文件**和** stderr（通过注入的 `stderr` writer）。替换原先 `writeStderrLine(...)` 的调用方直接用这些方法；不需要再单独写 stderr。
- `raw` **只写文件**。由 ACP 子进程 stderr 转发器与 `writeServeDebugLine` 使用，它们的调用方已经通过既有路径在写 stderr。翻倍会淹没运维输出。

> **此后已被收窄。** 无条件 `info` 镜像对一个记录类不再成立：以 `{ accessLog: true }` 选择加入的常规访问记录，在 stable sink 健康时只写文件。见 [Daemon 访问日志的 stderr 镜像策略](2026-12-09-daemon-access-log-stderr-mirror.md)。

## 7. 启动 / 关停流程

```
runQwenServe(opts):
  ...
  daemonLog = initDaemonLogger({ boundWorkspace })
  writeStderrLine(`qwen serve: daemon log → ${daemonLog.getLogPath()}`)
  // 启动横幅只走 stderr，避免该行引用自身

  bridge = createHttpAcpBridge({
    ...,
    onDiagnosticLine: (line, level) => daemonLog.raw(line, level),
  })

  app = createServeApp({ ..., daemonLog })  // 注入给 sendBridgeError

  shutdownHandler(signal):
    daemonLog.warn(`shutdown signal=${signal}`)
    await drainBridge()
    await daemonLog.flush()
    process.exit(0)
```

- 启动横幅只走 stderr（关于自身路径的那行若被记录会形成循环）。
- `initDaemonLogger` 是同步的，因此任何失败在启动时立即可见，而不是埋到第一个错误之后。
- 关停时的 `flush()` 是 `process.exit` 之前最后一个被 await 的步骤。SIGKILL 按定义无法 flush —— 我们接受这一点。

## 8. 覆盖表

| 来源                                                  | 现状                                         | 之后                                                                                        |
| ----------------------------------------------------- | -------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `runQwenServe.ts` 生命周期 / 信号 / 配置告警          | `writeStderrLine(...)`                       | `daemonLog.info \| warn(...)`（stderr 仍会发生 —— `daemonLog` 会 tee）                      |
| `runQwenServe.ts` “listening on URL”（stdout）        | `writeStdoutLine(...)`                       | 不变 —— 运维脚本要解析 stdout                                                               |
| `server.ts:sendBridgeError`                           | 带 route/sessionId 的 `writeStderrLine(...)` | `daemonLog.error(msg, err, { route, sessionId, ... })`（stderr 仍由 daemonLog 的 tee 发出） |
| `bridge.ts:writeServeDebugLine`（`QWEN_SERVE_DEBUG`） | `writeStderrLine('qwen serve debug: ...')`   | tee 到 `onDiagnosticLine(line, 'info')`                                                     |
| `spawnChannel.ts` 子进程 stderr                       | `process.stderr.write(prefix + line + '\n')` | 同时 `onDiagnosticLine(prefix + line, 'warn')`                                              |
| `writeStdoutLine` 调用方                              | 不变                                         | 不变                                                                                        |
| CLI 用法 / 参数解析错误（`runQwenServe` 早期校验）    | `writeStderrLine(...)`                       | 不变（此时 logger 可能还不存在）                                                            |

每一处既有 stderr 写入都被保留。daemon 日志是 **additive**，绝不替代。（仅对常规访问记录已被收窄 —— 见 §6 的说明。）

## 9. 写入路径与 flush

- 内部队列：单条 `Promise<void>` 链（`this.pending = this.pending.then(() => fs.promises.appendFile(...))`）。
- 每次 `info/warn/error/raw` 调用入队一次追加（文件）；对 `info/warn/error` 还会同步调用注入的 `stderr` writer。
- stderr 写入顺序被保留（同步，先于把追加入队）。文件追加按入队顺序最终一致。
- 写失败会置内部 `degraded` 标志并发出一次性 stderr 告警。后续调用仍尝试写入，但不维护计数。
- `flush()` 返回当前的尾 promise。
- 无缓冲层：每次调用 = 一次 `appendFile`。量很低（路由错误 + 生命周期）；微批处理属于过早优化。

## 10. 配置

| 环境变量                                     | 行为                                                                |
| -------------------------------------------- | ------------------------------------------------------------------- |
| `QWEN_DAEMON_LOG_FILE=0\|false\|off\|no`     | `initDaemonLogger` 返回空操作；tee 为空操作；stderr 不变            |
| `QWEN_DAEMON_LOG_FILE=<其它任意值>` 或未设置 | 启用（默认）                                                        |
| `QWEN_RUNTIME_DIR=<path>`                    | 重定位 `~/.qwen` 根，daemon 日志随之移动（既有语义）                |
| `QWEN_SERVE_DEBUG=1`                         | 既有 —— 激活 `writeServeDebugLine`；这些行现在也 tee 到 daemon 日志 |

`QWEN_DAEMON_LOG_FILE` 刻意与 `QWEN_DEBUG_LOG_FILE` 分开，这样关闭按会话 debug 日志不会连带关掉运维的 daemon 日志（反之亦然）。

## 11. 错误处理

- `initDaemonLogger` mkdir/open 失败 → 空操作 logger + 一条 stderr 告警。daemon 启动继续。运维在文件里看不到内容，但仍有 stderr。
- 单次追加失败 → 翻转 degraded 标志、发一条 stderr 告警、继续尝试。issue 未提及 degraded 模式的 UI 信号，因此不需要公开面。
- `flush()` 拒绝 → 在关停处理器中捕获，经 `writeStderrLine` 记录。不阻塞退出。
- `latest` 符号链接失败 → 吞掉；主写入不受影响。

## 12. 测试

### `daemonLogger.test.ts`（新增）

- 沙箱化 `baseDir`，mock `now`、`pid`、`stderr`。
- 路径与 daemon-id 推导，包括已知输入下 8 字符的 `workspaceHash`。
- 同一目录下后续 `initDaemonLogger` 调用会创建并更新 `latest` 符号链接。
- 级别格式化（INFO/WARN/ERROR）、上下文字段顺序、错误堆栈续行。
- 存在活跃 span 时注入 trace 上下文。
- `raw(line, level)` 原样写入带前缀的行。
- `flush()` 只在所有入队写入落盘后才 resolve。
- `QWEN_DAEMON_LOG_FILE=0` → 不创建文件。
- `mkdir` 失败 → 空操作 logger、一条 stderr 告警、后续调用不抛错。
- `appendFile` 失败 → 翻转 degraded 标志、一条 stderr 告警。

### `runQwenServe.test.ts`（扩展）

- 启动时向日志写入 `daemon started ...` 行。
- 关停处理器在退出前 await `daemonLog.flush()`。
- stderr 启动横幅包含 daemon 日志路径。

### `server.test.ts`（扩展）

- 抛错的路由把错误经 `daemonLog.error(...)` 输出，且带正确的 `route` 与 `sessionId`。

### acp-bridge 测试（扩展）

- `QWEN_SERVE_DEBUG=1` 时 `writeServeDebugLine` 会调用 `onDiagnosticLine` 回调，`spawnChannel` 子进程 stderr 转发器亦然。测试注入捕获用 fake；不涉及文件系统。

## 13. 文档

- `docs/cli/serve.md`（或 serve 文档所在处）新增「Daemon log file」小节，覆盖：路径、daemon-id 格式、`latest` 符号链接、`QWEN_DAEMON_LOG_FILE` 退出方式、与按会话 `debug/<sessionId>.txt` 的区别。
- 若 `packages/cli/src/serve/` 下有 README，则一并更新。
- 本仓库没有 CHANGELOG 式文件；发布说明另行处理。

## 14. 回滚

- 纯追加式改动。回滚 = revert 该提交：
  - 删除 `daemonLogger.ts` 及其测试。
  - revert `runQwenServe.ts` 生命周期 / sendBridgeError / bridge / spawnChannel 的改动。
  - 从 `BridgeOptions` 移除 `onDiagnosticLine`。
- 没有需要清理的磁盘状态；既有 daemon 日志文件会成为孤儿但无害。

## 15. 验收标准（来自 issue）

| 标准                                                        | 如何满足                                                        |
| ----------------------------------------------------------- | --------------------------------------------------------------- |
| `qwen serve` 无需 shell 重定向即可创建 / 追加 daemon 日志   | `initDaemonLogger` 在启动时打开文件                             |
| `POST /session/:id/prompt` 的 HTTP 500 可在 daemon 日志关联 | `sendBridgeError` 写入 `route=` + `sessionId=`                  |
| ACP 子进程 stderr 行也进 daemon 日志                        | `spawnChannel` 经 `onDiagnosticLine` tee                        |
| 首个会话之前与所有会话关闭之后日志都可用                    | 非会话级；存活于 daemon 整个生命周期                            |
| 既有 stderr 行为完好                                        | 所有写入都是追加式；移除任何 `writeStderrLine` 调用都留有等价物 |
| 日志路径 + 退出方式有文档                                   | §13 的文档小节                                                  |

## 16. 待定问题

无阻塞项。可能的后续：

- `latest` 符号链接应放在 `~/.qwen/debug/daemon/latest` 还是 `~/.qwen/debug/daemon-latest`？本设计为目录整洁选择前者。
- 是否将来提供一个 JSON 行输出的 flag（如 `QWEN_DAEMON_LOG_FORMAT=json`）？本 PR 范围外；结构化导出归 #2014。
