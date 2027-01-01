# Managed Web Shell 中所有已记录工具的卡片

[English](2026-12-13-managed-web-shell-tool-details.md) | [简体中文](2026-12-13-managed-web-shell-tool-details.zh-CN.md)

状态：已实现（QwenLM/qwen-code#20258 第 6 项），2026-12-13。自 #20486（2026-12-14）起，重新展开卡片会复用之前的读取结果；在此之前，重新展开会再读一次。

## 问题与现状

Hosted 把每个工具调用以安全的 `item.tool_call.updated` 事件发给 Web Shell，事件里只有类型、调用 ID、标题、状态、Todo 快照和来源序号，从不携带调用的参数或输出。Managed Web Shell 通过已保存详情的读取接口（[服务端设计](2026-12-12-managed-tool-details-coverage.zh-CN.md)）按需补上这些内容，但只对两种卡片这样做：

- 只有展开的卡片是 Shell 或 ReadFile 卡片时，详情读取函数才会运行。
- 在 Hosted 会话里，其他卡片展开后都是空的，包括 MCP 调用、网页抓取、glob、子 Agent，以及其他由通用 Arguments/Result 面板绘制的卡片。文件写入和编辑卡片不显示内容或改动对比，Skill、提问和 advisor 卡片也什么都不显示。

服务端已经为每个已记录的工具调用返回有界的详情，并且说明了缺少什么：`inputStatus`（`available`、`too_large`、`unavailable`）、`resultStatus`（`available`、`omitted`、`unavailable`）和 `mediaOmitted`。Web Shell 没有读取这些字段，所以当参数超过 4 KiB、调用没有记录结果、或结果里带图片时，卡片不会给出任何说明。

提供读取函数的两个 Managed 视图（会话页和子会话弹窗）各自带着一份相同的映射代码。

## 目标与范围

### 目标

- 对每个展开后缺少参数或输出的 Managed 工具卡片读取已保存的详情，而不只是 Shell 和 ReadFile。
- 在通用面板中显示读回的参数和结果，在编辑卡片中显示读回的改动对比，在写入卡片中显示读回的内容，并显示失败的编辑或写入所记录的错误。
- 在参数过大无法显示、没有记录结果、以及结果中的媒体被略去时给出说明。
- 两个 Managed 视图共用一个读取函数。
- 所有没有详情读取函数的视图（本地 daemon Web Shell 和导出的对话记录）的加载行为不变：不发起读取，也不显示说明。只有下文编辑与写入卡片的兜底逻辑会改变这些视图的渲染。

### 不在范围内

- 服务端、契约或事件的改动。读取接口和这些字段都已存在。
- 显示媒体。读取接口从不返回媒体，卡片只说明媒体被略去。
- 为 `resultStatus: omitted` 加说明。读取接口会把 Harness 自己的省略提示作为输出文本返回，卡片已经会显示它。
- 为 `inputStatus: unavailable` 加说明。这表示调用不在保留的历史中，卡片除了不显示 Arguments 之外也无法解释得更好。

## 设计

### 哪些卡片会读取

详情包装组件对每张所在工具组可见的展开卡片启用，而不再只对 Shell 和 ReadFile 卡片启用。读取函数保留现有的限制：只有提供了读取函数（仅 Managed 视图）、卡片已经结束运行、并且缺少 `args` 或 `rawOutput` 时才会读取。读回的结果按读取函数、调用 ID、状态和来源序号保存，所以收起再展开卡片不会重新读取。

通用面板移到同一个包装组件内部。是否显示 Arguments 或 Result 部分，改为根据读回后的工具判断，而不是根据发布的事件判断。这段判断移到一个辅助函数里，但规则不变。

### 编辑与写入卡片

编辑卡片本来就根据 `old_string`/`new_string` 参数生成改动对比，所以对已完成的编辑来说，读回参数就够了。但卡片的文本兜底逻辑只读取事件里的内容块，而 Hosted 从不发送内容块。现在，当编辑或写入卡片既没有改动对比也没有内容块时，会显示：

- 对失败或取消的调用，显示其记录的输出文本，例如拒绝或错误信息；
- 否则，把写入调用的 `content` 参数作为纯文本显示。

这只是卡片里的兜底逻辑。共用的改动对比生成函数不变，所以附件视图不受影响。本地 Web Shell 使用同一张卡片，但本地事件带有内容块，所以只有调用既没有改动对比也没有任何内容块时，本地卡片才会走到这个兜底逻辑。

### 说明

读取函数把读取接口的状态字段转换为说明：

| 读取字段                      | 说明                                          | 显示在                            |
| ----------------------------- | --------------------------------------------- | --------------------------------- |
| `inputStatus: "too_large"`    | Arguments are too large to show.              | 所有卡片                          |
| `resultStatus: "unavailable"` | Output is unavailable for this tool call.     | 除 Shell 和 ReadFile 外的所有卡片 |
| `mediaOmitted: true`          | Images and files in the result are not shown. | 所有卡片                          |

Shell 和 ReadFile 卡片在没有记录输出时已经会显示"Output is unavailable"这句话，所以这两种卡片上跳过结果说明，避免重复。这条说明复用已有的这句文案。只有另外两条文案是新增的，加入英文、简体中文、繁体中文、俄文和阿拉伯文五套语言包。早于这些字段的服务端不会发送它们，因此不会出现任何说明。

### 共用读取函数

新增的 `managed-tool-details.ts` 根据 provider 的详情读取接口、会话、客户端 ID 和截断标签构建读取函数。两个 Managed 视图都改用它，替换各自的副本。它保留现有的映射规则：Item ID 取调用 ID 的最后一段，结构化的 Shell 结果优先于文本，`null` 输出映射为没有输出，被截断的文本附加截断标签。

## 受影响的文件

- `packages/web-shell/client/components/messages/tools/ToolDetailsContext.tsx`：读取函数返回说明；包装组件把说明传给子组件。
- `packages/web-shell/client/components/messages/ToolGroup.tsx`：所有卡片都读取、通用面板放入包装组件、说明、编辑与写入卡片兜底。
- `packages/web-shell/client/components/managed/managed-tool-details.ts`（新增）、`ManagedSessionsPage.tsx`、`ManagedChildSessionView.tsx`：共用读取函数。
- Web Shell 的五套语言包：两条新文案。
- `packages/managed-agent-server/README.md` 和[服务端设计](2026-12-12-managed-tool-details-coverage.zh-CN.md)中的待定问题：指向本设计。
- 测试：`ToolDetailsContext.test.tsx`、新增的 `managed-tool-details.test.ts`、`ManagedSessionsPage.test.tsx` 中更新的读取函数断言，以及 Managed progress 的 Playwright 用例。

## 风险

- 读者现在能在界面上看到每个调用的更多内容：最多 4 KiB 的写入内容和编辑改动对比，以及完整的 MCP 参数。这些读者与现在已经能看到 Shell 命令的读者相同，并且上面的服务端设计已经把读取范围放开到所有工具。
- 失败的写入或编辑卡片默认是展开的，所以只要所在工具组可见就会立即读取详情，Shell 卡片现在也是这样。
- 通用卡片在读取期间会被加载提示替换，Shell 和 ReadFile 卡片现在也是这样。

## 验证与验收

- Managed 会话中展开的 MCP 卡片只读取一次详情，并显示记录的参数和输出。收起的卡片不读取任何内容。
- 编辑卡片显示根据读回的 `old_string`/`new_string` 生成的改动对比。写入卡片显示读回的 `content`。被拒绝的写入或编辑显示其记录的错误。
- 参数超过 4 KiB 时显示参数过大的说明。没有记录结果的通用卡片显示结果不可用的说明。带媒体的结果显示媒体说明。没有记录结果的 Shell 或 ReadFile 卡片只显示一次"不可用"文案。
- 已经带有参数和输出的卡片不读取。
- 没有读取函数时，每种卡片的渲染都与之前相同，上面编辑与写入卡片的兜底逻辑除外。
- 两个 Managed 视图都使用共用读取函数；切换会话后，读取仍绑定到新的会话。
- Web Shell 的类型检查、lint 和涉及的单元测试通过；Managed progress 的 Playwright 用例通过。

## 待定问题

- 无。
