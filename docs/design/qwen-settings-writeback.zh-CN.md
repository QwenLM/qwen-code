# 新 CLI 的设置回写

[English](qwen-settings-writeback.md) | [简体中文](qwen-settings-writeback.zh-CN.md)

状态：分两个 PR 实现，第二个 PR 加入 `providers` 和模型路由。

## 问题

新 CLI（`packages/qwen`，基于 Harness 内核）与 0.28（`qwen serve`、Web Shell、VS Code）共用 `~/.qwen/settings.json`，但许多设置的键名不同。内核只写自己的键，0.28 读不到。新 CLI 启动时还会把 0.28 的值复制到磁盘上的新键，而新键总是优先，因此之后在 0.28 中的修改会被忽略。

## 决策

- 有对应 0.28 键的设置只以该键存储，新键只存在于内存中。
- 0.28 无法表达的值（例如权限模式 `dont_ask`）写在新键下，读取时新键优先，0.28 键保持不变。当值重新可以表达时，写入 0.28 键并删除新键。
- 删除新键时同时删除 0.28 键，即使两者的值不同：重置不能让 `yolo` 这类被隐藏的值重新生效。只有内核无法表示的 0.28 值会保留，例如预设状态栏。
- 新的 API key 存放在用户文件的 `env` 块中。0.28 条目用 `envKey` 引用它；整体保留在 `providers` 下的 provider 在 `apiKey` 中以 `${VAR}` 引用它。从变量解析得到的 key 会写回为该引用。
- 文件中两个键同时存在且值相同时，在启动时（用户文件）或下次写入时删除新键；值不同时，保留新键，直到该设置被写入。
- 项目文件和本地文件遵循相同规则，但有两个例外。权限模式、HTTP hook URL 和跨会话入站消息只从用户文件迁移，因此在另外两个文件中保留新键。如果写在 0.28 键下，新 CLI 将读不回自己的设置。写在这两个文件中的 `providers` 和路由也保留在新键下：这些文件可能会被提交，因此不在其中移动 key，其中的 key 也不从环境变量解析。
- 只存在于内存中的值（`${VAR}` 解析出的值、环境变量认证、`-m`）绝不写入磁盘。

## 映射

| 新键                                       | 0.28 键                                   | 说明                                                                                               |
| ------------------------------------------ | ----------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `general.defaultPermissionMode`            | `tools.approvalMode`                      | `accept_edits` 对应 `auto-edit`，`bypass_permissions` 对应 `yolo`                                  |
| `ui.language`                              | `general.language`                        | `zh-CN` 对应 `zh`                                                                                  |
| `language`                                 | `general.outputLanguage`                  | `auto` 表示未设置                                                                                  |
| `outputStyle`                              | `general.outputStyle`                     |                                                                                                    |
| `statusLine`                               | `ui.statusLine`                           | 只修改命令                                                                                         |
| `allowedHttpHookUrls`                      | `security.allowedHttpHookUrls`            | `[]` 保留新键：它在内核中禁止所有 URL，在 0.28 中允许所有 URL                                      |
| `security.crossSessionInbound`             | `agents.crossSessionInbound`              | `refuse` 以外的值会打开 `agents.crossSessionMessaging`；重置时删除其 `false`                       |
| `agents.overrides.Explore.modelConfig`     | `agents.builtin.exploreModel`             | 仅当 `model` 是唯一字段时                                                                          |
| `context.loadMemoryFromIncludeDirectories` | `context.loadFromIncludeDirectories`      |                                                                                                    |
| `context.fileFiltering.respectBrandIgnore` | `context.fileFiltering.respectQwenIgnore` |                                                                                                    |
| `model.name`，形式为 `provider/model`      | `model.name` 与 `model.baseUrl`           | 同时设置 `security.auth.selectedType`，与 0.28 的模型选择器一致                                    |
| `model.preferences`，键为 `provider/model` | 键为 `authType/id#sha256(endpoint)`       | `reasoning.thinking` 与 `reasoning.enabled` 保持同步；未知字段保留                                 |
| `providers`                                | `modelProviders` 与 `providerProtocol`    | 仅限用户文件。见 [Provider](#provider)                                                             |
| `providers.<id>.routing`                   | `fastModel`、`compactionModel`            | `utility`、`session_title`、`summary` 三者相同时对应 `fastModel`；`compact` 对应 `compactionModel` |

模型名按已声明的 provider 匹配，绝不按第一个斜杠拆分，因为 `openai/gpt-4o` 这类 id 本身含有斜杠。多个 provider 声明同一 id 时，先按 `selectedType`、再按 `model.baseUrl` 选择；`model.baseUrl` 为空表示未配置端点的条目。`modelProviders` 中未声明的模型在磁盘上保留内核名称。

账号是特殊情况：

- Qwen 账号的模型在内核中是 `qwen-subscription/<id>`，在 0.28 中是裸 id 加 `selectedType: qwen-subscription`。选择这类模型时会设置该类型。
- 选中该账号期间，当前模型若属于其他 provider，则保留内核名称，因为 0.28 会把裸 id 当作该账号的模型。
- 选中 Qoder 账号期间，`selectedType` 不会改变，模型名保持内核形式。内核只在该类型下提供账号的模型，而 0.28 在该类型下本来就无法启动。

## Provider

`modelProviders` 的一个 bucket 按协议、端点和 key 拆成多个 provider。第一个以 bucket 命名，其余依次编号。运行中的进程会保持已展示过的 id，否则删除一个 provider 会使会话中的另一个 provider 改名。

写入 provider 时，按模型 id 匹配并就地修改它自己的条目。内核不认识的字段保留，内核跳过的条目（`voiceOnly`、`imageOnly`、`visionOnly`、`realtimeOnly`、`videoOnly`）也保留。新 provider 使用以其 id 命名的 bucket，并写入 `providerProtocol`；Responses 模型以 `openai` 加 `wireApi: "responses"` 存储。

留在 `providers` 下的内容有两种形式：

- **补充项**只包含 0.28 缺少的内容，例如 `displayName`、超时、`anthropic` 或思考级别。它写明协议和端点，但没有 `apiKey`；多个 provider 的协议和端点都相同时，还用 `envKey` 写明变量名。它在存在相同路由的 provider 时生效。每次登录都会设置显示名，如果不这样拆分，几乎所有登录对 0.28 都不可见。
- **完整 provider** 带有 `apiKey`，优先于 id 相同的 0.28 provider。当转换结果无法原样读回时使用：Qwen 账号、没有 key 的端点、未列出模型的 Alibaba provider，或者 bucket 中还有其他条目时修改协议。

如果完整 provider 在 0.28 中没有对应项，会在下次写入时移到 0.28 键。与对应项不同的则保留，直到它被写入。

新 key 的变量名与 0.28 自定义 provider 的规则相同（`QWEN_CUSTOM_API_KEY_...`），名称被占用时编号。只有同时满足以下条件时，才会覆盖已有变量：

- 变量位于 `env` 块中。
- shell 和 `.env` 都没有设置它。它们优先于 `env` 块，因此写在那里的新值不会生效，重启后也一样。
- 文件中没有其他地方引用它。没有 `envKey` 的条目引用其协议的默认变量，例如 `OPENAI_API_KEY`。

只删除带此前缀且文件中不再使用的变量。清空 provider 的 key 时，如果旧变量没有其他地方使用，无论名称如何都会一并删除。0.28 保留该条目，但需要重新填写 key 才能使用。

与 0.28 一致，只有当 `modelProviders` 中没有聊天模型时，`security.auth` 才会声明 provider。

重新登录会替换 provider，但不会给出路由，因此只要对应模型还在，`fastModel` 和 `compactionModel` 就保留。

## 工作方式

双向映射由同一张表给出，读取时的迁移也使用它。每次写入在设置文件锁内分四步进行：

1. 复制原始文件并补上新键，得到内核期望的视图。
2. 在该视图上执行内核的修改。
3. 把每个新键移回 0.28 键，然后重新读取结果；如果值没有保留下来，则保留新键。
4. 只把差异应用到带注释的文档，使注释和未知键保持原位。

内核的两条写入路径都经过这一流程：对已加载设置的编辑，以及对设置文件源的修改。编辑之后内核会从原始文件刷新内存值，因此这次读取也要转换。

provider 管理器会比较读取时与事务内 provider 的哈希，因此两个视图以相同方式解析 key。对已加载设置的编辑只能整体替换数组，这会丢失其中的注释。因此修改 provider 的编辑会直接写入文档，再由内核读回结果。

启动时不复制任何内容，只删除与 0.28 键重复的新键。

## 限制

- 0.28 以协议、id 和端点识别模型，并使用第一个条目。如果两个 provider 三者都相同，0.28 使用第一个的 key，从第二个中选择的模型保留内核名称。
- 这种内核名称包含 provider 的编号。如果删除了同一 bucket 中靠前的 provider，重启后其余 provider 会重新编号，已保存的名称可能找不到 provider 或指向另一个，直到重新选择模型。
- 如果 0.28 修改了运行中的新 CLI 已加载的变量值，新 CLI 重启后才会使用新值。
- 内核只在登录、修改 provider 或重启时重建模型目录，因此已打开的 `/model` 面板不会自动跟随 0.28 的修改。
- `providers` 中写明了协议和端点但没有 key 的条目会被视为补充项。如果没有匹配的 0.28 provider，新 CLI 会忽略它且不提示，因为 0.28 删除 provider 后会留下这样的条目。
- 如果早期版本的新 CLI 删除了某个 provider，而其 `modelProviders` 条目仍在，该 provider 会重新出现。
- 0.28 不读取 `.qwen/settings.local.json`，因此看不到保存在其中的设置，包括 `/output-style`。
- 内核的状态栏 agent 以文本方式编辑 `settings.json`。如果没有不同的 0.28 值，其 `statusLine` 会在下次写入时移到 0.28 键。
- 当两个键的值已经不同时，文件无法说明哪一侧更新，因此保留新键。
- `selectedType` 为 Qoder 账号时 0.28 无法启动，该值由内核在登录时写入。新 CLI 写入的其他值在 0.28 中均有效。
- 0.28 的 `fast` Explore 模型在内核中没有对应项。它保留在文件中，内核使用默认值。

## 验收标准

- 除上述仅限用户文件的设置外，每个映射的设置都能在用户、项目和本地文件中往返，且 0.28 的修改在重新加载后生效。
- 写入后内存中的值立即正确。
- 注释、未知键和无法映射的值均保留。
- 0.28 的读取端（`@qwen-code/settings`）能读到新 CLI 保存的内容，并能解析其 provider 的模型和 key。
- 新增、修改或删除 provider 时，其他条目保持原样。
- 在内存中解析得到的 key 不会写入磁盘。
