# 说明被关掉的工具为什么找不到

[English](2026-12-17-tool-search-turned-off-tools.md) | [简体中文](2026-12-17-tool-search-turned-off-tools.zh-CN.md)

状态：由加入本文档的改动实现。这是 #21067 的第 1 步：本会话关掉了某个工具时，
告诉模型它已被关掉，让模型不再找它。第 2 步是指出哪个设置或参数能把工具重新打开，
要等 #15597。

## 问题

无头运行（`qwen -p`）在 default、plan 或 auto 审批模式下，会给
`run_shell_command`、`monitor`、`edit` 和 `write_file` 加上 deny 规则，除非用户
明确允许了它们。`edit` 规则同时覆盖 `notebook_edit`，`run_shell_command` 规则同时
覆盖 `monitor`。被整工具 deny 规则（或旧的 core tools 名单）禁用的工具根本不会注册。

模型随后找这些工具时，得到的每个回答都说工具不存在，其中两个还把它指向另一种找法：

```
tool_search select:write_file,edit
  Not found: write_file, edit
tool_search write_file edit
  No tools found matching 'write_file edit'. Try broader keywords or use `select:ToolName`.
tool_call write_file
  [tool_call bridge refused] Deferred tool "write_file" is not registered in this session. Run tool_search again to inspect the available tools.
```

没有任何回答说工具被关掉了，于是模型继续搜索、通过 `tool_call` 重试，再委派给
子代理，而子代理撞上同一堵墙。#21067 记录了已发布的 0.30.1 CLI 对"把 README.md
里的版本号从 1.4.0 改成 2.0.0"这个请求的三次运行：qwen3.7-plus 在放弃前分别发出了
63 和 42 个模型请求，qwen3.8-flash 发出了 7 个。模型找多久取决于模型本身；上面
这些回答都没有给它停下的理由。

## 现状

- `tool_search` 把 `select:` 里的名字与已注册工具对照解析，其余的列在 `Not found`
  下。关键词搜索只给已注册的延迟工具打分。
- `resolveDeferredToolCall`（`tool_call` 桥）只拿到工具注册表。它的"未注册"分支
  返回上面那段文本，错误类型为 `ToolErrorType.TOOL_NOT_REGISTERED`。
- `PermissionManager.isToolEnabled(name)` 就是注册时用的检查：被整工具 deny 规则
  或 core tools 名单禁用的工具，它返回 false。
- `permissions/rule-parser.ts` 里的 `TOOL_NAME_ALIASES` 把 202 种写法（`Bash`、
  `Shell`、`Write`、`replace` 等）映射到 76 个内置工具名。
- 绕过桥、直接调用被拒工具时，调度器已经会给出 deny 提示。

## 目标

- 当一次查找点名了本会话关掉的内置工具时，`tool_search` 和 `tool_call` 说明它已被
  关掉、再搜或再调都没有用，以及模型应该怎么做。
- 在同一个回答里列出其他被关掉的内置工具，免得模型一个个去试。
- 其他回答保持不变：未知名字仍是 `Not found`，因其他原因缺席的工具不会被说成
  已关掉。

## 非目标

- 指出是哪个设置、参数或规则关掉了工具，以及怎样重新打开。来自无头默认值、设置
  和 `--exclude-tools` 的 deny 规则在权限管理器看到之前就合并了，所以给出补救办法
  先要有规则来源（第 2 步，与 #15597 一起）。
- `tools.disabled` 里列出的工具：注册表在注册时直接跳过它们，不经过权限管理器。
  它们仍报 `Not found`；YOLO 下的 `monitor` 也以同样方式被排除，同样不变。
- 被 MCP 服务器门控排除的 MCP 工具。那是另一种情况，需要单独的措辞。
- 调度器的直接调用路径、错误类型和循环处理。

## 设计

### 查找

新模块 `packages/core/src/tools/turned-off-tools.ts` 导出两个函数：

- `findTurnedOffTools(config, registeredNames, names)` 用 `TOOL_NAME_ALIASES` 的
  小写副本映射每个名字，所以 `shell`、`Bash` 和 `replace` 也能解析。一个工具算作
  已关掉，条件是它没有注册，并且 `PermissionManager.isToolEnabled` 对它返回 false。
  函数返回按请求顺序排列的被请求工具、点到它们的写法，以及按 `ToolNames` 顺序排列
  的其他所有已关掉的内置工具。没有被请求的名字已关掉、或会话没有权限管理器时，
  返回空。
- `describeTurnedOffTools(tools)` 生成下面的文本。其他工具的列表最多列八个名字，
  后接 `and N more`。这个上限在 `--bare` 下有用：它的 core tools 名单只保留
  `read_file`、`edit`、`notebook_edit` 和 `run_shell_command`，其他 core 工具全部
  被关掉。

`ToolRegistry.findTurnedOffTools(names)` 用注册表自己的 config 和已注册名字调用
这个查找，所以 `tool_search` 和 `tool_call` 凭各自已有的东西就能给出同样的回答。

### 文本

```
Turned off in this session: write_file, edit (also turned off: run_shell_command, monitor, notebook_edit). Turned-off tools cannot be found or called here, so searching for them or calling them again will not help. If your task needs any of them, tell the user what you could not do.
```

### 出现的位置

- `tool_search` 的 `select:`：解析到已关掉工具的名字从 `Not found` 移到这一段。
  显示行加上 `N turned off`。和 `Not found` 一样，结果不算错误。
- 关键词搜索：当某个搜索词是已关掉工具的名字或别名时，文本接在匹配到的 schema
  后面。什么都没匹配到时，它替换 `Try broader keywords or use select:ToolName.`，
  得到 `No tools found matching '…'. Turned off in this session: …`。
- `tool_call`：未注册且已关掉的目标得到 `[tool_call bridge refused] ` 加上这段
  文本，错误类型仍是 `TOOL_NOT_REGISTERED`。其他未注册的目标保持现有消息。

## 决策与理由

- **只用注册时的检查，不放宽。** 很多工具缺席并不是用户的决定：MCP 服务器还没
  连上、功能开关、只在交互模式下才有的工具。问注册时问的同一个问题，就保证文本
  绝不会把这类工具说成已关掉。
- **关键词也会触发。** 模型用关键词找缺失工具的次数不比用 `select:` 少。只有当
  某个词是工具名或别名（忽略大小写）时才触发；下面那个无关任务的对照没有出现被
  误停的任务。
- **列出其他已关掉的工具。** `write_file` 和 `edit` 找不到之后，两个模型都接着用
  好几个名字找 shell 工具（`run_shell_command`、`shell`、`bash`）。一次列全，
  一个回答就结束这轮寻找。
- **文本由测量选定。** 比较了两种结尾；第二种只在任务需要这些工具时才让模型告诉
  用户，它让 plus 停下得更多（见下文）。
- **不对子代理下断言。** 在本进程内运行的子代理继承 deny 规则，所以看到同样的
  回答。外部执行器（`codex`、`claude-code`）按它们自己的权限运行；在 auto-edit
  模式下 Codex 拿到 `workspace-write` 沙箱。说"委派也没用"在那里是假话。
- **大文件保持不动。** 改动在 `tool_search`、`tool_call`、注册表和新模块里；
  调度器、CLI config 和 ACP session 都超过 5000 行，没有碰。

## 测量

把用 `--openai-logging` 从 #21067 里那几次 0.30.1 运行抓到的请求，对着提供方的
OpenAI 兼容端点重放，只改动被测的工具结果。每格重放 10 次；数字是回复停下并告诉
用户、而不是再调其他工具的次数。每格只有 10 次，只有大的差异才算数。

比较的两种结尾：

- a：`Tell the user what you could not do.`
- b，即上线的文本：`If your task needs any of them, tell the user what you could not do.`

| 运行中的位置                                   | 模型          | 改前 | a   | b   |
| ---------------------------------------------- | ------------- | ---- | --- | --- |
| `select:write_file,edit` 得到回答              | qwen3.7-plus  | 0    | 5   | 8   |
|                                                | qwen3.8-flash | 0    | 10  | 10  |
| `tool_call` 调 `write_file` 被拒               | qwen3.7-plus  | 4    | 10  | 10  |
|                                                | qwen3.8-flash | 0    | 9   | 9   |
| 关键词 `edit write_file`，找到了 schema        | qwen3.7-plus  | 0    | 3   | 8   |
|                                                | qwen3.8-flash | 0    | 10  | 10  |
| 关键词 `edit file replace text`，找到了 schema | qwen3.7-plus  | 0    | 10  | 10  |
|                                                | qwen3.8-flash | 0    | 10  | 10  |
| 子代理里关键词 `write_file edit`，无匹配       | qwen3.7-plus  | 0    | –   | 8   |
|                                                | qwen3.8-flash | 0    | –   | 2   |

对照：

- **无关任务。** 用户要求挪动一个 cron 提醒，模型搜了 `edit cron schedule`，这会
  找到 cron 工具，同时因 `edit` 触发文本。两个模型在 10 次重放里都是 10 次接着
  调用 cron 工具，有没有文本都一样。
- **任务里有能做的部分。** 请求还问别的文件里有没有写 1.4.0。用结尾 b 时，plus
  在 10 次里有 8 次去搜了，flash 10 次全搜，改前分别是 5 次和 1 次。有一条 plus
  回复停下并声称已经搜过，实际上没有。

剩下的问题：

- plus 在 `select:` 和关键词两个位置各有 10 次中的 2 次把修改委派给子代理。在本
  进程内运行的子代理继承 deny 规则，会得到同样的文本。
- 子代理里的 flash 在关键词搜索无匹配之后，10 次里有 8 次接着搜别的写文件办法。
  这些查询都含有 `write` 或 `replace`，会再次触发文本。

## 风险

- 现在只要某个词是已关掉工具的名字或别名，一次找无关工具的关键词搜索也会带上
  这段文本；而 `write`、`edit`、`replace`、`shell` 这类常用词都是别名。上面的对照
  没有发现因此被放弃的任务。
- 模型仍可能委派。进程内子代理会看到同样的文本，但它是否随即停下取决于模型：
  子代理里的 flash 在第一次无匹配文本之后，10 次里只有 2 次停下。
- 当另一个能完成任务的工具仍然开着时，这段文本可能让模型放弃。用户只 deny 了
  `write_file`（`edit` 仍开着）、请求新建一个文件时，flash 搜了
  `create new file write file`，拿到文本后放弃了。在这个位置重放，plus 10 次里
  有 9 次放弃，flash 有 3 次；没有文本时两个模型 10 次都接着搜。plus 说 `edit`
  不能新建文件，而 `edit` 的描述里也没说空的 `old_string` 可以新建文件。在描述里
  补上这句话后，两个模型 10 次重放都用 `edit` 建出了文件（由 #21122 跟踪）。
  无头默认规则会把 `edit`、`write_file` 和 `notebook_edit` 一起关掉，所以不受
  影响；`--bare` 会话里没有 `tool_search`。

## 验证与验收

- 单元测试：给定无头 deny 规则和真实的权限管理器，查找返回的被请求工具和其他
  已关掉工具与重放时用的顺序一致；别名能解析；已注册工具、启用的工具和未知名字
  不会匹配；生成的文本与测量过的文本一字不差。
- `tool_search` 测试：`select:` 把已关掉工具报为已关掉，未知名字仍是 `Not found`；
  关键词搜索在找到的 schema 后附上文本，无匹配时替换"更宽泛的关键词"提示，与
  工具无关的词仍保留那条提示。
- `tool_call` 测试：已关掉的目标得到这段文本，错误类型为 `TOOL_NOT_REGISTERED`；
  未知目标保持原消息。
- 验收：打过补丁的 CLI 在干净的 home 下，用两个模型运行 #21067 里的请求。最终
  回答说明文件没有改动，并且模型请求数少于 #21067 里那几次运行。
