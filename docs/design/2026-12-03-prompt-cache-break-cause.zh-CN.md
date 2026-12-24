# Prompt 缓存失效原因检测

[English](2026-12-03-prompt-cache-break-cause.md) | [简体中文](2026-12-03-prompt-cache-break-cause.zh-CN.md)

**状态：** 提议中。对应 issue #19129，归属 prompt 缓存 tracker #8277。分两步
交付（第 8 节）。代码引用基于 `main` 的 `cd7089c408` 加上本次改动。

## 问题陈述

服务商对命中缓存的输入只按正常输入价格的一部分计费。在 Anthropic 上，读取缓存
的价格是基础输入价格的 0.1 倍，部分模型更低：Opus 5.5 和 Sonnet 5.5 为 0.05 倍。
一个请求只能复用到它与之前请求第一个不同的 token 为止。只要 prompt 靠前的部分
变了（工具列表、system instruction、某条旧的历史记录），它之后的全部内容就要
按全价重新计算，服务商还要把这部分重新写入缓存。

这种回退不会让任何请求失败，只会让请求变慢、变贵，因此在有人去看数字之前都不会
被发现。下面这些过去的 prompt 缓存回退都是人工发现的：

| Issue                  | 原因所在                                                                              |
| ---------------------- | ------------------------------------------------------------------------------------- |
| #6338                  | 工具声明的顺序                                                                        |
| #11550, #14246, #14678 | system instruction 内部的内容在变（memory 层、git status、上下文文件）                |
| #8452                  | 按大小触发的 microcompaction 改写了已缓存的历史                                       |
| #5942, #11627          | 服务商代码层：断点位置、DashScope 图片重新附加                                        |
| #2986                  | 消息内容完全相同（只有 `cache_control` 的位置和请求元数据不同）；只在一个服务商上复现 |
| #18498                 | 某些轮次缺少断点                                                                      |

在 #2986 中，报告者给抓到的请求里每条消息算了哈希，以此证明前缀逐字节一致。
本设计把这种比对自动化，对每个请求都做。

## 现状

- 缓存的输入 token 已经被解析并统一为 `usageMetadata.cachedContentTokenCount`。
  `GenAiUsageProvenance`（`packages/core/src/telemetry/gen-ai-usage.ts:10`）
  记录服务商究竟有没有报告缓存数。
- 命中率已在 `/stats` 中计算（`packages/cli/src/ui/utils/computeStats.ts:74`），
  #8284 提议把它导出为指标。目前没有任何地方记录命中率下降的原因。
- 其他 agent 中的先例：Claude Code 公开 changelog 2.1.260 在 `/cost` 和状态栏的
  `prompt_cache` 字段里加入了 prompt 缓存未命中的可能原因，举的例子是工具定义或
  系统指令变化、空闲超过 TTL；2.1.280
  又把 thinking 模式的变化列为可指名的原因。Codex 在每次 WebSocket 请求前检查
  新的输入是否以"上次输入 + 上次回复"开头，若是则只发送新增部分
  （`codex-rs/core/src/client.rs`，`get_incremental_items`）。本设计把同样的前缀
  比对用于诊断。

## 目标

1. 主会话或子 agent 请求的缓存 token 数大幅下降时，记录一行日志，写出可能的原因。
2. 原因要具体到可以据此行动：哪一部分变了、哪个工具、从第几条历史开始，或者客户端
   什么都没变。
3. 不改变任何请求，只做观察。
4. 逻辑放在一个不做 I/O 的小模块里，使每条规则都能做单元测试。

## 非目标

- 对服务商转换之后实际发出的请求做指纹。v1 覆盖不到出在服务商代码层的原因
  （#5942、#11627）；见待定问题。
- 检测缓存只是不再增长、但没有下降的情况，例如断点缺失（#18498）。这种情况没有
  可解释的下降。
- 检查上一条回复是否被原样发回。这只对会把生成的 token 也留在缓存里的自托管引擎
  有意义（SGLang；vLLM 仅限完整块），而且需要识别服务商类型。留作后续工作。
- 副请求：旁路查询、压缩摘要、prompt hook、forked agent 和标题生成。它们既不参与
  比较，也不作为基线（第 1 节）。
- 不经过 `LoggingContentGenerator` 的请求，例如直接调用 SDK client 的托管旁路查询
  模型。
- 任何面向用户的展示（`/stats`、状态栏）。要等阈值校准之后再做。

## 方案设计

### 1. 跟踪单位：每个 chat 一个跟踪器，由日志包装层保存

每个服务商的 generator 都包在 `LoggingContentGenerator` 里，所以每个请求和它的
usage 都经过同一个地方。检查在 `generateContentStream` 和 `generateContent` 的同步
前段开始（`packages/core/src/core/loggingContentGenerator/loggingContentGenerator.ts:703`
和 `:492`），即第一个 `await` 之前，此时调用方的异步上下文还在。响应在没有错误、
中断或空闲超时的情况下结束后，检查在 `api_response` 日志旁边结束（`:1226` 和
`:568`）。这里读到的 usage 对象就是服务商自己返回的那个，provenance 完好。

一个登记表（`packages/core/src/telemetry/prompt-cache-break-tracking.ts`）为每个
chat 保存一个跟踪器。一个 chat 由拥有它的配置的会话 id 加 agent 键确定：agent 键取
`subagentIdentityContext` 里的子 agent 调用 id，没有则取 `subagentNameContext` 里的
辅助名称，再没有则为 `main`。日志标签是子 agent 名称或 `main`。最多保存 10 个
chat，最早的先删。10 个的上限和按 agent 分开的键照搬 Claude Code，
它同样按 agent id 区分子 agent。

子 agent 的一次运行结束时，它的跟踪器随之删除，与 Claude Code 在 agent 运行结束时的
做法相同，这样已结束的运行不会把仍在用的 chat 挤出上限。`AgentHeadless.execute`
在返回或抛错时删除，`AgentInteractive` 在进入终止状态（完成、失败、取消）时删除。
不这样做的话，一个会话启动 10 次子 agent 运行就会把主 chat 挤出去，主 chat 下一次
有缓存数的响应就不做比较。**改动之处：** headless agent 可能用同一个调用 id 再次
执行 `execute`（stop hook 续跑、常驻轮次）。这次运行没有基线，第一次有缓存数的
响应不做比较：结果是少报一次，而不是误报。

**跟踪哪些请求。** Claude Code 给每个请求都打上查询来源标签，按白名单跟踪（主线程、
SDK、agent）。qwen-code 的请求没有这种标签，而发出 chat 请求的唯一调用处
（`packages/core/src/core/llm-chat.ts` 的 `apiCall`）所在的文件已被行数上限（#19027）
卡在天花板上。**改动之处：** v1 改用排除法，不用白名单。满足以下任一条件的请求被跳过：

- prompt id 属于内部 id（`isInternalPromptId`：`side-query:*`、`forked_query`、
  `prompt_suggestion`、`speculation`）；
- 请求在 `runAsSideRequest`（`packages/core/src/utils/side-request-context.ts`）
  内发出。这是一个 AsyncLocalStorage 标记，设在不属于 chat 的调用处：
  `BaseLlmClient` 的三处模型调用（`packages/core/src/core/baseLlmClient.ts:610`、
  `:782`、`:801`）、`PromptHookRunner`（`packages/core/src/hooks/promptHookRunner.ts:330`；
  托管模式的 hook 模型把自己的 generator 交给它调用），以及 ACP 文本生成
  （`packages/serve/src/support/acp-integration/generation.ts:242`）。

需要这个标记，是因为有四种副请求沿用当前轮的 prompt id，否则会和主对话共用一个
跟踪器：压缩（`packages/core/src/services/chatCompressionService.ts:1310` 和
`:1437`）、next-speaker 检查（`packages/core/src/utils/nextSpeakerChecker.ts:99`）
和 omni 召回（`packages/core/src/omni/memory-side-query.ts:262`，由
`client.ts:5427` 调用）。四种都经过 `BaseLlmClient`。例如冷路径压缩几乎读不到缓存，
没有标记时会被报告为从 150,000 降到约 0；而下一次主请求（历史变小后约 10,000）
又会跟这个 0 比，而不是跟 150,000 比，这次预期内的下降就被掩盖了。

并行旁问（`isConcurrentSideQuery`，在进行中的回合旁边发出的用户提问）是主对话在
同一份历史上的请求，所以按 `main` 跟踪。

v1 不给副请求单独的基线：它们大多是一次性的 prompt（一个标题、一份分类器记录），
没有可比的前一次。Claude Code 同样不跟踪这些。它把自己的压缩请求并入主线程的状态，
因为那个请求沿用主线程的缓存参数；qwen-code 中最接近的是共享前缀的压缩路径
（`promptCacheSharing: true`），留到以后。

### 2. 指纹

对每个即将发出的请求，跟踪器按包装层收到的请求（`contents` 统一为
`Content[]`）计算：

| 部分                    | 指纹                                                       |
| ----------------------- | ---------------------------------------------------------- |
| 模型                    | 字符串本身                                                 |
| system instruction      | 一个哈希，外加字符数                                       |
| 工具                    | 每个声明一个哈希，保留顺序；不是函数声明的工具以其类型为名 |
| 工具配置、thinking 设置 | 各一个哈希（`toolConfig`、`thinkingConfig`）               |
| 历史                    | `contents` 中每条记录一个哈希                              |

- 哈希使用 SHA-256（`node:crypto`，与 core 其他地方一致），输入是规范化的 JSON：
  键排序，去掉 `undefined`。
- 历史记录上的内部标记以 Symbol 为键（`packages/core/src/utils/api-history-metadata.ts`），
  不会被序列化。
- 只保存哈希、计数和工具名，从不保存内容。
- 不属于 prompt 的字段不计入。特别是 `maxOutputTokens` 每次请求都会在 `LlmChat`
  中被调整，计入的话大多数请求都会显示为"有变化"。

### 3. 两个阶段与基线

- **每次尝试之前。** 每次重试尝试都会再调用一次包装层。发送前跟踪器只记下别处
  拿不到的东西：请求的引用、异步上下文（agent、副请求标记）、到此为止记下的改写
  说明数，以及本次请求申请的缓存保留时间。这里不算任何哈希，所以不会推迟发送。
- **成功且报告了缓存数的响应之后。** 这时才给请求算指纹，与基线比较，用基线的
  缓存数判断本次的缓存数，然后把本次请求设为基线。失败、中断或没有缓存数的尝试
  从不计算哈希。
- **成功但没有报告缓存数的响应之后。** 什么都不变。这次请求不成为基线，下一个
  报告了的缓存数仍和上一个报告了的比较，待处理的改写说明也留给那次比较。
- **尝试失败或中断之后。** 句柄被丢弃，基线保持为最近一次成功的请求。

基线必须是最近一次成功的请求，而不是最近一次尝试。重试循环位于包装层之上（在
`LlmChat` 和 `BaseLlmClient` 中）。如果工具变了，而第一次尝试收到 429，那么拿重试
去跟这次失败的尝试比较，会发现没有变化，从而把原因归给服务商。句柄还能防止两个
重叠的尝试互相完成对方的比较。

### 4. 下降到多少算失效

设 `B` 为基线的缓存 token 数，`C` 为本次的缓存 token 数。两个数都有报告，且
`C < 0.95 × B`、`B − C ≥ 2,000` 时，算作失效。

- **初始值。** 0.95 和 2,000 是初始值，要根据只记录日志的数据按服务商校准，
  在检测模块里作为两个常量集中存放。
  `B = 48,000` 时，`C = 45,700` 不算失效（高于 45,600），`C = 6,000` 算失效。
  `B = 20,000` 时，`C = 18,500` 不算失效，因为只降了 1,500。
- **"有报告"。** `GenAiUsageProvenance` 表明服务商报告了缓存数时，算作有报告。
  没有 provenance 的情况下，`cachedContentTokenCount` 存在即算有报告。没有报告的
  数从不当作 0：跳过比较，并保留原基线。
- **小幅下降。** 低于阈值的下降不报告。缓慢、反复的损失体现在命中率里（#8284），
  不在这里。

### 5. 写出原因

`pending` 与 `baseline` 之间的每一处差异都按前缀顺序列出：

1. 模型变了（旧 → 新）；
2. 工具变了：新增和删除的工具名；两边都有的工具写"`X` 的声明变了"；只有顺序
   不同时写"顺序变了"（#6338）；
3. system instruction 变了（字符数增减）；
4. 工具配置或 thinking 设置变了；
5. 历史：在基线长度范围内第一个不同的位置，写成"第 N 条不同（角色、part 类型）"，
   或者"历史比之前短"。如果有待处理的改写说明，附在后面（第 6 节）。

如果没有任何差异，这一行写"服务商转换之前 prompt 未变"，并附上距上次成功响应的
分钟数。它不写"服务商原因"：出在服务商代码层的变化（#5942、#11627）在这里同样
显示为未变，所以 v1 看不到它们，也不能把它们归给服务商。断点缺失（#18498）不会
造成下降，也就不会有日志行。

能得知申请的缓存保留时间时，再写明间隔是否超过它。适用的是基线请求申请的保留
时间，因为被读取的缓存条目最后是由那个请求刷新的。

- Anthropic：`cacheRetention` 为 `'ephemeral'` 表示 5 分钟，`'1h'` 表示 1 小时
  （`packages/core/src/core/contentGenerator.ts:147`）。以
  `cacheRetentionByBlock['user.last']` 为准，因为这个锚点覆盖历史
  （`packages/core/src/core/loggingContentGenerator/prompt-cache-lifetime.ts`）。
- 过期可能只过期一部分：设置了 `cacheRetentionByBlock` 时，1 小时的 system 锚点
  可能比 5 分钟的历史锚点活得久，缓存数会下降但不会降到 0。写保留时间时从不要求
  读数为 0。
- 其他情况下写明保留时间未知，不做猜测。DashScope 只在 qwen4 模型上接受
  `ttl: '1h'`，单看设置得不出保留时间（待定问题 3）。

### 6. 有意的历史改写

装入改写后历史的代码会通知登记表，做法与 Claude Code 的压缩和 microcompaction
代码相同。**改动之处：** Claude Code 在生成新消息的地方通知，因为它的调用方一定会发送这些消息。这里
`ChatCompressionService.compress` 和 `microcompactHistory` 返回的是候选结果，调用方
还可能丢弃，所以通知放在真正装入历史的地方：

| 改写                         | 装入位置                                                                                                 | 原因              |
| ---------------------------- | -------------------------------------------------------------------------------------------------------- | ----------------- |
| 压缩                         | `LlmChat.tryCompress`（`packages/core/src/core/llm-chat.ts:3183`）                                       | `compaction`      |
| 快速压缩（不调用模型）       | `LlmChat.compressFast`（`packages/core/src/core/llm-chat.ts:3335`）                                      | `compaction`      |
| 发送前的 microcompaction     | `applyMicrocompactionResult`（`packages/core/src/core/microcompaction-apply.ts:124`），只在省下 token 时 | `microcompaction` |
| 模型要求的裁剪（prune 工具） | 同一个 `applyMicrocompactionResult`                                                                      | `microcompaction` |
| 内存压力下的 microcompaction | `packages/core/src/services/memoryPressureMonitor.ts:747`                                                | `microcompaction` |
| `qwen serve` 中的压缩        | `packages/cli/src/serve/hosted-context-compression.ts:659`，提交之后                                     | `compaction`      |

被丢弃的候选结果不留通知。例如按大小触发的 microcompaction 什么都没清掉时，返回的
结果说明里省下 0 个 token，`client.ts` 不会装入它；估算没有变小的快速压缩返回
NOOP。没有改写却留下通知，会把下一次无关的历史变化误标为预期内。

通知发给指定会话里、当前异步上下文中那个 agent 的 chat（第 1 节）。每个装入点传的
都是拥有这个 chat 的配置，登记表取它的 `getSessionId()`；包装层也用同一个 id
（`this.config.getSessionId()`）作跟踪器的键，而不是追踪上下文里的会话，所以两边
不会对不上。

分叉出的 chat（`isForkedChat`）不留通知。它运行时没有子 agent 身份，通知会落到主
chat 的跟踪器上，把主 chat 下一次无关的变化标成预期内；而它自己的请求
（`forked_query`）本来就不跟踪（第 1 节）。`tryCompress` 和 `compressFast` 对它跳过
通知。

- **标注，而不是不报。** 下一次报告发现历史差异时，会带上这个原因（"expected after
  microcompaction"）。**改动之处：** Claude Code 在压缩后重置基线，跳过下一次比较。
  标注可以让触发过于频繁的有意机制（如 #8452）仍然能被看到、被计数，这也是 triage
  的要求。
- **覆盖不完全。** 其他改写（其他调用方的 `setHistory`、截断、回退）显示为没有标注
  的历史差异。
- **请求进行中的改写。** 内存压力触发的 microcompaction 可能在请求进行中执行。
  一条说明只标注在它被记下之后才开始的请求上。请求进行中才记下的说明留给下一次
  请求，因为改写后的历史在下一次请求的指纹里。
- **改写不重置基线。** 这样比较仍有意义，报告也能显示这次改写损失了多少缓存。

### 7. 输出

- 一行 debug 日志（标签 `PROMPT_CACHE`），例如：
  `[prompt-cache] cached input fell 48,000 → 6,000 (main): tools changed (declaration of agent changed)`。
- 第二步（第 8 节）中，一个 OpenTelemetry 日志事件 `qwen-code.prompt_cache_break`，命名沿用
  `packages/core/src/telemetry/constants.ts`。字段：各项变化标志、前后两个计数、
  第一个不同的历史位置及其角色、间隔分钟数、工具名。MCP 工具名来自用户配置，
  因此统一替换为 `mcp`。
- 不记录、不导出任何内容。

### 8. 分步交付

按照 #19129 上 triage 的建议，分两个 PR 交付：

1. **检测器和 debug 日志行。** 纯逻辑模块
   （`packages/core/src/telemetry/prompt-cache-break.ts`）、登记表、包装层挂钩、
   副请求标记和 debug 日志行。只在调试日志文件开启时（`QWEN_DEBUG_LOG_FILE`，且有
   活动的调试日志会话）做检查，这与工具结果边界诊断已经使用的开关相同，所以其他
   会话不计算任何哈希，也不需要新增设置。用下文的 `fake-openai-server` 脚本验证。
2. **遥测。** OpenTelemetry 事件，以及阈值校准之后的 `/stats` 展示。

## 设计取舍与理由

| 决定                                  | 备选方案                              | 理由                                                                                                 |
| ------------------------------------- | ------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| 挂在 `LoggingContentGenerator`        | 挂在 `LlmChat`（`apiCall`、流结束处） | 一处覆盖所有服务商和所有 chat；服务商的 usage 对象未经复制；`llm-chat.ts` 已到行数上限               |
| 键 = 会话 + agent，最多 10 个         | 每个 `LlmChat` 实例一个跟踪器         | 包装层拿不到 chat 实例；会话和 agent 取自配置和 AsyncLocalStorage，与 Claude Code 相同               |
| 排除带标记的副请求和内部 id           | 按白名单跟踪 chat 请求（Claude Code） | 白名单需要在 `llm-chat.ts` 里加标记；排除法覆盖了找到的所有非 chat 调用处（第 1 节）                 |
| 基线 = 最近一次报告了缓存数的成功请求 | 最近一次尝试，或任意响应              | 重试位于包装层之上；失败的尝试或没有缓存数的响应都不能吸收掉变化                                     |
| 逐条历史哈希加前缀比对                | 整个历史一个哈希                      | 能指出缓存在哪一条被切断，而不只是"历史变了"                                                         |
| 标注有意的改写                        | 重置基线或不报（Claude Code）         | 让有意但过于频繁的改写（#8452）仍然可见                                                              |
| 在装入历史处通知                      | 在生成处通知（Claude Code）           | 这里生成的是调用方可能丢弃的候选结果；没有改写却有通知，会误标下一次变化                             |
| 响应完成后、且有缓存数时才算哈希      | 发送前算；或只在失效时算              | 哈希不在发送路径上，失败或没有缓存数的尝试不用算；只在失效时算的话，要拿可能已被原地改过的记录做比较 |
| 子 agent 运行结束时删除它的跟踪器     | 只靠 10 个的上限                      | 已结束的运行会把主 chat 挤出去；再次运行时没有基线，只会少报一次                                     |

## 约束与风险

- **看不到服务商代码层的变化。** 转换之后发生的变化（断点位置、DashScope 图片
  重新附加、服务端 chat template 重新渲染历史）会显示为"prompt 未变"。输出必须把它
  称为可能的原因，而不是确定的结论。
- **中断的尝试。** 如果一次尝试在 prompt 处理完之后才被中断，服务商可能已经缓存了
  它的 prompt。下一次比较的对象就是更早的基线，可能会列出一个缓存其实已经吸收了
  的变化。
- **usage 对象。** provenance 的查找以 usage 对象为键。包装层读取的是服务商
  generator 返回的那个对象，包装层自己的遥测已经依赖它。如果某个服务商层复制了它，
  标记就会丢失，转而使用回退规则。测试必须覆盖每个服务商通道。
- **没打标记的调用方。** 将来如果有新代码绕过 `BaseLlmClient`、直接调用 content
  generator 又没打标记，它会被当作所在 chat 的请求跟踪。后果是 debug 日志里多出一条
  误报，而不是掩盖真实的失效。`GeminiClient.generateContent`（`client.ts`）就是这样
  一条路径，但目前除测试外没有调用方。
- **开销。** 每个有缓存数的响应算一次指纹，在最后一个分块之后、流结束之前，推迟的
  是流的结束，不是发送。在 Apple M4、Node 24 上实测（15 次取中位数；合成的历史由
  读文件结果组成，40 个工具声明，40,000 字符的系统提示）：5 万 token（301 条记录）
  0.9 ms，20 万 token（301 条记录，0.93 MB JSON）1.2 ms，20 万 token 分成 2,001 条
  记录 4.4 ms，20 万 token 加 5 张 1 MB 图片（7.6 MB）6.5 ms。相当于对同一请求做
  一次 `JSON.stringify` 的 2 到 6 倍。如果影响明显，只对基线之后新增的记录计算
  哈希，其余按引用比较。
- **`qwen serve` 共用上限。** 登记表按进程保存，而 `qwen serve` 在一个进程里运行
  多个会话。活跃的 chat 超过 10 个时，最早的被删除，它下一次有缓存数的响应不做
  比较：结果是少报，而不是误报。
- **请求进行中的原地修改。** 指纹在请求完成时计算。`LlmChat` 每次发送都新建请求
  数组，所以请求进行中增删的记录不影响它；但被原地修改的记录对象，算进去的是修改
  后的样子。
- **阈值。** 阈值是初始猜测值。各服务商统计缓存 token 的方式不同：GPT-5.6 之前的
  OpenAI 模型按 128 token 的倍数取整。在做任何面向用户的展示之前，按服务商校准。

## 验证计划与验收标准

**单元测试**（纯模块）：

- 第 5 节的每一种原因；
- 用第 4 节的数字测试阈值边界；
- 重试：第一次尝试在工具已变化的情况下失败，第二次成功且读数下降，原因应为工具；
- 中断：基线不变；
- 请求进行中记录的改写原因标注在下一次请求上，而不是这一次；
- 没有报告的计数：不做比较，保留基线和待处理的改写说明；
- 保留时间取自基线请求；
- 登记表：子 agent 与会话互不干扰；副请求和内部 id 既不比较也不保留；10 个的上限；
  子 agent 运行结束后删除其跟踪器；改写说明按 agent 和会话送达，分叉 chat 不发说明；
- 包装层：检查在第一个 `await` 之前开始（能看到副请求标记），只在成功响应之后用
  服务商的 usage 对象结束；检查抛错不影响请求；
- 每个打标记的调用处都在标记内发出模型调用；
- 只有键顺序不同：不算变化；
- Symbol 标记：被忽略。

**集成测试**（`integration-tests/cli/prompt-cache-break.test.ts`，属于 no-AK
门禁）：CLI 对接 `integration-tests/fake-openai-server.ts` 运行。它返回的
`cached_tokens` 是一个请求与同一 chat 上一次请求共享的前缀，与服务商的前缀缓存
一致：

- 提示不变时的部分下降：服务端把一次的缓存数减半，唯一的一行说明 prompt 未变，
  不要求降到 0；
- 压缩：唯一的一行把下降标为压缩后的预期变化，压缩请求本身既不报告，也不成为主
  chat 的基线；
- 请求体：检查开和关时，服务端收到的请求体相同。

修改工具描述、microcompaction、429 后重试、被排除的副请求、间隔超过请求的保留
时间，只有单元测试覆盖。OpenAI 兼容的请求不带请求的保留时间，所以保留时间相关
的情况要走 Anthropic 通道。

**验收标准：**

1. 不注入任何变化的运行中，不报告任何失效。
2. 每一个注入的变化都恰好报告一次，原因与预期一致。
3. next-speaker 检查、压缩和 prompt hook 请求不产生报告，也不改变主对话的基线。
4. 功能开启与关闭时，假服务器收到的请求体逐字节一致。

**真实流量：** 在 DashScope、Anthropic 和另一个 OpenAI 兼容端点上只记录日志运行。
人工抽查一部分报告，按服务商记录原因写对的比例，然后再做任何面向用户的改动。

## 待定问题

1. 后续版本的挂钩层级：是否为 DashScope 和 Anthropic 加上实际请求层的指纹，以覆盖
   服务商代码层的原因？
2. 第二步的输出：OpenTelemetry 事件是否也要发给使用统计 logger？
3. DashScope 隐式缓存和显式断点的缓存保留时间各是多少？v1 是否应改为从转换后的
   请求里读取申请的 `ttl`，而不是读设置？
4. 自托管引擎的回复检查（见"非目标"）是否要与服务商识别一起排期，还是等到有人
   报告此类情况再做？
5. 等 `llm-chat.ts` 有空间加标记后，后续版本是否改为像 Claude Code 那样按白名单
   跟踪 chat 请求？
