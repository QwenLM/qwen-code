# Mod 读取会话身份和消息

[English](2026-12-02-mod-session-identity-messages.md) | [简体中文](2026-12-02-mod-session-identity-messages.zh-CN.md)

状态：提议中。跟踪于 #13749。本文遵循 Claude Code 2.1.332 的插件 API 声明，接续 [Mod 读取环境变量和设置，以及 telemetry](2026-11-27-mod-env-settings-telemetry.zh-CN.md)。

## 问题与现状

Mod 通过 `$.session.messages()` 读取会话到目前为止的内容：diff 查看器据此找出上一轮改过的文件，图表 Mod 据此找出结果可以画成图的工具调用，跟随型 Mod 据此读取上次之后新到的行。按登录方式做统计或限制的 Mod 会读 `$.session.identity()`。Qwen Code 这两个方法都没有，每次调用都抛出 `Mod API not supported`，发出调用的 hook 因此失败。[基线](#基线)记录了观察结果。

## 目标与非目标

目标：

- `$.session.messages()` 按契约的行格式返回主会话，可以整段读，也可以用 `last` 或 `after` 截取；在所有运行 Mod 的宿主中都可用，并作为 API 事件经过其他插件的 hook。
- `$.session.identity()` 返回会话的认证方式，同样经过 hook。
- 两者都不比 Mod 现在能读到的内容透露更多关于用户本人的信息。

非目标：

- `$.session.messages({ as: "api" })`，即 Messages API 格式。检查过的 Mod 没有一个用它，而实现它要把模型看到的每种内容都转换成另一种传输格式。
- `agentId`：读取另一个 agent 的会话。Qwen Code 把子 agent 的记录单独保存，检查过的 Mod 也没有读它的；这种调用回答 `{ deny }`，契约允许对会话读不到的 agent 这样回答。
- 工具调用和结果上的工具存档（`result`）和 `meta`。Qwen Code 没有按 `tool.call` 回答的形状保存存档。
- `$.session.identity()` 中的账号 id、组织和邮箱。

## 兼容契约

以下遵循 2.1.332 的声明。

1. **`$.session.messages(args?)`** 接收 `{ agentId?, as?, last?, after? }`。它的事件 `session.messages` 携带同一个对象。hook 能看到全部四个字段，也可以修改，没有固定字段。
   - 不带 `as` 时返回行，从旧到新。一行是 `{ role, text, toolUses }`：
     - `role` 为 `user` 或 `assistant`；
     - `text` 包含可见的用户提示词或 assistant 文本，无可见文本时为 `''`；
     - `toolUses` 列出 assistant 消息里的工具调用，形如 `{ tool_use_id, tool, input }`；记录里有了结果之后，再加上 `text`（模型读到的内容），工具失败时加上 `isError: true`；
     - 带工具结果的 user 消息加上 `toolResults`，每项为 `{ tool_use_id, text, isError }`；
     - 指定了 `last` 或 `after` 的读取，每行加上 `uuid`。
   - `last` 是 1 到 4096 的整数，表示最新的若干行。`after` 是某一行的 `uuid`，表示它之后的行，从旧到新。两者不能同时使用。都不指定时返回最新的 4096 行。
   - 回答是包含这些行或 `{ deny }` 的 `{ value }`，或者 hook 用来拒绝调用的 `{ deny }`。`{ deny }` 值用于会话读不到的 `agentId`，或指向不存在的行的 `after`；调用方用 `Array.isArray` 区分。
2. **`$.session.identity()`** 接收 `{}`。返回 `{ kind, isVerified }`，以及可选的 `organizationId`、`organizationType`、`email`、`accountId`、`accountCreatedAt` 和 `contextEmail`；或者 `{ deny }`。未知的 `kind` 应按“没有身份的会话”理解。
3. **`$.session.version().qwen.methods`** 只在宿主能读取自身记录时列出 `session.messages`。

## Qwen 的设计决定

- **行来自会话记录。** Qwen Code 已经为每条用户 prompt、assistant 消息和工具结果记下 id（`uuid`）和父记录，恢复会话和分支时也会读回当前链。一行对应这条链上模型历史所依据的每条记录：带 message 的 `user`、`assistant` 或 `tool_result` 记录。工具结果记录读作带 `toolResults` 的 `user` 行，因为 API 把工具结果放在 user 消息里。思考内容不算文本。系统记录（压缩、标题、快照）和界面上的提示行都不是消息。
- **整份记录，包括压缩前的内容。** Qwen Code 压缩时会添加一条摘要记录，文件里之前的记录都保留。行覆盖到目前为止的整份记录，也就是用户看到的内容，而不是模型现在读的摘要；`after` 可以锚定其中任意一行。
- **工具调用和结果。** 宿主按当前注册的工具解析延迟调用。目标不可用、有歧义或已对模型直接可见时，保留记录中的包装调用。钩子使用原生工具名处理消息行，选择 Claude 工具方言的调用方收到对应的内置工具名和字段。`tool_use_id` 用来在不同视图中识别同一次调用。结果文本是该调用的输出或错误。
- **一次读取放进一条宿主消息。** Mod 调用以最大 256 KiB 的消息跨越 worker 边界，长会话的记录放不下。行里的每个字符串截到 8192 个字符，结尾注明省略了多少字符。然后保留放得下的最新若干行；`after` 读取则保留锚点之后放得下的最旧若干行，这样跟随型 Mod 不会漏读，剩下的下次再读。单独一行就放不下时（例如带很多并行工具调用的 assistant 消息），先把它的字符串截到 1024、再截到 128 个字符，最后只保留角色和文本开头；这样只要有行，每次读取至少回答一行，跟随型 Mod 总能往下读。契约已经说明 4096 行之前可能还有更多，Qwen Code 对大小采用同样的规则。 输入的嵌套层级过深时保留外层结构，在截断处添加标记。
- **`as: "api"` 被拒绝，`agentId` 回答 `{ deny }`。** 带 `as` 的调用在没有 hook 回答时抛出 `Mod session.messages: Qwen Code answers rows only; as: "api" is not supported.`，所以 hook 仍然可以回答它。`agentId` 回答 `{ deny: "Qwen Code reads no conversation of agent <id>." }`。
- **身份只说明方式，不说明是谁。** `kind` 跟随会话的认证方式：OpenAI 兼容、Anthropic 或 Gemini 的 key 为 `api-key`，Vertex AI 为 `vertex`，Qwen 自己的登录为 `qwen-oauth` 和 `qwen-subscription`，没有选择认证方式时为 `none`。`isVerified` 为 `false`，没有其他字段。`kind` 透露的不比 `security.auth.selectedType` 多，而后者 `$.settings.read` 已经返回。账号字段会把用户本人的信息交给沙箱里的插件，而 Qwen Code 目前没有任何地方向 Mod 提供这些信息，检查过的 Mod 也不需要。
- **可见的会话内容。** 用户行返回提交的文本。仅含附件的 SDK 消息返回空文本。消息视图排除提示词钩子注入的上下文、文件展开内容、Goal 自动续跑提示词和 Code Mode 的内部工具结果。主会话工具的结果仍可能包含工具产生的敏感文本。旧记录中无法区分用户文本与注入内容或序列化的 SDK 内容块时，保留消息行和 UUID，文本返回空字符串。
- **会话归属。** 执行 `/clear` 或 `/resume` 时，`session.end` 钩子读取即将结束的会话记录。会话为空时，默认读取和 `last` 返回 `[]`，使用未知 `after` 游标则返回 `{ deny }`。

## 宿主接口

- `ModHostReads` 新增 `messages(args)`：给定 `{ last?, after? }`，返回从旧到新的行，或 `{ deny }`。运行时等待它的结果，再像其他读取一样用 `read-result` 回答 worker 的 `read`。
- worker 在所有 hook 之下回答 `session.messages`：带 `as` 时抛错，带 `agentId` 时回答 `{ deny }`，其他情况向宿主请求。
- `ModSessionFacts` 新增 `identity`，和其他会话事实一样在 dispatch 开始时于主线程读取。`$.session.identity()` 在所有 hook 之下用它回答。
- CLI 宿主读取记录器的当前链，构建行并截取到合适大小。将来的 Harness 宿主从自己的记录提供同样的函数。

## 基线

用全局安装的 Qwen Code 0.28.7、隔离的 `HOME`，以及一个逐个调用这些方法的 Mod 命令，观察到：

| 调用                                                      | 观察结果                                           |
| --------------------------------------------------------- | -------------------------------------------------- |
| `$.session.identity()`                                    | 抛出 `Mod API not supported: $.session.identity`。 |
| `$.session.messages()`、`$.session.messages({ last: 2 })` | 抛出 `Mod API not supported: $.session.messages`。 |

## 验证与验收

- 单元测试：
  - 每个方法的回答，以及经过其他插件 hook 的情况，包括 hook 加上 `last`；
  - `as` 在所有 hook 之下被拒绝，`agentId` 和未知的 `after` 回答 `{ deny }`，错误参数被拒绝；
  - 没有 reads 的宿主拒绝 `session.messages`，也不列出它；
  - 在真实 worker 上，宿主能放下的最大读取经过 hook 送到 Mod；
  - CLI 宿主构建的行：角色、文本、工具调用与结果配对、错误、思考内容不计入、跳过系统记录、只有截取读取才带 `uuid`、`last` 和 `after`、大小截取，以及单独一行就放不下的情况；
  - 不同认证方式对应的身份 `kind`，以及会话写下第一条记录之前回答 `[]`。
- 集成测试（`integration-tests/cli/mods-session-messages.test.ts`）在构建好的 CLI 上安装一个 Mod fixture，运行一条会触发工具调用的 prompt。它的 `turn.complete` hook 读取行和身份；测试检查 user 行、带工具调用及其结果的 assistant 行、身份，以及一次截取读取。ACP 的 Mods 测试让同一进程中的两个会话各自读取自己的 prompt。

## 风险与待定问题

- 每次调用都要读一遍记录文件。在长会话里每个 `turn.complete` 都读的 Mod，每次都要付出解析的代价；`last` 只减少回答的大小，不减少这部分代价。
- 首次读取只能取得最新且能放入回复的行。跟随会话的 Mod 可以保存范围读取返回的最后一个 UUID，之后用 `after` 向后分页。最早已知 UUID 之前的行无法通过向后分页取得。
- `as: "api"`、`agentId`、`result` 和 `meta` 留待有 Mod 需要时再做。
