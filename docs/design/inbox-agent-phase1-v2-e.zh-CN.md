# Inbox Agent 第一阶段 V2-E2：只读工作区工具上限

[English](inbox-agent-phase1-v2-e.md) | [简体中文](inbox-agent-phase1-v2-e.zh-CN.md)

## 目标与能力边界

V2-E2 在 [V2-A](inbox-agent-phase1-v2-a.zh-CN.md)–[V2-D](inbox-agent-phase1-v2-d.zh-CN.md) 受信任私有原生受限执行栈中新增第二档工具上限 `read-only-workspace`，使受限线程能够以确定性、有界、进程内方式对授权工作区代码进行只读调查，同时绝不开放普通工具调度器、hooks、MCP 服务器、Shell 执行、审批、写入、网络或子会话。

- **公开与私有边界严格分离（绝不降级）：**
  - 公开 `session/prompt` 的 `_meta["qwen.toolCeiling"]` 继续仅允许 `"deny-all-tools"`；传入 `"read-only-workspace"` 或任意其他值一律在生成或流派发前以 JSON-RPC `-32602`（`Invalid params`）拒绝。
  - 仅受信任私有通道 `qwen/control/session/restrictedTurn`（由 V2-B/C/D 私有受限线程调用）接受可选字段 `ceiling?: "deny-all-tools" | "read-only-workspace"`（缺省为 `"deny-all-tools"`）。非法值、显式 `undefined` 键或额外未知字段一律以 `-32602` 拒绝。
  - `runRestrictedTurn` 严格校验后通过 `RestrictedTurnCapture.ceiling` 传递至 `tool-ceiling.ts`，零改动 `Session.ts`、`acpAgent.ts`、`server.ts` 与 `session-control-plane.ts`（既有超大文件零净增）。
- **保持诚实生产门禁：**
  - 生产环境下 `supports(workspaceId, 'dispatch_playbook', ...)` 与 `supports(workspaceId, 'resume_session', ...)` 继续无条件返回 `false`。现有 PR 维护剧本要求修改代码/写操作，只读线程不得冒充可写执行器。

## 进程内确定性只读工具执行器

`packages/cli/src/acp-integration/session/restricted-readonly-tools.ts` 实现独立的进程内只读工具循环，不经过 `coreToolScheduler`、`ToolRegistry`、hooks、MCP、Shell 子进程、权限审批、写文件、网络客户端或子会话：

- **固定 4 工具白名单：** 仅向模型声明并仅执行 `read_file`、`list_directory`、`glob`、`grep_search`。模型请求白名单外的任意工具（如 `write_file`、`edit`、`run_shell_command`、`web_fetch`）——即使与合法工具同批返回——在执行该批次任何工具前立即 fail closed 拒绝。
- **固定已验证提交的 Git 快照：** 在真实 Git 工作区中，每轮只调用一次 `git ls-tree -l -r -z --full-tree <validated-head>`，直接传入已校验提交哈希（不再二次解析 `HEAD`），四个工具均通过有界分批 `git cat-file --batch` 读取已跟踪普通文件 blob。没有已跟踪文件的 Git 子目录保留有效空快照，不再回退工作目录；若提示词包含 `at verified commit <sha>`，Git 探测失败或 HEAD 不一致均 fail closed。快照遍历保留单目录 1,000 项跳过、溢出探测预算计入、深度上限与 5,000 项全局遍历规则；glob/grep 的相对匹配路径按请求的搜索根目录计算，Git 路径前缀仅去掉行结束符，保留目录名开头的空格。抓取后的工作区修改、暂存改动、删除、符号链接与未跟踪文件都不会影响工具结果。没有 Git HEAD 的非 Git 或非提示词夹具回退到有界文件系统实现。
- **严格路径安全与工作区隔离：**
  - 所有目标路径均相对于规范化 `realpathSync(workspaceCwd)` 解析，先做词法包含校验，再逐段执行 `lstatSync` + `realpathSync` 校验。
  - 相对 `..` 逃逸、越界绝对路径、指向工作区外的符号链接或中间目录符号链接、损坏的符号链接，以及非普通文件/目录（FIFO、socket、块/字符设备）一律 fail closed 拒绝。
  - 读取普通文件时使用 `O_RDONLY | O_NONBLOCK | O_NOFOLLOW` 打开规范路径，并结合 `fstatSync(fd).isFile()` 与有界 `readSync` 读取，消除 TOCTOU 符号链接替换与 FIFO 阻塞风险。
  - 敏感环境文件（`.env`、`.env.*`、`.envrc`，白名单放行 `.env.example`、`.env.sample`、`.env.template`）与 `.git` 内部敏感路径（`.git`、`.git/config`、`.git/credentials`、`.git/hooks`、`.git-credentials` 及嵌套 `.git/*`）在词法路径与 `realpathSync` 目标路径双侧均拒绝访问，并在列目录与递归遍历中隐藏。
  - 递归遍历（`glob`、`grep_search`）永不跟随符号链接，拒绝以 `/` 开头或含 `..` 段的模式，自动跳过常见依赖/构建目录（`node_modules`、`vendor`、`.git`、`dist`、`build` 等；跳过列表同样适用于显式 `path` 根目录，包括跳过目录内的显式文件路径）与超大目录（单目录超过 `1,000` 项）。`grep_search` 跳过二进制文件（NUL 字节检测）与超过 64 KiB 的文件，`glob` 仅匹配文件名而不读取或检查文件内容。目录使用 `opendir` 逐项枚举，单目录最多读取其扫描上限再加一项溢出探测；被跳过的超大目录中已读项同样计入 `5,000` 项全局遍历预算，且仅对有界候选集排序。当剩余全局遍历预算不足以覆盖某个目录的扫描（含一项溢出探测）时，该目录会被保守地整目录舍弃，即使其中包含匹配文件。递归遍历中的目录枚举失败与遍历中遇到的不可读文件会标记 `truncated: true`；枚举中途失败前已返回的条目仍计入 `5,000` 项全局遍历预算，后续目录不能复用这部分预算。显式指定但无法读取的 `grep_search` 文件返回可恢复 `error` 且 `truncated: true`，不会返回看似干净的零命中结果。
- **有界执行（超限即 fail closed）：**
  - 单轮最大工具迭代轮数：`6`（`RESTRICTED_READONLY_LIMITS.maxIterations`）。
  - 单次模型响应最大工具调用数：`8`（`maxToolCallsPerStep`）。
  - 单文件读取字节上限：`64 KiB`（`maxFileBytes`）；`read_file` 超限时 fail closed 抛错，`grep_search` 跳过超大文件。
  - 单轮工具结果累计字节上限：`256 KiB`（`maxTotalToolResultBytes`）。
  - 目录列表最多返回 `200` 项（`maxDirEntries`，单目录扫描上限 `1,000`，以多于上限至多一项的溢出探测增量读取）；遍历上限 `5,000` 项 / 深度 `16`；`glob` 最多 `200` 条命中；`grep_search` 最多 `100` 条命中（单行截断 `500` 字符），在观察到超过上限的匹配或底层遍历本身在检查完所有候选前被截断时报告 `truncated: true`；正则与 glob 模式长度上限 `256`。
  - 任一上限超出、请求未授权工具或次候选工具调用、返回带 `providerCompletion.hiddenToolCallOutput` 的响应（未被已转换部件表示的 raw 工具调用输出：legacy `function_call`、额外原始 choice、畸形条目或无已解析调用的 tool-call 结束原因）、返回带 `providerCompletion.unparsedToolCallArguments` 的响应（非空主候选工具参数在 JSON 解析/修复失败时原本会回退为 `{}`）、返回带 `providerCompletion.toolCallOutput` 但没有已转换工具部件的响应、候选结束原因不是 `STOP` 或 `providerCompletion.explicitFinishReason === false`（如 `MAX_TOKENS`、`SAFETY`、显式 `FINISH_REASON_UNSPECIFIED` 或缺失/`null` 结束原因）、或最终无非空文本答复时立即抛出 `RequestError(-32000)` fail closed，不提交残缺历史、不产出 `completedTurn` 证明。

## 干净转录与 V2-C 冷恢复兼容

全部只读工具调用与结果仅在 `runReadOnlyWorkspacePrompt` 内存循环中流转。仅当模型输出校验通过的非空纯文本答复、候选结束原因为 `STOP` 且 `signal` 未取消时，才提交唯一一对纯文本 `(user, assistant)` 至 `chat.addHistory`、`recordUserMessage` 和 `recordAssistantTurn`（聚合多步 token 用量），流式输出文本并标记 `restricted.generated = true`，由 `Session.ts` 结算原生 `turn_result`（真实 `turnId !== promptId`、`state: 'completed'`、`stopReason: 'end_turn'`）。

受限只读轮次除要求候选为 `STOP` 外，还通过转换器的 `providerCompletion.explicitFinishReason` 事实拒绝提供方 `finish_reason` 缺失或为 `null` 的情况：OpenAI 转换器为普通会话保留原有 `STOP` 归一化，同时记录原始提供方结束原因是否显式存在，只读循环在该标志为 `false` 时 fail closed。非空主候选工具参数在 JSON 解析/修复失败时会记录为 `providerCompletion.unparsedToolCallArguments`，普通会话保持原有 `{}` 回退（显式 `{}` 仍为合法的空参数调用）；只读轮次在任何工具执行前拒绝该标志。

中间工具步骤的 `thought` 部件（例如 OpenAI `reasoning_content`）按原顺序仅保留在内存 `workingContents` 中供下一个提供方请求回放；它们不会写入历史、不会持久化到转录，也不会作为最终答复输出，最终答复仍仅为可见纯文本。

由于持久化 JSONL 转录与 `apiHistory` 中不含任何 `tool_use`/`tool_result` 记录，V2-C 冷恢复（`restricted-worker.ts` `history()`）在不放宽任何校验的前提下继续 100% 零生成通过。

## V2-B / V2-C / V2-D 贯通

- **`restricted-turn.ts`：** 支持可选 `ceiling?: 'deny-all-tools' | 'read-only-workspace'`（默认 `'deny-all-tools'`），在排他 `0600` 占位与落盘记录中持久化 `ceiling` 字段，透传给 `qwen/control/session/restrictedTurn`，校验响应、原生 `turn_result` 与 prompt ledger，并向后兼容不含 `ceiling` 字段的历史记录（读取时归一化为 `'deny-all-tools'`）。
- **`restricted-thread.ts`：** `openRestrictedThread(...).run` 支持可选 `ceiling`（默认 `'deny-all-tools'`），并提供 `runReadOnly` 显式调用只读调查轮次。
- **`restricted-runtime.ts`：** 保留 `runToolFreeTurn`（严格强制 `'deny-all-tools'`）并新增内部 `runReadOnlyTurn`（严格强制 `'read-only-workspace'`），受同一授权校验、代际守卫、模型指纹、空闲回收与并发治理约束。

## 风险与明确边界

- 本机制为进程内确定性能力上限，而非操作系统容器或内核沙箱；daemon、CLI 打包产物、本地文件权限与模型提供方仍在信任边界内。
- 只读工作区调查会读取授权工作区内的非敏感代码并将摘录发往继承配置的 OpenAI 兼容模型端点；调用方必须通过私有 `read-only-workspace` 上限显式开启。
- `grep_search` 同步逐行执行模型提供的正则表达式且无单次匹配超时；灾难性回溯模式可使可丢弃的受限 worker 在本轮内无限期阻塞，只能通过丢弃该 worker 结束（继承的模型端点本身在信任边界内，且模型未获得任何写入、Shell 或网络工具）。
- 失败轮次仍会由 `Session.ts` 写入 `state: 'error'` 的 `turn_result` 记录，因此 V2-C 冷恢复在错误轮次后继续按设计拒绝自动重开，需要人工对账。
- 在后续切片引入显式只读调查剧本契约（或明确授权的 worktree 写入隔离路径）前，`dispatch_playbook` 与 `resume_session` 在生产环境保持关闭。

## 验证与验收标准

- **单元测试：** `restricted-readonly-tools.test.ts`、`restricted-readonly-tools.prompt.test.ts`、`restricted-readonly-tools.bounds.test.ts`、`restricted-readonly-tools.failure.test.ts`、`tool-ceiling.test.ts`、`restricted-turn.test.ts` 与 `restricted-runtime.test.ts` 覆盖 4 个工具正向能力、路径穿越、越界绝对路径、符号链接逃逸、FIFO、可恢复工具错误（`Invalid regular expression pattern`、glob/grep/list 路径不存在、显式不可读 grep 文件返回 `error`/`truncated: true`）、递归遍历中不可读文件/目录标记 `truncated: true`、正常零命中对照、内存中 `thought` 回放且不持久化到转录/历史/输出与参数 schema 拒绝（冲突 `path`/`file_path`、未知键、超长 pattern）、受限 `_meta` 请求上的非法私有 ceiling 拒绝、`.env`/`.git` 拒绝与 `.env.example`/`.sample`/`.template` 放行、越权工具（`write_file`、`edit`、`run_shell_command`、`web_fetch`）、超步数/超调用数/超单文件/超累计字节拒绝、非 `STOP` 结束原因（含 `MAX_TOKENS`、显式 `FINISH_REASON_UNSPECIFIED` 与缺失）、`grep_search` 恰好满额与跨文件截断区分、目录枚举有界性（含 4,999/5,000 项预算边界与枚举中途读失败的预算计数）、显式路径跳过 `vendor`/依赖目录及其中文件、`glob` 仅匹配文件名而不读取二进制内容、固定上限常量、公开 `session/prompt` 拒绝 `read-only-workspace`、中途取消不污染历史、旧记录兼容以及生产 `supports === false`；只读循环还检查 `providerCompletion.explicitFinishReason === false`、`providerCompletion.hiddenToolCallOutput === true` 与 `providerCompletion.unparsedToolCallArguments === true`（以及原生次候选）以拒绝缺失/`null` 结束原因、隐藏 raw 工具调用输出与解析失败参数，同时普通会话保持原有补默认行为。
- **隔离打包进程 E2E：** `restricted-readonly.process.test.ts` 使用最新构建的 `dist/cli.js --inbox-restricted-worker` 与含诱饵 `.env`、外部符号链接、`QWEN.md` 及 `SessionStart` hook/MCP 计数器的临时 Git 仓库、配本地回环 OpenAI 模型实测：多步 `list_directory`/`glob`/`grep_search`/`read_file` 调查得出正确结论、捕获真实 `turnId !== promptId` 与 `completedTurn` 证明、关闭后冷恢复零生成、后续 `deny-all-tools` 续聊保留上下文、尝试越界 symlink / `run_shell_command` / `.env` / `.git/config` 立即 fail closed 且不产出完成证明、`finish_reason: "length"` 截断最终答复、`finish_reason: "error_finish"` 非流式错误响应、省略 `finish_reason`、`finish_reason: null`、混合原始 choice/次候选工具调用、现代 `tool_calls` 叠加 legacy `function_call` 以及无法解析的 `list_directory` 参数均 fail closed、项目 Hook/MCP 计数为 `0`、第二次提供方请求回放中间 `reasoning_content` 且最终转录不含该标记；核心 OpenAI 转换器测试逐形状锚定 `hiddenToolCallOutput` 与 `unparsedToolCallArguments` 事实。
- **门禁：** 全仓 `npm run build`、`npm run typecheck`、`npm run bundle`、定向 `vitest` 零跳过通过、改动文件 ESLint/Oxlint/Prettier 零错零警、以及 `node scripts/ts-file-size-ratchet.mjs` 零新增阻断。
