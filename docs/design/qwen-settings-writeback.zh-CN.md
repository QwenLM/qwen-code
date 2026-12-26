# 新 CLI 的设置回写

[English](qwen-settings-writeback.md) | [简体中文](qwen-settings-writeback.zh-CN.md)

状态：由添加本文档的 PR 实现，`providers` 除外，由第二个 PR 处理。

## 问题

新 CLI（`packages/qwen`，基于 Harness 内核）与 0.28（`qwen serve`、Web Shell、VS Code）共用 `~/.qwen/settings.json`，但许多设置的键名不同。内核只写自己的键，0.28 读不到。新 CLI 启动时还会把 0.28 的值复制到磁盘上的新键，而新键总是优先，因此之后在 0.28 中的修改会被忽略。

## 决策

- 有对应 0.28 键的设置只以该键存储，新键只存在于内存中。
- 0.28 无法表达的值（例如权限模式 `dont_ask`）写在新键下，读取时新键优先，0.28 键保持不变。当值重新可以表达时，写入 0.28 键并删除新键。
- 删除新键时同时删除 0.28 键，即使两者的值不同：重置不能让 `yolo` 这类被隐藏的值重新生效。只有内核无法表示的 0.28 值会保留，例如预设状态栏。
- 文件中两个键同时存在且值相同时，在启动时（用户文件）或下次写入时删除新键；值不同时，保留新键，直到该设置被写入。
- 项目文件和本地文件遵循相同规则，但有一个例外：权限模式、HTTP hook URL 和跨会话入站消息只从用户文件迁移，因此在另外两个文件中保留新键。如果写在 0.28 键下，新 CLI 将读不回自己的设置。
- 只存在于内存中的值（`${VAR}`、环境变量认证、`-m`）绝不写入磁盘。

## 映射

| 新键                                       | 0.28 键                                   | 说明                                                                         |
| ------------------------------------------ | ----------------------------------------- | ---------------------------------------------------------------------------- |
| `general.defaultPermissionMode`            | `tools.approvalMode`                      | `accept_edits` 对应 `auto-edit`，`bypass_permissions` 对应 `yolo`            |
| `ui.language`                              | `general.language`                        | `zh-CN` 对应 `zh`                                                            |
| `language`                                 | `general.outputLanguage`                  | `auto` 表示未设置                                                            |
| `outputStyle`                              | `general.outputStyle`                     |                                                                              |
| `statusLine`                               | `ui.statusLine`                           | 只修改命令                                                                   |
| `allowedHttpHookUrls`                      | `security.allowedHttpHookUrls`            | `[]` 保留新键：它在内核中禁止所有 URL，在 0.28 中允许所有 URL                |
| `security.crossSessionInbound`             | `agents.crossSessionInbound`              | `refuse` 以外的值会打开 `agents.crossSessionMessaging`；重置时删除其 `false` |
| `agents.overrides.Explore.modelConfig`     | `agents.builtin.exploreModel`             | 仅当 `model` 是唯一字段时                                                    |
| `context.loadMemoryFromIncludeDirectories` | `context.loadFromIncludeDirectories`      |                                                                              |
| `context.fileFiltering.respectBrandIgnore` | `context.fileFiltering.respectQwenIgnore` |                                                                              |
| `model.name`，形式为 `provider/model`      | `model.name` 与 `model.baseUrl`           | 同时设置 `security.auth.selectedType`，与 0.28 的模型选择器一致              |
| `model.preferences`，键为 `provider/model` | 键为 `authType/id#sha256(endpoint)`       | `reasoning.thinking` 与 `reasoning.enabled` 保持同步；未知字段保留           |

模型名按已声明的 provider 匹配，绝不按第一个斜杠拆分，因为 `openai/gpt-4o` 这类 id 本身含有斜杠。多个 provider 声明同一 id 时，先按 `selectedType`、再按 `model.baseUrl` 选择；`model.baseUrl` 为空表示未配置端点的条目。`modelProviders` 中未声明的模型在磁盘上保留内核名称。

账号是特殊情况：

- Qwen 账号的模型在内核中是 `qwen-subscription/<id>`，在 0.28 中是裸 id 加 `selectedType: qwen-subscription`。选择这类模型时会设置该类型。
- 选中该账号期间，当前模型若属于其他 provider，则保留内核名称，因为 0.28 会把裸 id 当作该账号的模型。
- 选中 Qoder 账号期间，`selectedType` 不会改变，模型名保持内核形式。内核只在该类型下提供账号的模型，而 0.28 在该类型下本来就无法启动。

## 工作方式

双向映射由同一张表给出，读取时的迁移也使用它。每次写入在设置文件锁内分四步进行：

1. 复制原始文件并补上新键，得到内核期望的视图。
2. 在该视图上执行内核的修改。
3. 把每个新键移回 0.28 键，然后重新读取结果；如果值没有保留下来，则保留新键。
4. 只把差异应用到带注释的文档，使注释和未知键保持原位。

内核的两条写入路径都经过这一流程：对已加载设置的编辑，以及对设置文件源的修改。编辑之后内核会从原始文件刷新内存值，因此这次读取也要转换。

启动时仍只把 `providers` 和模型路由复制到磁盘。如果没有它们，新增一个 provider 就会隐藏 `modelProviders` 中的所有条目。

## 限制

- 在第二个 PR 之前，`providers` 是单向的。只在其中声明 provider 的模型无法在 0.28 中使用。
- 0.28 不读取 `.qwen/settings.local.json`，因此看不到保存在其中的设置，包括 `/output-style`。
- 内核的状态栏 agent 以文本方式编辑 `settings.json`。如果没有不同的 0.28 值，其 `statusLine` 会在下次写入时移到 0.28 键。
- 当两个键的值已经不同时，文件无法说明哪一侧更新，因此保留新键。

- `selectedType` 为 Qoder 账号时 0.28 无法启动，该值由内核在登录时写入。
- 0.28 的 `fast` Explore 模型在内核中没有对应项。它保留在文件中，内核使用默认值。

## 验收标准

- 每个映射的设置都能在用户、项目和本地文件中往返，且 0.28 的修改在重新加载后生效。
- 写入后内存中的值立即正确。
- 注释、未知键和无法映射的值均保留。
- 0.28 的读取端（`@qwen-code/settings`）能读到新 CLI 保存的内容。
