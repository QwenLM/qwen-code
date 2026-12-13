# 内容通道开头的 thinking 块降级

[English](2026-12-02-leading-thinking-block-demotion.md) | [简体中文](2026-12-02-leading-thinking-block-demotion.zh-CN.md)

状态：已在 `fix/leading-thinking-demotion` 上实现。

## 问题

部分 OpenAI 兼容提供方会返回没有 `reasoning_content` 的混合思考响应：推理内容
直接写在 `content` 里，由一个或多个成对的 `<think>`/`<thinking>` 块组成，后面
再跟答案。转换器的 content-only 分类器会把开头的成对块判为 `clean`，于是整个块
进入可见通道，并在后续请求中被回放进历史。这就是 #10791 记录的泄漏。

## 规则

当开启 `contentOnlyThinkingTagLeaks` 且本轮没有结构化推理时，开头一个或多个连续、
成对的 `think`/`<thinking>` 块，如果后面紧跟可见答案，就降级为 thought 部分，只有
答案保持可见。

规则刻意保持狭窄：

- 只有块、没有答案的响应保持可见，但 tool-call finish 的已完成块按推理处理；
- 可见正文之后的标签不解析；
- 前导块之后的 fenced code 里的标签不解析；前导块内部的 fenced 闭合标签仍按结构
  处理（follow-up）；
- 序列开头的块未闭合视为 `PROTOCOL_TAG_LEAK`；
- 第一个块之前的未决 opening 前缀在 clean end 和非 streaming 下会报泄漏，finish
  分片则沿用转换器已有的释放行为；
- 成对块之后被截断的后续块或未决前缀会原样释放；
- streaming 与非 streaming 使用同一降级规则。

## 状态机

`LeadingThinkingBlockDemoter` 维护一个增量解析状态，而不是每收到一段增量就重扫
整个缓冲区：

- `leading`：跳过第一个块之前的空白，或判定本轮不是以块开头；
- `inBlock`：扫描嵌套标签，直到开头块配对；
- `settled`：至少有一个块已闭合；下一个非空白字节要么是另一个 opening tag，要么
  是可见答案。

解析器保留原始分片用于逐字释放，并单独记录每个块的正文。只扫描未消费的尾部，
因此块正文不会被重扫；已消费的正文会离开扫描缓冲区。结尾的未完成标签会继续持有；
只对第一个块之前的未决 opening 前缀设置上限（128 字节，与转换器的 quarantine
上限一致）。已确认的 opening tag 会一直持有到闭合或流结束，与转换器对生产泄漏
候选的处理保持一致。

## 释放结果

解析器会得到以下六种判定；截断或中止的流会丢弃缓冲区：

1. **降级**：成对块加答案；先输出开头空白，然后每个块一个 thought 部分（下一个
   块前的分隔空白并入前一个 thought），最后输出答案文本。
2. **仅块**：有块但没有答案；原始字节逐字释放并保持可见。
3. **未闭合**：序列开头的块始终没有配对；原始字节被释放，调用方抛出
   `PROTOCOL_TAG_LEAK`。短的未决 opening 前缀在 clean end 和非 streaming 下会报
   泄漏，但 finish 分片可能释放它；成对块之后被截断的后续块或前缀会原样释放，不报
   泄漏。
4. **作为推理结算**：本轮不再是 content-only（例如收到了 `reasoning_content`）；
   已配对的保留块会作为 thought 部分交付，始终未配对的打开块仍抛出
   `PROTOCOL_TAG_LEAK`。
5. **takeover 时释放**：tagged-thinking takeover 会把裸的未决前缀按可见正文
   原样释放，不报泄漏；随后的候选由 tagged parser 处理。
6. **capped prefix**：流仍未结束时，第一个块之前的未决 opening 前缀超过 128
   字节；缓冲区原样释放，不报泄漏，并放弃本回合的降级。最终 flush 时同一前缀会
   被判为 `unclosed`。

streaming 传输错误或已完成但被中止的结束时，缓冲区会被丢弃而不交付。释放会把原始
块展示给用户，并把该次尝试标记为已交付内容，从而关闭 transport replay。丢弃时会
记录字节数。正常结束时会 flush；非 streaming 响应会检查同一个未闭合判定。

## 工具调用结束

解析到 tool calls 的 finish（无论 tool call 在本分片还是更早的分片完成）没有
可见答案，但已闭合的开头块仍然是推理。检测器把这种 finish 视为已解析答案来做
降级：块变成 thought 部分，函数调用随后输出。没有 tool call 的仅块 finish 仍然
保持可见。

## 验证

- 单元测试覆盖持有、降级、仅块、未闭合、capped prefix、增量分片、超过 64 KiB 的
  块、标签内空白、分隔空白、whitespace-only 尾部和 tool-call finish。
- 转换器测试覆盖非 streaming 泄漏判定、空白字符类、tool-call finish，以及 demoter
  停用时转换器自身的 confirmed-opening hold。
- pipeline 测试覆盖 clean end 前缀泄漏、成对块加未闭合块、中止的 clean end、
  tool-call finish，以及传输错误时的丢弃。
- 完整 `openaiContentGenerator` 测试、`tsc --noEmit`、eslint 和 prettier 必须通过。

## 被否决的方案

- 传输错误时释放缓冲区：会泄漏块并禁用 replay。
- 对整个缓冲区设 64 KiB 上限：最长的生产推理块会被逐字释放而不是降级。
- 解析正文之后或 fenced code 内的标签：会改写合法的字面示例。

## 后续

前导块内部的 fenced `</think>`/`</thinking>` 仍会闭合该块，因为块扫描器不跟踪
fence 状态。让扫描器跳过 fenced 闭合标签属于后续工作；本设计只保证答案侧的 fence
免疫。

如果 #10559 的输出边界工作落地，可以把该检测器并入。其他泄漏形态（#10700、
#10797）不在本设计范围内。
