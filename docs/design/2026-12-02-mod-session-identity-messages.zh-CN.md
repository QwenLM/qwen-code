# Mod 读取会话身份和消息

[English](2026-12-02-mod-session-identity-messages.md) | [简体中文](2026-12-02-mod-session-identity-messages.zh-CN.md)

状态：提议中。跟踪于 #13749。本文遵循 Claude Code 2.1.332 的插件 API 声明，接续 [Mod 读取环境变量和设置，以及 telemetry](2026-11-27-mod-env-settings-telemetry.zh-CN.md)。

## 问题与现状

Mod 通过 `$.session.messages()` 读取会话到目前为止的内容：diff 查看器据此找出上一轮改过的文件，图表 Mod 据此找出结果可以画成图的工具调用，跟随型 Mod 据此读取上次之后新到的行。按登录方式做统计或限制的 Mod 会读 `$.session.identity()`。Qwen Code 这两个方法都没有，每次调用都抛出 `Mod API not supported`，发出调用的 hook 因此失败。[基线](#基线)记录了观察结果。

## 目标与非目标

目标：

- `$.session.messages()` 可以读取主文本对话中最近的若干行，也可以从已知游标向后读取。它在所有运行 Mod 的宿主中都可用，并作为 API 事件经过其他插件的 hook。
- `$.session.identity()` 返回会话的认证方式，同样经过 hook。
- 会话读取会返回历史消息，其中包括 Mod 加载前的消息。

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
     - `text` 是这条消息的文本块拼接，没有文本时为 `''`；
     - `toolUses` 列出 assistant 消息里的工具调用，形如 `{ tool_use_id, tool, input }`。结果录制后，`text` 取自记录中的工具响应。工具失败时加上 `isError: true`。
     - 带工具结果的 user 消息加上 `toolResults`，每项为 `{ tool_use_id, text, isError }`；
     - 指定了 `last` 或 `after` 的读取，每行加上 `uuid`。
   - `last` 是 1 到 4096 的整数，表示最新的若干行。`after` 是某一行的 `uuid`，表示它之后的行，从旧到新。两者不能同时使用。都不指定时返回最新的 4096 行。
   - 回答是包含这些行或 `{ deny }` 的 `{ value }`，或者 hook 用来拒绝调用的 `{ deny }`。`{ deny }` 值用于会话读不到的 `agentId`，或指向不存在的行的 `after`；调用方用 `Array.isArray` 区分。
2. **`$.session.identity()`** 接收 `{}`。返回 `{ kind, isVerified }`，以及可选的 `organizationId`、`organizationType`、`email`、`accountId`、`accountCreatedAt` 和 `contextEmail`；或者 `{ deny }`。未知的 `kind` 应按“没有身份的会话”理解。
3. **`$.session.version().qwen.methods`** 只在宿主能读取自身记录时列出 `session.messages`。

## Qwen 的设计决定

- **行来自会话记录。** Qwen Code 为用户 prompt、assistant 消息和工具结果记下 ID（`uuid`）和父记录，恢复会话和分支时读回当前链。读取包括主文本对话中的 `user`、`assistant` 和 `tool_result` 记录。工具结果返回为带 `toolResults` 的 `user` 行。读取会跳过 Code Mode 内部调用的结果、思考内容、系统记录（压缩、标题、快照）、已完成的 ACP 本地命令（如 `/docs`）和界面提示行。
- **压缩前的行仍可读取。** 压缩会添加一条摘要记录，文件里之前的记录都保留。读取范围包含主文本对话中压缩前的行。实时语音消息不包含在内。由 `/clear` 或 `/resume` 触发的 `session.end` hook 可以读取正在结束的会话记录。旧版 ACP 只把清空结果写入新会话，读取这类历史记录时仍可能看到 `/clear`。
- **工具调用采用记录中的名称和参数。** `tool_use_id` 是记录中的调用 ID，`tool` 是模型看到的工具名，`input` 是记录中的参数。`structured_output` 的参数在录制时写为脱敏占位值。延迟加载工具在记录里可能显示为 `tool_call`，hook 收到解析后的工具名。结果的 `text` 取自记录中的工具响应。如果同时有错误和输出，优先取错误文本。这段结果文本可能与模型收到的内容不同。会话也可能在记录 `structured_output` 的结果后直接结束。
- **一次读取放进一条宿主消息。** Mod 调用以最大 256 KiB 的消息跨越 worker 边界，长会话的记录放不下。行里的每个字符串截到 8192 个字符，结尾注明省略了多少字符。然后保留放得下的最新若干行；`after` 读取则保留锚点之后放得下的最旧若干行，这样跟随型 Mod 不会漏读，剩下的下次再读。单独一行就放不下时（例如带很多并行工具调用的 assistant 消息），先把它的字符串截到 1024、再截到 128 个字符，最后只保留角色和文本开头；这样只要有行，每次读取至少回答一行，跟随型 Mod 总能往下读。契约已经说明 4096 行之前可能还有更多，Qwen Code 对大小采用同样的规则。
- **`as: "api"` 被拒绝，`agentId` 回答 `{ deny }`。** 带 `as` 的调用在没有 hook 回答时抛出 `Mod session.messages: Qwen Code answers rows only; as: "api" is not supported.`，所以 hook 仍然可以回答它。`agentId` 回答 `{ deny: "Qwen Code reads no conversation of agent <id>." }`。
- **身份只说明方式，不说明是谁。** `kind` 跟随会话的认证方式：OpenAI 兼容、Anthropic 或 Gemini 的 key 为 `api-key`，Vertex AI 为 `vertex`，Qwen 自己的登录为 `qwen-oauth` 和 `qwen-subscription`，没有选择认证方式时为 `none`。`isVerified` 为 `false`，没有其他字段。实际生效的认证方式可以来自 `--auth-type` 或环境变量，可能与 `$.settings.read()` 里的 `security.auth.selectedType` 不同。账号字段会把用户本人的信息交给沙箱里的插件，而 Qwen Code 目前没有任何地方向 Mod 提供这些信息，检查过的 Mod 也不需要。
- **用户行省略展开的文件正文。** 用户行保留输入的 `@file` 引用，省略 Qwen 为模型请求展开的文件正文。助手回复和普通工具结果仍然可读，也包括它们引用的文件内容。
- **空会话没有有效游标。** 关闭聊天记录或尚无记录时，不带游标的读取返回 `[]`，带 `after` 的读取返回 `{ deny }`。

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
  - 不同认证方式对应的身份 `kind`。会话写下第一条记录前，不带游标返回 `[]`，未知游标返回 `{ deny }`。
- 集成测试（`integration-tests/cli/mods-session-messages.test.ts`）在构建好的 CLI 上安装一个 Mod fixture，运行一条会触发工具调用的 prompt。它的 `turn.complete` hook 读取行和身份；测试检查 user 行、带工具调用及其结果的 assistant 行、身份，以及一次截取读取。ACP 的 Mods 测试让同一进程中的两个会话各自读取自己的 prompt。

## 风险与待定问题

- 每次调用都要读一遍记录文件。在长会话里每个 `turn.complete` 都读的 Mod，每次都要付出解析的代价；`last` 只减少回答的大小，不减少这部分代价。
- 首次读取可能少于 4096 行，长字符串也会被截断。Mod 可以从已知 UUID 开始读取后续行。`after` 无法读回早于首次返回的最早 UUID 的行。
- `as: "api"`、`agentId`、`result` 和 `meta` 留待有 Mod 需要时再做。
