# Prompt 终态台账（Prompt Terminal Ledger）

[English](2026-08-19-prompt-terminal-ledger-design.md) | [简体中文](2026-08-19-prompt-terminal-ledger-design.zh-CN.md)

## 问题陈述

守护进程的回合终态事件（`turn_complete` / `turn_error`）由 ACP bridge 根据 agent 信号合成并通过 SSE 发布，从未持久化。守护进程重启后，`POST /session/:id/load` 执行冷恢复，其回放由 agent 子进程重读会话 JSONL 转录文件产生（`collectHistoryReplayUpdates` → `HistoryReplayer`），仅会发出 `session_update` 分片类事件——从不发出终态事件。

因此，按 id 编排 prompt 的外部编排器无法判定守护进程崩溃时仍在执行中的 prompt 结果：“精确对应此 promptId 的终态事件”这一回放契约永远无法满足，唯一安全的回答只能是 `unknown`。

代码库中已有两块基础积木，本设计直接建立在其之上而不引入新的状态机：

- `bridge.shutdown()` 已经通过 `publishPromptTerminal` 为所有未完结 prompt 冲刷正式错误终态（`flushPromptTerminals(entry, 'daemon_shutdown', ...)`）——但仅写入内存与 SSE，随进程退出而丢失。
- `detectTurnInterruption`（`packages/core/src/core/turn-interruption.ts`）是面向 API 历史尾部的纯只读分类器，可区分干净尾部与 `interrupted_prompt` / `interrupted_turn`。

## 目标

- 按会话持久化只追加（append-only）台账记录，每次 prompt 准入与每次 prompt 终态各记一条，使终态事实跨守护进程重启存活。
- 对冷恢复会话中悬挂的 in-flight prompt，通过分类转录尾部重建终态裁决，并在加载响应中暴露最近 64 条终态记录。
- Fail-closed：当裁决无法可靠归因时，不输出任何终态（该 prompt 保持 `unknown`）。
- 不为台账向 `acp-bridge` 引入新的 core 耦合；台账写入保持纯 `node:fs` 且尽力而为（best-effort）。

## 非目标

- 不对台账上线前的历史会话做回填（无台账证据 → 不做重建）。
- 本次不做台账截断/压缩；记录仅为极小的 id/状态行，且侧车随转录生命周期同步迁移（archive/unarchive 一并移动）。
- 不对已排队但从未启动的 prompt 做重建（见归因守卫、时间证据检查与多悬挂退避），也不对 live-entry 加载做重建。
- 不新增 SSE 事件，也不改变回放语义。

## 设计

### 台账格式与位置

每个会话在转录文件旁拥有一份侧车台账：`<sessionRuntimeBaseDir>/projects/<hash(workspaceCwd)>/chats/<sessionId>.ledger.jsonl`，由 `SessionService.getPromptLedgerPath(sessionId)` 解析。命名沿用既有 `<sessionId>.worktree.json` 侧车约定且不匹配 `SESSION_FILE_PATTERN`，因此目录扫描会自动忽略它。

记录为单行 JSON 对象，只追加写入：

```json
{"v":1,"promptId":"...","state":"in_flight","at":1692000000000}
{"v":1,"promptId":"...","state":"in_flight","tailUuid":"rec-uuid","at":1692000000000}
{"v":1,"promptId":"...","terminal":"completed","stopReason":"stop","at":1692000000123}
{"v":1,"promptId":"...","terminal":"error","code":"daemon_shutdown","at":1692000000456}
{"v":1,"promptId":"...","terminal":"interrupted","code":"daemon_lost","at":1692000000789}
```

`terminal` 取值为 `completed | cancelled | error | interrupted` 之一。`code` 携带冲刷来源（`daemon_shutdown`、`session_killed`、`channel_closed`、`session_closed`）或归一化回合错误码；`stopReason` 在存在时携带 agent 停止原因。`tailUuid`（仅 `in_flight`）为派发标记：准入时刻转录文件最后一条记录的 uuid，尽力采集（转录缺失/不可读或标记引入前的旧记录中缺省）。

读取器（`readPromptLedgerRecordsAsync`）容忍半截尾行：结构校验失败的行会被丢弃，缺失文件视为空台账。写入器（`appendPromptLedgerRecord`）在追加前先封口半截尾行：若文件非空且末字节不是 `\n`（追加途中崩溃），先补写一个换行符，避免下一条记录与半截碎片粘连——没有封口时，一次半截尾行加上一次新追加会同时丢失两条记录。

`danglingInFlightPromptIds` 按 promptId 归约记录（最后写入胜出），并按首次出现顺序（准入顺序）返回最新状态仍为 `in_flight` 的 id 列表。

### 写入点（acp-bridge）

所有写入均经过模块级 `appendPromptLedgerBestEffort` 辅助函数：任何失败均通过 `writeStderrLine` 记录并吞掉。台账异常绝不可阻塞 prompt 执行或终态冲刷。

1. **准入（Admission）** — `sendPrompt` 压入 `pendingPromptList` 时同步追加一条 `in_flight` 记录（预写：在 prompt 可能产生终态之前，`in_flight` 事实必须落盘）。追加前，bridge 向 sink 查询转录末条记录 uuid（`transcriptTailUuid`，尽力而为）并记为 `tailUuid`——即把冷加载证据绑定到此次准入的派发标记（见下文步骤 5）。
2. **终态（Terminal）** — 在 `publishPromptTerminal` 内置位 `terminalPublished` 闩锁后立即追加终态记录。由于全部四种 `flushPromptTerminals` 场景（`channel_closed`、`closeSession`/`session_closed`、`killSession`/`session_killed`、`bridge.shutdown`/`daemon_shutdown`）都把未完结 prompt 汇入 `publishPromptTerminal`，单一写入点同样覆盖优雅关停。借助同步追加（`appendFileSync`），`daemon_shutdown` 持久化天然先于进程退出完成，无需额外同步通路。

### 分层

`acp-bridge` 不得因台账新增 core 耦合（台账模块写入保持不依赖 `node:fs` 之外的模块），且 bridge 不应感知 serve 层存储布局。因此 `BridgeOptions` 增加可选注入 sink：

```ts
promptLedger?: PromptLedgerSink;   // { appendSync, transcriptTailUuid? }
```

`run-qwen-serve.ts` 负责装配它（`createPromptLedgerSink(workspaceCwd, sessionRuntimeBaseDir)`，底层调用 `SessionService.getPromptLedgerPath`），并注入到三处 bridge 构造点（primary、secondary、websocket-workspace——后者跳过没有转录可对账的 live-conversation 会话）。读取、对账与 HTTP 暴露位于可导入 core 的 `packages/cli/src/serve/prompt-terminal-ledger.ts`。

### 冷加载对账（延迟启动对账）

挂钩点：`restoreSessionHandler`（`POST /session/:id/load`），在 `bridge.loadSession` 完成后、返回响应之前，仅当 `action === 'load' && !restored.attached && !restored.hasActivePrompt && provenance !== 'live-conversation'` 时执行。同一会话的并发加载已通过既有 `inFlightRestores` 映射合并，因此每次冷恢复最多执行一次对账。

算法（凡无法确信归因尾部的步骤均直接返回而不追加——fail closed）：

1. 读取台账；失败则返回（无证据，不追加）。若不存在悬挂的 in-flight prompt id，则返回。
2. **多个悬挂 id → 返回。** 在 FIFO 准入下，可见转录尾部属于*最早*运行中的 prompt，但多条 prompt 同时悬挂时无法验证尾部归属（排队者从未写入回合）。为其中任何一条——包括最新一条——合成终态都可能把前序 prompt 的回合错归他人，因此全部保持 `unknown`（不出现在 `promptTerminals` 中）。
3. 令 `target` 为最早的悬挂 id。**归因守卫**：正向扫描台账，跳过已完结 prompt（存在终态记录）的 `in_flight` 记录；余下最后一条 `in_flight` 记录必须是 `target` 自身的准入记录。跳过已完结 prompt 对 `[A if, B if, B cancelled]`（B 排队后取消而 A 仍在运行）至关重要：尽管 B 的 `in_flight` 靠后，尾部仍属于 A，朴素的“最后一条 `in_flight` 必须等于 target”守卫会因 B 已完结的准入而误拒 A。在 `[if p1, if p2, term p1]`（合法交错：p1 完结而 p2 运行中守护进程崩溃）下守卫通过，尾部归因给 p2。
4. 加载转录（`loadSession`）；失败或 `undefined` → 返回。
5. **归因证据**（五项检查，各自封闭一类具体的错误终态）：
   - **派发标记（Dispatch marker）**：当目标的 `in_flight` 记录携带 `tailUuid` 时，投影必须包含该记录且其后至少有一条可见写入（非 `system`、带 `message`）。转录只追加，因此标记之后的任何写入必然晚于准入——这是一种不受时钟跳变影响的身份/顺序检查。标记不在投影中，或存在但之后无可见写入，均 fail closed。无标记记录（历史遗留或采集失败）回落至下方时间链。
   - **投影一致的时间证据**：真正进入裁决所依赖 API 历史的最后一条转录写入（带 `message` 的非 `system` 记录，镜像 `SessionApiHistoryAccumulator`）必须严格晚于 `target` 的 `in_flight` `at`。此处的“可见非 `system` 写入”与步骤 6 的来源绑定完成守卫采用同一过滤集合：两者共享单一归因循环，其中统一的 `provenance === 'system'` 跳过逻辑排除了确实进入投影的系统注入通知/定时任务记录。若测量原始流，则会让裁决看不见的准入后 `ui_telemetry`/`custom_title` 等记录替从未抵达模型的 prompt 蒙混过关。空消息列表（或纯 system 尾部）同样不通过。毫秒相等亦被否决：两边时钟均为 1 ms 粒度的 `Date.now()`，落在准入同一毫秒的写入无法归因。
   - **压缩围栏（Compression fence）**：在 `target` 准入时刻或之后写入了携带 `compressedHistory` 的 `chat_compression` 记录 → 返回。累加器会用压缩快照整体替换历史，裁决投影已不含 `target` 的回合，不能做任何归因。带标记准入按位置判定“准入之后”（标记之后的任意压缩记录），避免时钟回拨掩盖重置；无标记准入比较墙钟时间。
   - **FIFO 证据**：可见尾部必须严格晚于所有*其他* prompt 已完结终态的 `at`（基于与上文相同的时钟碰撞原因，同毫秒相等亦被否决）。在 FIFO 准入下，`target` 的回合只能在全部前序完结后启动，因此更早的尾部属于前序回合。这封闭了排队未派发类（`[A if, B if(queued), A term]` —— A 的尾部早于 A 自身终态，故 B 得不到裁决）与跳过对账的恢复路径遗留的陈旧悬挂类（后续 prompt 的完成尾部早于其自身终态，故陈旧 prompt 得不到裁决）。
   - **超时围栏（Deadline fence）**：若任意其他 prompt 的终态带有 `code: 'prompt_deadline_exceeded'` → 返回。超时路径会在卡住的 agent 仍被允许继续流式输出时释放 FIFO（DAEMON-003），因此该终态时间戳无法围栏其回合的写入：迟到写入可能同时晚于该终态和 `target` 准入，上述时间检查无法拦截。该否决刻意设为无条件：只追加台账永不过期，因此一条超时 prompt 会令该会话对之后每条悬挂 prompt 都保持 fail-closed（宁缺终态、绝不给错终态）。在台账未携带守护进程代次追踪前，近因窗口无法区分陈旧与相邻重叠两种情形。
6. 构建 API 历史（`buildApiHistoryFromConversation`）并用 `detectTurnInterruption` 分类最后 `TURN_INTERRUPTION_HISTORY_TAIL_COUNT` 条记录，随后施加**无 id 工具调用守卫**：若裁决为 `none`，但**可分类**尾部的末条记录是携带任意 `functionCall` part（无论有无 id）的模型回合，则升级为 interrupted —— `detectTurnInterruption` 忽略无 id 的 functionCall 是因为它们无法在线路层配对，但对账无需线路配对；携带工具调用的模型尾部意味着守护进程死在工具执行途中。
   - 可分类尾部为 `historyTail.slice(0, effectiveHistoryEnd(historyTail))`：切出的 API 历史尾部剔除末尾系统注入的 `<task-notification>` 项。该守卫必须读取与裁决相同的数组。检测器内部会裁剪这些通知，若守卫读原始尾部，通知会替模型项遮住守卫、而裁剪又替检测器藏起通知——两边同时漏掉，导致死在工具调用途中的 prompt 被盖章 `completed`。注意 `effectiveHistoryEnd` 索引的是切分后的尾部而非完整 API 历史：本步骤先截取最后 `TURN_INTERRUPTION_HISTORY_TAIL_COUNT` 项，因此来自投影的任何索引通道都必须重映射到该切片上。
   - **来源绑定完成守卫（Provenance-bound completion guard）**：仅凭 `none` 裁决不足以证明完成。分类器的裁剪是纯文本形态规则，无法分辨真实 prompt 文本恰巧是一个信封（从转录粘贴或由渠道/SDK 原样转发、标为 `provenance: 'real_user'`，从而通过上方时间证据检查）与系统注入通知。裁剪该项会暴露上一回合的模型文本作为尾部，使裁决读出 `none`。因此在追加 `completed` 之前，要求最后一条 `provenance !== 'system'` 的可见记录必须是 `assistant` 或 `tool_result`，否则不追加。接受 `tool_result` 仅面向 GOAL-BOUNDARY 形态，不面向普通工具回合：`detectTurnInterruption` 中 `boundary >= end` 要求关闭的 call id 在 `completedToolCallIds` 内，该集合只有两处生产者——`packages/core/src/services/session-api-history.ts` 的 `goal_turn_end` 分支与压缩载荷；普通已闭工具对不会走到此守卫（无边界记录时末尾 `functionResponse` 被判 `interrupted_prompt` 并走下方中断分支）。有一种 user 角色尾部确实证明完成且予以豁免：**本地处理的斜杠命令**（`/help`、`/docs`、`/export md` 等）。此类 prompt 从未抵达模型——`Session.prompt()` 按普通 user 消息记录，命令以 `system` / `slash_command` `phase: 'result'` 记录应答（`sentToModel !== true`，仅含 assistant `outputHistoryItems`），而 `SessionApiHistoryAccumulator` 会将该 user 项从投影中弹出，于是裁决为 `none` 但最后一条非 `system` 可见写入是 `type: 'user'`。识别该结果记录（与被弹出的 user 记录匹配，并遵循与压缩围栏相同的准入后规则）即可恢复豁免前结果；否则因台账只追加且受 `settledPromptIds` 过滤，该 promptId 在之后每次加载都会卡在 `unknown`。该豁免绑定于权威记录而非文本形态，不会重新打开上述信封漏洞。
   - `none`（干净尾部且最后一条非 `system` 可见写入面向模型）→ 追加 `{"terminal":"completed","stopReason":"reconstructed_from_transcript"}`。
   - `interrupted_prompt` / `interrupted_turn` / 工具调用守卫升级 → 追加 `{"terminal":"interrupted","code":"daemon_lost"}`。
   - 仅含通知的准入后尾部（完全无非 `system` 可见写入），或 `none` 裁决但最后一条非 `system` 可见写入为 user 角色且无匹配的本地斜杠命令结果 → 不追加（fail closed）。该否决静默执行：对账运行在 serve 守护进程中，那里不绑定 debug-log 会话——`getActiveSession()` 返回 `null`（`packages/cli/src/serve` 与 `packages/acp-bridge` 中不存在 `runWithDebugLogSession` 或 `sessionIdContext` 绑定，设置进程级回退的 Config 构造在派生的 agent 子进程即另一进程内）——因此缺失台账记录是唯一可观测结果。
   - 转录不可读或历史为 `undefined` → 不追加（fail closed）。
7. **TOCTOU 围栏**：在追加前紧接着重读台账；相对步骤 1 快照发生任何变更（台账只追加，记录数不变即证明未变）→ 返回。`loadSession` 运行期间新准入的 prompt 会在快照之后追加自己的 `in_flight`，此时算出裁决的可见尾部可能已属于它——绝不可把裁决盖到旧的悬挂 id 上。
8. 尽力追加；追加失败时 prompt 保持 `unknown`。

**残余归因风险。** 派发标记按**顺序**而非**所有权**把证据绑定到目标准入：转录记录不携带 prompt 或写入者身份，因此标记之后落盘的任意可见写入无论出自哪位写入者都会通过守卫。只要存在标记，顺序破坏类问题均被封闭（无记录前序的尾部早于后继标记、时钟回拨无法伪造记录顺序、纯 system-reminder 尾部在标记之后无可见写入），但即便带标记仍有两类所有权场景存活：

- **无记录前序持续写入**：前序 prompt 的尽力台账追加全部被吞导致无记录，同时其回合在排队后继的标记之后继续写入（仅在复合故障下可达：追加被吞且叠加完结后持续流式输出，例如 DAEMON-003 超时卡死且其终态追加亦被吞）。
- **无台账跨客户端写入者**：serve 与交互式 CLI 共用 `<runtimeBase>/projects/<hash>/chats` 目录树，且 `/resume` 不做 provenance 过滤即列出 serve 创建的会话；交互式回合写转录但不写台账，对全部守卫不可见。

彻底封闭所有权需要为转录记录绑定写入者身份（转录记录 schema 变更，跟踪于 https://github.com/QwenLM/qwen-code/issues/9483）；在此之前这些入口属于设计局限的 fail-open，而非证据支持。无标记准入——标记引入前的历史 `in_flight` 记录、标记采集失败（转录不可读，或末条记录大于 64 KiB 尾窗）——还会回落至时间证据链及其已记录场景（无记录前序继承、时钟回拨、非模型记录尾部）。本次变更之前写入的台账记录不会追溯获得标记，将永久走时间链。

### 加载响应

serve 层响应类型在 `BridgeRestoredSession` 之上扩展可选字段 `promptTerminals` 数组（末尾最多 64 条终态记录，含对账产出）。bridge 层的 `BridgeRestoredSession` 保持不变：该字段属 serve 层证据，类型归属 serve 层。当台账没有任何终态记录时，完全省略该字段。

## 并发与幂等

- 台账追加为单行同步写入；同一会话的并发写入由操作系统追加路径串行化，读取器的最后写入胜出归约会吸收重复项。
- 对账仅在存在悬挂 id 时追加，因此同一会话二次加载找不到悬挂 id，不会重复追加（裁决已持久化，并通过 `inFlightRestores` 单飞）。
- 为已有终态的 prompt 再记终态无害（归约保留最新），且 `terminalPublished` 闩锁已杜绝 bridge 重复写入。
- `archiveSessions` / `unarchiveSessions` 通过 `moveLedgerSidecar` 将侧车随转录一并移动（失败仅告警，双向均记录完整源与目标路径）。若目标已存在（先前归档半途失败），不覆盖源也不卡死：将源内容追加合并到目标（只追加 JSONL，保持写入顺序）并删除源——采用合并语义而非永久分裂。
- `removeSessionFiles` 在 active 与 archived 两种状态下连同 worktree 侧车一并删除台账，移除会话不留孤儿证据。
- Insight 与用量扫描排除该侧车：`DataProcessor.scanChatFiles` 与 `usageHistoryService.rebuildFromSessionJsonl` 选择 `.jsonl` 但拒绝 `.ledger.jsonl`——台账不是转录，绝不可按聊天记录或用量证据解析。

### 台账文件生命周期

侧车在每次状态流转中紧随转录：首次准入时创建（尽力而为），归档/取消归档时同步移动（碰撞时走合并语义），会话删除时在两种状态下均删除。全部路径均源自同一辅助函数（`getPromptLedgerPathForState`），无调用点手拼文件名。

## 隐私边界

记录仅包含 `v`、`promptId`、`state`/`terminal`、`code`、`stopReason`、`at`。绝不写入 prompt 文本、用户内容、工具输入/输出或文件路径。台账继承转录目录权限。

## 兼容性矩阵

| Daemon | Client | 行为                                                      |
| ------ | ------ | --------------------------------------------------------- |
| 新     | 新     | 冷加载返回 `promptTerminals`；编排器据此判定悬挂 prompt。 |
| 新     | 旧     | 客户端忽略未知字段；行为与今天完全一致。                  |
| 旧     | 新     | 无台账文件 → 省略字段；客户端按现状回落为 `unknown`。     |
| 旧     | 旧     | 无变化。                                                  |

## Fail-closed 不变量

- 缺乏 `in_flight` 准入台账证据时绝不合成任何裁决。
- 裁决必须同时满足转录尾部可读与归因守卫通过。
- 准入带有派发标记时，其后必须至少落盘一条可见写入（基于顺序的归因，免疫时钟偏移）；缺失标记或其后无写入则不追加。
- 多条悬挂 prompt 永不获得合成终态；其尾部无法归因。
- 时间证据在裁决所用的同一投影上度量：进入 API 历史的最后一条写入必须严格晚于目标准入（同毫秒相等被否决——两者均为 1 ms 粒度 `Date.now()`），否则尾部属于更早回合且不追加。
- 目标准入时刻或之后写入的压缩检查点使证据链失效（不追加）。
- 可见尾部必须严格晚于所有其他 prompt 的已完结终态（FIFO 证据），否则归属该前序回合。
- 任意其他 prompt 的 `prompt_deadline_exceeded` 终态使证据链失效：超时路径会在卡死 agent 仍可继续写入时释放 FIFO，该终态不能围栏其回合写入。该否决无条件且永久生效（宁缺终态、绝不给错终态）。
- 超过 `RECONCILE_LEDGER_MAX_BYTES`（1 MiB）的台账在首读与 TOCTOU 复读上均永不对账（通过 `writeStderrLineSafe` 输出有界 stderr 诊断并 fail-closed，不追加任何记录）。
- 追加前立即对照台账复核裁决（TOCTOU 围栏）：对账窗口内新落盘的任何记录均令裁决作废。
- 残余顺序破坏类（无记录前序、时钟回拨、非模型记录尾部）仅存活于无标记准入（历史记录、采集失败）；已在“残余归因风险”记录，且仅在复合故障下降低归因质量。所有权类（无记录前序持续写入、无台账跨客户端写入者）即便带标记仍存活：转录记录不带写入者身份，封闭它们需要转录记录 schema 变更（见“残余归因风险”）。
- 台账侧车以仅属主可读写（`0o600`）创建，匹配转录保护级别；绝不按默认 umask 权限创建。
- 携带任意工具调用（无论有无 id）的模型尾部一律判为 interrupted，绝不判为干净完成。
- 守卫下游的一切故障（台账读失败、转录读失败、追加失败）均退化为“不发出终态”，绝不发出错误终态。
- 台账写入失败永不影响 prompt 执行或关停冲刷；台账移动失败永不阻塞归档/取消归档（仅告警）。

## 验证计划

- 单元测试台账模块：追加/读取往返、半截尾行容错、半截尾行封口（封口碎片不会与下条追加融合）、悬挂归约、最近终态窗口截取。
- 用既有 FakeAgent 测试桩单元测试 bridge 写入点：准入写 `in_flight`、完成写终态、`daemon_shutdown` 冲刷、排队准入记 `in_flight` 且关停时全部冲刷、尽力失败隔离。
- 用真实 `SessionService` 夹具单元测试各对账分支：干净尾部 → completed、`interrupted_prompt`/`interrupted_turn` → interrupted、无 id functionCall 尾部 → interrupted、转录缺失 → fail closed、无悬挂 → 无操作、多悬挂 → fail closed（不追加）、已完结后排队交错（`[A if, B if, B cancelled]`）→ 归因给 A、合法交错（真实时间轴上 `[if p1, if p2, term p1]`）→ 归因给 p2、陈旧尾部（最后写入早于准入）→ fail closed、排队未派发（`[A if, B if, A term]` 且 A 终态晚于其回合）→ fail closed、后续已完结 prompt 之前的陈旧悬挂 → fail closed、准入后压缩检查点 → fail closed、准入后纯 system 记录尾部 → fail closed、无 id functionCall 后跟一条通知 → interrupted（两道守卫读同一裁剪尾部）、无 id functionCall 后跟一整窗通知 → interrupted（通知裁剪必须先于有界尾窗切分，否则窗口只剩通知、可分类尾部为空而全转录归因循环仍会错判 `completed`）、外形似通知的真实用户尾部 → fail closed（来源绑定完成守卫）、晚于更早回合悬挂无 id functionCall 的通知 → fail closed（`provenance === 'system'` 跳过的归因方向：计入通知会为从未派发的 prompt 错写 `interrupted / daemon_lost`——上述纯通知用例无法见证此路径，因为完成守卫即便删去跳过也会否决该形态）、assistant 尾部后跟通知 → completed（跳过的另一方向：通知不得成为最后一条可见非 `system` 写入）、本地处理斜杠命令（被累加器弹出的 user 记录加其 `slash_command` 结果记录）→ completed、幂等性。
- 单元测试 `sessionService` 中侧车生命周期：归档/取消归档移动台账、移动失败仅告警、目标已存在时合并而不卡死、会话删除清除双态文件、insight/用量扫描跳过 `.ledger.jsonl`。
- 通过 `POST /session/:id/load` 做路由级测试：字段存在性、无台账时省略、attached 加载跳过对账、活跃 prompt 跳过对账、resume 响应不含 `promptTerminals`。
- 在仓库根执行最终 `npm run build` 与 `npm run typecheck` 验证。
