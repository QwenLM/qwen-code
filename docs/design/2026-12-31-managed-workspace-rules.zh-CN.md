# Hosted Session 的 `.qwen/rules/` Workspace 规则

[English](2026-12-31-managed-workspace-rules.md) | [简体中文](2026-12-31-managed-workspace-rules.zh-CN.md)

状态：已通过两个 PR 实现，见[实施步骤](#实施步骤)。Issue：
[#23466](https://github.com/QwenLM/qwen-code/issues/23466)。相关：
[Qwen Code 的规则](../users/features/rules.md)、
[Hosted 指令](2026-12-10-hosted-managed-instructions.zh-CN.md)、
[分层 Workspace 指令](2026-12-23-hosted-hierarchical-instructions.zh-CN.md)、
[宿主指令](2026-12-30-managed-host-instructions.zh-CN.md)。

## 问题与现状

在 Qwen Code 中，项目可以把规则放在 `.qwen/rules/**/*.md`。没有 `paths` 的规则
（基线规则）从第一次请求起就在系统提示词中。带 `paths` 的规则（条件规则）在工具访问到
匹配的文件之前不进入提示词。

Hosted Session 没有规则。此前两份指令设计都把 `.qwen/rules` 列为非目标，现有渠道也替代
不了它：

- **Workspace 指令**只接受名为 `QWEN.md` 或 `AGENTS.md` 的文件。宿主发送
  `.qwen/rules/data/sql.md` 会得到 `invalid_request`。
- **宿主指令**和其他每一层都随每次请求完整发送，且最多 64 KiB。一个有数万字符规则的
  项目，在 Agent 只编辑一篇文档时也要为全部规则付费。

本地代码不能直接使用：

- 它从进程所在的磁盘读取规则。在 Hosted 中，那是多个租户共享的 Harness 的磁盘。
- 它在同一块磁盘上用 `realpath` 解析符号链接。
- 它把已注入规则的集合放在内存中，并把规则追加到工具结果。压缩丢弃该工具结果后，规则
  就消失了，而且不会再次注入。

## 目标与范围边界

- Session 从第一次请求起得到所属 Workspace 的基线规则；工具读取或编辑匹配文件后，从
  下一次请求起得到对应的条件规则。
- 规则来自 Managed 存储。宿主可以为 `EXTERNAL` Workspace 提供规则，`LOCAL` 和
  `SSH_LOCAL` Workspace 通过导入获得规则。
- Session 保持它开始时的规则；已激活的规则在恢复、由另一个 Harness 接管以及压缩之后
  仍然有效。
- 因上限而未放入的规则对调用方可见。
- 没有规则的 Workspace 不会出现新的提示词文本，发给模型的请求也不变。

不在范围内：

- 个人规则（`~/.qwen/rules/`）和扩展提供的规则。
- Workspace 根目录以下的其他 `.qwen/rules/` 目录。
- 过滤规则的设置。
- 跟踪文件的实时修改。与 Workspace 指令一样，修改后需要同步或重新导入。
- Web Shell 的规则界面。

## 方案

### 1. 信任

Hosted 没有 Workspace 信任设置。注册 Workspace，或从宿主导入 Workspace，就是信任行为，
这与 `QWEN.md` 和 `AGENTS.md` 的现状一致。因此，存储中的每条规则都可以发给模型。

Harness 从不在自己的磁盘上查找规则。它以安全模式加载配置，会跳过这些规则，这一点不变。

### 2. 存储

规则是根 Workspace 上的独立记录，有自己的 revision。迁移为 `ma_workspace` 增加两个可空
列：

| 列               | 含义                                           |
| ---------------- | ---------------------------------------------- |
| `rules_revision` | 记录的 revision。空：从未设置                  |
| `rules_files`    | JSON，包含文件、被跳过的文件，以及扫描是否中断 |

```json
{
  "files": [{ "name": ".qwen/rules/data/sql.md", "text": "---\npaths: …" }],
  "skipped": [{ "name": ".qwen/rules/huge.md", "reason": "file_too_large" }],
  "truncated": false
}
```

- `name` 是相对 Workspace 根目录的路径。它必须是规范形式，以 `.qwen/rules/` 开头，以
  `.md` 结尾。
- `text` 是包含 frontmatter 的完整文件。服务端不解析它。
- 文件按 `name` 排序，与本地一样按 UTF-16 码元比较。

该迁移不标记为兼容。旧服务端既不认识新的资源 kind，也不认识第 5 节的新记录，因此无法
读取这些 Session。

### 3. API

| 路由                                                                  | 权限               | 用途                          |
| --------------------------------------------------------------------- | ------------------ | ----------------------------- |
| `GET /v1/agents/workspaces/{workspaceId}/rules`                       | Workspace reader   | 读取记录                      |
| `POST /v1/agents/workspaces/{workspaceId}/rules`                      | Workspace operator | 从 Workspace 重新导入         |
| `GET /internal/managed-workspaces/v1/workspaces/{workspaceId}/rules`  | 运维               | 读取记录                      |
| `POST /internal/managed-workspaces/v1/workspaces/{workspaceId}/rules` | 运维               | 替换文件（宿主同步）          |
| `workspace:materialize-external` 的新可选字段 `ruleFiles`             | 运维               | 创建 Workspace 时一并设置文件 |

宿主同步会替换整个集合：

```json
{
  "expectedRevision": 1,
  "ruleFiles": [{ "name": ".qwen/rules/base.md", "text": "BASE_MARKER" }]
}
```

- 首次写入时省略 `expectedRevision`。过期的值会以 `rules_revision_conflict` 拒绝。重试
  已经存储的那次写入会返回已存储的记录。
- 空列表会删除全部规则。
- 用 `{ "expectedRevision": 1, "importFromWorkspace": true }` 请求导入。
- 有 `ruleFiles` 时，`workspace:materialize-external` 会把它按排序后的顺序加入请求
  摘要。没有该字段时，摘要保持不变。

每次读取都返回 `revision`、`files`、`skipped` 和 `truncated`，写入路由返回相同内容。
`skipped` 为空或 `truncated` 为 false 时，记录中不保存它们，每次宿主同步之后都是如此。

### 4. 导入

`LOCAL` 或 `SSH_LOCAL` Workspace 的 `rules_revision` 为空时，它的第一个 Session 会导入
一次规则。这也包括在本功能出现之前就已导入过指令的 Workspace。

导入使用文件 worker 现有的 `instructions` 操作，并增加新标志 `rules: true`。此时
worker 只遍历 `.qwen/rules`，沿用现有的分页、深度、条目和时间限制，最多取 256 个文件。
与本地一样，它只取普通文件，不跟随符号链接。因此，作为链接的规则文件不会出现在未纳入文件的
列表中。与本地不同的是，这也包括 `.qwen` 和 `.qwen/rules` 本身：只要其中一个是链接，就没有
规则。对每个文件，worker 要么返回完整内容，要么返回未纳入的原因：

```json
{
  "protocolVersion": 1,
  "rules": [
    { "name": ".qwen/rules/data/sql.md", "text": "---\npaths: …" },
    { "name": ".qwen/rules/huge.md", "skipped": "file_too_large" }
  ],
  "next": ".qwen/rules/huge.md",
  "truncated": false
}
```

一页最多 56 KiB JSON，因此单个文件也必须能放进一页。服务端在 30 秒内最多请求 40 页，足够
读取一整套规则。

SSH 节点上的旧 worker 不认识该标志，会返回根目录的指令文件，而没有 `rules`。服务端把这种
情况当作无法读取的存储。

读取失败时不存储任何内容，由下一个 Session 重试。对于服务端无法读取的存储，例如
`EXTERNAL`，同样不存储任何内容，因此宿主的首次同步不需要 revision。主动请求的导入会以
`workspace_files_unsupported` 拒绝，因此旧 worker 不会删除已存储的规则。`EXTERNAL`
Workspace 的规则只来自宿主，通过 `ruleFiles` 或宿主同步提供。

### 5. Session：固定的规则与已激活的规则

**固定的规则。** Harness 首次创建 Session 时，服务端把这些文件发布为一个新 kind
`managed-workspace-rules` 的 Session 资源，并在 `workspaceInstructionsRef` 旁以
`workspaceRulesRef` 发送其引用。Harness 把该引用保存在 Session 定义中。恢复和接管读取
同一个资源，因此之后的同步或导入只影响在其后创建的 Session。子 Session 得到父 Session
资源的副本。

**已激活的规则。** Harness 把已激活规则的名称按激活顺序保存在新的 journal 记录
`rules_state` 中：

```json
{ "active": [".qwen/rules/data/sql.md"] }
```

它只保存名称，文本来自固定的资源。与本地子 Agent 一样，子 Session 开始时没有已激活的
规则。

如果规则为空，则不发布任何内容，Session 也没有该引用。

### 6. 激活

每一轮工具调用的结果全部保存之后，Harness 用其中成功调用的路径，与每条尚未激活的条件
规则进行匹配。如果有新的匹配，它先保存 `rules_state`，再构建下一次模型请求。

写入工具结果的位置都不需要改动。接续 Turn 的 Harness 会先对最后保存的一轮重复这一步。
因此，即使上一个 Harness 停在保存结果与保存 `rules_state` 之间，下一个 Harness 也会得到
同样的状态。

**哪些路径算数。** Harness 使用本地调度器所用的路径参数（`extractToolFilePaths`），工具
清单也与本地相同且固定：读取、写入、编辑、notebook 编辑、`ls`、`grep`、`glob`（根目录和
模式）、LSP，以及两个图片工具。与 CLI 不同，它不使用工具结果中的路径，例如 `grep` 找到的
文件。以下也不算：

- 失败或被拒绝的调用；
- `tool-result://` 引用；
- 扩展中的文件（`extension_source`）；
- Shell 命令、MCP 工具和客户端文件工具。

**从工具路径到规则路径。** 工具路径相对于 Session 的工作目录，glob 相对于 Workspace
根目录。因此 Harness 先拼接两者，再进行匹配：

| 工作目录                               | 工具路径             | 用于匹配的路径       |
| -------------------------------------- | -------------------- | -------------------- |
| `.`                                    | `queries/report.sql` | `queries/report.sql` |
| `queries`                              | `report.sql`         | `queries/report.sql` |
| `.qwen-managed-worktrees/<id>/queries` | `report.sql`         | `queries/report.sql` |

Broker 已经在 `/runtimes:capabilities` 的 `workspaceContext` 中返回工作目录。服务端增加
`projectRelative`：同一个目录，但 Session worktree 或子 worktree 已映射回它对应的仓库
目录。Harness 每个 Turn 最多询问一次，而且仅在需要用路径匹配未激活的规则时才询问。Turn
活动期间工作目录不能改变，因此一次回答就够了。但它不能保存给之后的 Turn 使用，因为工作
目录可能在两个 Turn 之间改变。

旧服务端不发送 `projectRelative`，此时 Harness 直接使用工作目录。如果 Broker 没有回答，
或返回服务端错误，Harness 会重复请求，最多三分钟，之后使 Turn 失败，因为规则不能在没有
任何提示的情况下被漏掉。

匹配是纯字符串操作，glob 选项与本地相同。绝对路径、离开 Workspace 根目录的路径以及根目录
本身都不匹配任何规则。

**时间限制。** 在本地，缓慢的 glob 只影响写下它的用户。在 Hosted 中，glob 来自租户，却在
多个租户共享的 Harness 中匹配，而匹配 `*a*a*a*a*a*a*a*a*b` 这样的模式可能使它阻塞数
分钟。因此 Harness 在单独的、可以中止的 V8 上下文中解析和匹配。以下限制分别适用于打开
Session 和每一轮工具调用：

- 每条规则先尝试 5 毫秒，因此缓慢的规则会给其他所有规则留出时间。
- 之后，被中止的规则再尝试一次，最多 100 毫秒，因为机器繁忙时任何规则都可能偶尔变慢。
- 所有尝试合计 1 秒。
- 尝试累计最多 100 毫秒后，Harness 就让其他 Session 运行。

正常规则所需时间不到 1 毫秒。未能在这些限制内完成或检查失败的规则，在 Session 处于附加
状态期间不再使用。此时基线规则层以一行文字结尾并列出其名称：

```text
Rules not used because checking them takes too long: .qwen/rules/slow.md
```

### 7. 在模型请求中的位置

已激活的规则放在系统提示词中，而不是工具结果中：

```
agent → extension → Skill catalog → plan mode → todo
  → user → Workspace → 基线规则 → 已激活的规则 → additional
```

每条规则保持本地的格式，并与本地一样移除 HTML 注释：

```text
--- Rule from: .qwen/rules/data/sql.md ---
SQL_MARKER
--- End of Rule from: .qwen/rules/data/sql.md ---
```

| 模型请求                              | 基线规则   | 已激活的规则                 |
| ------------------------------------- | ---------- | ---------------------------- |
| 主对话                                | 有         | 有                           |
| 从已保存快照重复的请求                | 与快照一致 | 与快照一致                   |
| 工作流的 `agent()` 调用               | 有         | 无，这些 Agent 没有工具      |
| 复用对话提示词的压缩                  | 有         | 有                           |
| 其他压缩                              | 无         | 无，它使用自己的系统提示词   |
| 权限分类器、prompt Hook、`btw`、recap | 无         | 无，它们使用自己的系统提示词 |

任何一种压缩之后，主对话的下一次请求仍带有与压缩前相同的规则。

宿主指令仍是独立的一层。替换、清除宿主指令，或为单个 Turn 覆盖它，都不会改变规则，反之
亦然。

### 8. 上限

| 上限                       | 值       | 宿主同步 | 导入         |
| -------------------------- | -------- | -------- | ------------ |
| 单个文件，UTF-8            | 64 KiB   | 拒绝     | 跳过该文件   |
| 文件数                     | 128      | 拒绝     | 跳过其余文件 |
| 全部文件合计，UTF-8        | 512 KiB  | 拒绝     | 跳过其余文件 |
| 文件名，UTF-8              | 255 字节 | 拒绝     | 跳过该文件   |
| 编码后的记录               | 1 MiB    | 拒绝     | 跳过其余文件 |
| 单次模型请求中的基线规则   | 64 KiB   | –        | –            |
| 单次模型请求中已激活的规则 | 64 KiB   | –        | –            |

- 被拒绝的同步返回 `rules_too_large`，不改变任何内容。含 NUL 或无效 Unicode 的文件会以
  `invalid_request` 拒绝，导入时则跳过。
- 导入会在 `skipped` 中列出未纳入的文件及各自的原因：`file_too_large`、
  `name_too_long`、`invalid_text`、`unreadable`，或者 `limit_reached`，用于达到整体上限
  之后的文件。如果扫描在看完所有文件之前停止，或者有目录无法读取，`truncated` 为 true。
  这样的导入仍会替换已存储的规则：否则规则文件超过 256 个的 Workspace 将永远无法重新导入。
- 导入的文件还必须能放进文件 worker 的一次响应，即 56 KiB JSON。因此略小于 64 KiB 的文件
  也会被跳过。
- 编码后记录的上限只计算文件，不计算 `skipped`。
- 规则路由的请求体上限为 1,280 KiB，因此达到上限的记录也能放下；
  `workspace:materialize-external` 的请求体上限从 640 KiB 增加到同样的值。

最后两个上限由 Harness 执行，因为只有 Harness 知道哪些规则是条件规则。它按名称顺序放入
基线规则，按激活顺序放入已激活的规则。放不下的规则整条不放，后面的规则仍会继续尝试。规则
从不截断，因为半条规则的意思可能与整条相反。

有规则未放入时，该层以一行文字结尾并列出其名称：

```text
Rules not shown because of the context limit: .qwen/rules/large.md
```

这行文字和关于缓慢规则的那行文字都计入 64 KiB。所有名称的空间从一开始就预留，因此之后
出现的文字不会挤掉先前已显示的规则。

上下文用量增加 `Workspace rules` 和 `Active rules` 两个条目。这些文字包含在条目中，因此
调用方既能看到开销，也能看到缺少了什么。

### 9. 混合版本

支持规则的 Harness 会声明 `workspace-rules/1`。

| 旧组件          | 结果                                                                             |
| --------------- | -------------------------------------------------------------------------------- |
| Harness         | 新 Session 创建时没有规则，服务端记录日志。带规则的 Session 不会交给该 Harness。 |
| 服务端          | 不发送 `workspaceRulesRef`，因此新 Harness 的行为与现在一致。                    |
| SSH 文件 worker | 不存储任何内容。节点升级之前，每个新 Session 都会再询问一次。                    |
| 外部 Worker     | 不受影响。Worker 请求没有变化。                                                  |
| 已有 Session    | 没有固定的规则，之后也不会有。                                                   |

## 设计决策与理由

- **放在系统提示词而不是工具结果中。** 本地把规则追加到工具结果，可以保留提供商已缓存的
  前缀。在 Hosted 中，这个位置有三个问题：规则会在压缩时丢失；它与输出共用工具结果
  64 KiB 的内联上限；工具结果在几十处保存，其中包括恢复代码，每一处都要增加同样的步骤。
  Hosted 的系统提示词本来就在每次请求前重新构建，因为待办列表和计划模式会在 Turn 中
  变化。
- **从已保存的调用推导激活，而不是在工具调用时激活。** 规则状态由工具结果计算得出，因此
  崩溃后两者不会不一致。
- **使用时间限制，而不是允许的 glob 清单。** 哪些模式缓慢取决于 glob 库和路径。时间限制
  覆盖所有情况，也不会拒绝在 CLI 中可用的规则。
- **为已激活的名称保存记录。** 压缩之后，打开 Session 时不再读取旧的调用，因此无法重新
  计算该状态。
- **独立的记录和 revision。** 通过公开 API 设置 Workspace 文本会清除已导入的指令文件。
  如果规则在同一列中，就会一起丢失。已经导入过指令的 Workspace 也永远不会导入规则。
- **只在 Harness 中解析。** 本地解析器和 glob 库就是规则格式的定义。在 Java 中再实现一遍
  会逐渐产生差异。
- **由第一个 Session 导入，不设开关。** 带有规则的仓库期望规则生效，同样的文本在 CLI 中
  也会生效。

## 约束与风险

- **提示词缓存。** 激活会改变系统提示词，因此提供商在其之后缓存的对话会失效一次。每条条件
  规则在一个 Session 中最多造成一次失效，同一轮匹配的多条规则合计只造成一次。
- **提示词大小。** 基线规则和已激活的规则合计最多给每次请求增加 128 KiB。
- **升级后提示词会变化。** 带有 `.qwen/rules/` 目录的 `LOCAL` Workspace，其新 Session
  无需任何操作就会得到规则。发布说明必须写明这一点。
- **与 CLI 的差异。** 如果 `.qwen` 或 `.qwen/rules` 本身是符号链接，导入不会找到规则。
  如果规则写的是符号链接的目标，而调用使用的是链接，则不会匹配，因为
  Harness 无法解析 Workspace 中的链接。只出现在工具结果中的路径不算。如果 Hook 改写了
  调用的路径，用于匹配的仍是模型发送的路径。
- **新文件。** 创建文件的 `write_file` 调用只会为下一次请求激活规则，与本地一致。
- **损坏的 frontmatter。** 解析器与本地相同，而且比较宽松。frontmatter 无法解析或没有
  结束标记的规则按基线规则处理。它会出现在每次请求中，上下文用量会显示它。`paths: [` 这样
  的损坏值会被当作不匹配任何文件的 glob，因此该规则永远不会激活。
- **中断的 Turn。** 如果 Turn 在一轮结果保存之后、`rules_state` 保存之前被取消，规则会
  保持未激活，直到下一次匹配的调用。如果在那之后才被取消，规则保持已激活。
- **缓慢的规则。** 时间限制受 Harness 负载影响，因此接近限制的规则可能在一个 Harness
  中被使用，而在另一个 Harness 中被排除。如果缓慢的规则很多，第二次尝试的时间会用完，需要
  5 到 100 毫秒的规则也可能被排除。
- **存储与内存。** 与 Skill 一样，每个 Session 存储自己的一份规则，最多 1 MiB；Session
  处于附加状态期间，Harness 会把规则保留在内存中。每个 Session 的实测值：10 条 3 KB 的规则
  约 70 KB，达到上限时约 750 KB。
- **可见性。** 所有能读取该 Workspace 的人都能读取它的规则。
- **回滚。** 没有该迁移的服务端会被 schema 检查拒绝。不支持本功能的 Harness 无法打开带有
  `rules_state` 记录的 Session，因此在使用这类 Session 期间不能回滚 Harness。

## 实施步骤

1. **PR 1：服务端和 Harness。** 对 `EXTERNAL` Workspace 而言，这一步是完整的。
   - 服务端：迁移、记录、上限、内部路由、`ruleFiles`、发布与固定、`projectRelative`，
     以及拒绝把带规则的 Session 交给旧 Harness。
   - Harness：解析、基线规则、激活、`rules_state`、上限、上下文用量、恢复，以及
     capability `workspace-rules/1`。基线规则和条件规则一起发布，否则条件规则会被忽略
     而没有任何提示。
2. **PR 2：导入。** worker 标志、首次导入、`skipped` 和 `truncated`，以及公开路由和
   OpenAPI 契约。用户文档和运维文档在这一步完成。

宿主同步排在前面，因为它不需要改动 Worker，并且服务于 `EXTERNAL` Workspace。

新的 kind 和新的记录必须在所有列出现有项的地方注册：服务端和 Store 客户端的资源大小
上限、服务端的恢复读取器、Harness 的恢复会话与还原会话、已启用的记录域，以及共享的记录
schema 及其 Java 副本。从其他系统导入的 Session 与 Workspace 指令的处理方式相同。

## 验证计划

- Java：名称检查、顺序、每个上限在恰好达到和刚好超过时的行为（使用多字节文本）、冲突、
  重试、用空列表删除、没有 `ruleFiles` 时 materialize 摘要不变、权限检查，以及 `POST`
  Workspace 文本后规则不受影响。
- 针对 MySQL 的 Java 测试：迁移，以及两个首个 Session 同时导入。
- 固定：在两个 Session 之间同步、同步之后的子 Session，以及 worktree 中的 Session。
- Harness：每个路径工具的激活；失败的调用、Shell 命令、`tool-result://` 和扩展文件不会
  激活；离开根目录的路径；两个 Turn 之间工作目录改变；第二次匹配；同一轮匹配多条规则；
  以及数量超过时间限制的缓慢 glob，同时有一条仍须生效的正常规则。
- 一致性：同样的规则文件和路径，在本地注册表和 Harness 中得到同样的匹配。
- 恢复：在保存 `rules_state` 之前和之后停止、由另一个 Harness 接管、等待审批，以及 Turn
  内和 Turn 之间的压缩。
- Worker：分页、上限、被跳过的符号链接，以及无法读取的文件和目录。服务端：遇到旧 worker
  时不得存储任何内容。
- 经过服务端和两个 Harness 的端到端测试，捕获模型请求，覆盖下表的每一行。

## 验收标准

Workspace 中有内容为 `BASE_MARKER` 的 `.qwen/rules/base.md`，以及 glob 为
`queries/**/*.sql`、内容为 `SQL_MARKER` 的 `.qwen/rules/data/sql.md`。每一行在 PR 1 中用
宿主同步检查，在 PR 2 中用导入检查。

| 步骤                                                                    | 模型请求中的标记                  |
| ----------------------------------------------------------------------- | --------------------------------- |
| 第一次请求                                                              | 只有 `BASE_MARKER`                |
| 读取 `README.md` 之后                                                   | 只有 `BASE_MARKER`                |
| 读取或编辑 `queries/report.sql` 之后                                    | 两者都有，各恰好一次              |
| 读取第二个匹配的文件之后                                                | 两者都有，各恰好一次              |
| 工作目录为 `queries` 的 Session 读取 `report.sql`                       | 两者都有                          |
| 激活之后由另一个 Harness 接管                                           | 两者都有                          |
| 压缩移除了匹配的调用                                                    | 两者都有                          |
| Session A 读取 `queries/report.sql`，同一 Workspace 的 Session B 不读取 | A 两者都有，B 只有 `BASE_MARKER`  |
| Session A 运行期间同步规则                                              | A 仍是旧文本，新 Session 是新文本 |
| 单个 Turn 覆盖宿主指令，然后清除宿主指令                                | 规则不变                          |

此外：

- 没有任何请求包含其他 Workspace 的规则，或 Harness 自己 home 目录中的规则。
- 未激活规则的文本不出现在任何模型请求中。
- 超过上限的规则会在 API 响应或上下文用量中列出名称。
- 没有 `.qwen/rules/` 目录时，模型请求与之前相同。

## 待定问题

无。已激活规则的位置和信任的含义已于 2026-12-31 确定。
