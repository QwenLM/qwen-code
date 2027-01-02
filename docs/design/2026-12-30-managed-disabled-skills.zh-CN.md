# 为 Managed Agent 的 Session 或单个 Turn 禁用 Skill

[English](2026-12-30-managed-disabled-skills.md) | [简体中文](2026-12-30-managed-disabled-skills.zh-CN.md)

状态：提案，并在同一变更中实现。Issue：
[#23221](https://github.com/QwenLM/qwen-code/issues/23221) 第一阶段。相关：
[宿主指令](2026-12-30-managed-host-instructions.zh-CN.md)（#23209）、
[Shell 环境变量](2026-12-27-managed-shell-environment.zh-CN.md)（#22813）、
[Extension `skillStates` 默认值](2026-12-14-managed-extension-skill-states.zh-CN.md)。

## 问题与现状

许多用户共用一个只读的 `AgentDefinition`。用户可能想关掉不合适的 Skill，但不想为此
维护自己的定义。

Harness 为每个 Session 建立一个 Skill 目录，来源是定义或 Session 自己的 `skills`、
已安装的 Extension，以及服务器提供的 `loop` Skill。该目录决定模型在提示中看到什么、
`skill` 工具接受哪些名称，以及用户可以输入哪些 `/name`。除非 Extension 发生变化，
目录在 Session 内是固定的。目前没有办法只为某个用户或某个 Turn 缩小它：

- “不要使用 Skill X”这类指令（#23209）仍会公布 X、仍占用 token，也拦不住调用。
- Extension 清单中的 `skillStates` 对所有安装者生效。
- 每个用户一份定义会改变摘要，并失去共享的预热。

## 目标与范围边界

- 宿主可以为 Session 设置、替换和清除禁用 Skill 列表，并可为单个 Turn 替换或停用。
- 被禁用的 Skill 不会公布；对它的调用会被拒绝，且不加载其正文。
- 列表在 Turn 受理时冻结，经过工具调用、审批、重试以及在另一个 Harness 上恢复之后都
  保持不变。
- `AgentDefinition` 及其摘要、Extension 和 Workspace 文件都不变。
- 不使用该功能的调用方没有任何变化，与 #23209 相同。

不在范围内：

- **内联 Skill（issue 的第二阶段）。** 创建 Session 时已经可以传入 `skills`，包含名称、
  描述和 Markdown 正文，且只在该 Session 中可见。之后修改或按 Turn 修改需要单独制定
  大小、重名和恢复规则，可以用另一个字段补上。
- **访问控制。** 被禁用 Skill 的文件仍可通过文件工具和 Shell 工具读取。
- **已经进入对话的文本。** 之前的 Turn 加载过的 Skill 会留在历史中。
- Web Shell、ACP 和用户消息队列 API 中的字段，以及用于编辑列表的 Web Shell 界面。从
  这些入口提交的 Turn 使用 Session 的列表。
- Hosted Harness 之外的 `qwen serve`。

## 方案

### 1. 生命周期

生命周期与 #23209 相同，本文只描述差异：开关、权限规则、幂等、在受理事务中冻结，以及
为 Harness 自行启动的 Turn 提供的共用查询都一致。

`qwen.managed-agent.skill-disabling-enabled` 用于启用该功能，默认为 `false`。

### 2. 公开 API

`POST /v1/agents/sessions` 和 `agent.session.input.message` 事件接受可选数组
`disabled_skills`：

```json
{ "agent_id": "qwen-code", "disabled_skills": ["loop", "data-tools:export"] }
```

`GET /v1/agents/sessions/{sessionId}/disabled-skills` 返回 Session 的列表。从未有过
列表的 Session 返回版本 `0` 和空数组。

```json
{
  "object": "agent.session.disabled_skills",
  "session_id": "…",
  "revision": 1,
  "disabled_skills": ["data-tools:export", "loop"]
}
```

对同一路径 `PUT` 会替换列表。它需要 `Idempotency-Key` 请求头：

```json
{ "expected_revision": 1, "disabled_skills": ["loop"] }
```

| 位置          | 省略                        | `[]`           | 名称        | `null` |
| ------------- | --------------------------- | -------------- | ----------- | ------ |
| 创建 Session  | 不禁用                      | 不禁用         | 设置        | 拒绝   |
| Session `PUT` | 拒绝                        | 清除           | 设置        | 拒绝   |
| Turn          | 使用 Session 的列表（若有） | 该 Turn 不禁用 | 用于该 Turn | 拒绝   |

Turn 的列表替换 Session 的列表，两者从不合并。

一个列表最多 128 个名称。每个名称最多 128 个 UTF-8 字节，且只能包含 Skill 名称允许的
字符。所有名称合计最多 8,192 字节。服务器会对列表排序并去重。

不匹配任何 Skill 的名称会被接受，因为 Extension 可能稍后才安装，保存下来的用户偏好也
可能早于当前 agent。这样的名称没有效果。

| 代码                                | 状态码 | 含义                                             |
| ----------------------------------- | ------ | ------------------------------------------------ |
| `invalid_request`                   | 400    | 不是符合要求的数组、超过上限，或出现在其他事件上 |
| `disabled_skills_revision_conflict` | 409    | 已有其他修改先行生效                             |
| `unsupported_feature`               | 409    | 功能关闭、目标是子 Session，或 Harness 不支持    |

`GET /v1/agents/sessions/{sessionId}/skills` 和 Web Shell 的 Skill 菜单会略去
Session 列表中的 Skill，与它们目前对 Extension 默认关闭的 Skill 的处理一致。

### 3. 名称匹配哪些 Skill

规则与本地设置 `skills.disabled` 相同：

- 名称匹配 Skill 在目录中的名称。Extension Skill 的名称是 `<extension>:<skill>`。
- 名称也匹配 `<extension>:` 之后的部分，因此 `export` 会同时禁用直接 Skill `export`
  和 Extension Skill `data-tools:export`。
- 不区分大小写。

Extension 命令适用同一规则。模型在同一个列表中看到它们，并用同一个 `skill` 工具调用。

### 4. 对 Turn 的影响

Harness 用 Session 的目录和冻结的列表推导出该 Turn 的目录。属于该 Turn 的一切都使用
这个目录：

| 部分                        | 被禁用的 Skill                                |
| --------------------------- | --------------------------------------------- |
| 系统提示中的 Skill 列表     | 不列出                                        |
| `skill` 工具的声明          | 不在可用名称中；没有剩余 Skill 时不声明该工具 |
| 模型的调用                  | 拒绝：该 Skill 在本 Turn 中已禁用             |
| 用户输入的 `/name`          | 当作普通文本，与任何未知名称一样              |
| 已加载 Skill 预先批准的工具 | 禁用期间重新需要审批                          |
| 崩溃后补答的中断调用        | 根据冻结的列表按同一规则拒绝                  |
| 上下文用量                  | 不计入该 Skill                                |
| 用户或 API 触发的压缩       | 不属于任何 Turn，因此其提示仍列出全部 Skill   |
| 已安装资源的诊断            | 仍列出该 Skill，因为它已安装                  |

即使列表使 Skill 一个不剩、`skill` 工具不再声明，调用也必须被拒绝。目前调用未声明的
工具会使 Turn 结束。模型在历史中能看到自己之前的调用，仍可能再次发起，因此这种情况改为
返回拒绝结果。自 #22794 起，`ask_user_question` 已采用同样的规则。

### 5. 存储与传输

列表很短，因此像 Shell 变量一样直接复制值。

迁移 `V25__managed_disabled_skills.sql` 新增：

- `ma_session.disabled_skills_json`（null：无）和
  `ma_session.disabled_skills_revision`（零：从未使用）；
- `ma_turn.disabled_skills_json`，即冻结的结果（null：无）。

该迁移不标记为兼容。旧服务器受理 Turn 时会丢掉列表。

列表以 `disabledSkills` 的形式随 prompt 请求、Turn 的受理记录、`turn-settings:query`
的响应以及子任务的启动记录传递，为空时省略。以不同列表重复发送同一 prompt 请求会以
`hosted_prompt_conflict` 拒绝。

子 Agent、团队成员和 workflow 子任务以启动它们的 Turn 的列表开始。发给已完成子任务的
消息使用发送该消息的 Turn 的列表。

[跨 Workspace 委派](2026-12-29-managed-cross-workspace-delegation.zh-CN.md)的目标 Session
不带列表，与它不带 Shell 环境变量一致。

### 6. 混合版本

支持该功能的 Harness 会声明 `disabled-skills/1`。

| 旧组件          | 行为                                                                                               |
| --------------- | -------------------------------------------------------------------------------------------------- |
| Harness         | 服务器拒绝该字段和 `PUT`，也不会把有列表的 Session 或活动 Turn 有列表的 Session 交给这个 Harness。 |
| 服务器          | 不发送 `disabledSkills`，因此新 Harness 的行为与现在相同。                                         |
| External Worker | 不受影响。Worker 请求没有变化。                                                                    |

因此宿主无需检查列表是否生效：要么生效，要么请求失败。

## 设计决策与理由

- **每个 Turn 一个目录，而不是在每个使用处检查。** 目录已经决定了提示、工具和
  `/name`。过滤一次即可覆盖全部，以后使用该目录的代码也自动覆盖。
- **裸名称也匹配 Extension Skill。** 宿主列出了 `export` 却仍看到
  `data-tools:export`，会以为功能失效。列表只会减少能力，因此匹配过多比匹配过少安全。
  代价是：如果某个 Extension 有同名 Skill，就无法单独禁用直接 Skill。
- **复制值，而不是引用。** #23209 保存引用，是因为其文本可达 64 KiB，而启动记录上限为
  32 KiB。这里 8 KiB 足够容纳 128 个各 64 字节的名称。
- **预先批准的工具也暂停。** 否则已关闭的 Skill 仍会让命令免审批执行。
- **拒绝信息写明“已禁用”。** 现有的 “not published for this Session” 不符合事实，用户
  也无从解释。
- **独立的版本号。** 修改列表不能与修改指令相互冲突。

## 约束与风险

- **提示缓存。** Skill 列表靠近系统提示开头，名称也是工具声明的一部分。修改列表会使
  提供商缓存的提示失效一次；单个 Turn 的覆盖会使其失效两次。列表不变时提示保持一致。
- **关闭开关。** 之后受理的 Turn 没有列表，被禁用的 Skill 会恢复。已保存的列表保留，
  重新打开开关后再次生效。
- **Turn 内的压缩**可能把之前加载过的 Skill 中的内容带入摘要。
- **启动记录。** Shell 变量和该列表合计可能占用启动记录 32 KiB 中的 16 KiB。此时提示
  很长的子任务会以现有的大小错误被拒绝。
- **回滚。** 没有 V25 的服务器会被 schema 检查拒绝。不支持该功能的 Harness 无法读取带有
  列表的子任务启动记录，因此这类 Session 仍在使用时不得回滚 Harness。

## 实施步骤

一个变更包含本设计和全部实现：

1. 迁移、存储、API、受理时绑定，以及 prompt 请求。
2. Harness 中每个 Turn 的目录，覆盖新建、审批后和恢复的 Turn，以及拒绝结果和暂停的
   工具。
3. 通过共用查询处理唤醒 Turn，以及子 Agent、团队成员和 workflow 子任务。
4. 能力 `disabled-skills/1`、Skill 读模型，以及运维和 API 文档。

第 2、3 部分完成之前不得发布该能力。

## 验证计划

- Java：创建、读取、替换、清除、冲突、重放、角色检查、上限、`null`、重复名称、没有
  Workspace 的 Session、在两个 Turn 之间关闭开关、不带字段时摘要不变，以及 Skill
  读模型。
- Java 对 MySQL：迁移，以及并行的 `PUT` 与 Turn 受理。
- Harness：两种名称和大小写的匹配、提示与声明、有无剩余 Skill 时的拒绝、`/name`、
  Extension 命令、暂停的工具、中断的 Skill 调用的恢复，以及带不同列表的重放。
- 唤醒 Turn 和子任务：`PUT` 之后保持第一次的结果；在覆盖下启动的子任务保留覆盖的列表。
- 通过服务器和两个 Harness 做端到端测试，捕获模型请求，覆盖验收表中除唤醒 Turn 以外的
  每一行。唤醒 Turn 那一行由 Java 和 Harness 测试覆盖，各自验证共用查询的一侧。

## 验收标准

Session A 和 B 在同一个 Harness 上使用相同的 agent 定义，其中有一个直接 Skill 和一个
Extension Skill：

| 步骤                                                           | 预期结果                                       |
| -------------------------------------------------------------- | ---------------------------------------------- |
| A 禁用两个 Skill，B 不传列表                                   | A 的请求不出现任何一个 Skill，B 的请求两个都有 |
| 模型在 A 和 B 中分别调用每个 Skill                             | A 得到拒绝且 Turn 继续；B 两个都能加载         |
| A 的一个 Turn 只禁用直接 Skill，然后发送不带该字段的 Turn      | 先是只缺直接 Skill，然后两个都缺               |
| A 等待审批时清除其列表，并由另一个 Harness 接管                | 等待中的 Turn 保留列表，下一个 Turn 两个都有   |
| 唤醒 Turn 已绑定，然后列表变化，再由另一个 Harness 恢复该 Turn | 第一次绑定的列表                               |
| 带覆盖的 Turn 启动子 Agent                                     | 子 Agent 使用覆盖的列表                        |

此外，定义摘要保持不变，拒绝结果从不包含 Skill 正文，不带该字段的请求保持其存储和传输
形式。
