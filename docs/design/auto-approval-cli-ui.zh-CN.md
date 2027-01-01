# Auto 审批 CLI UI

[English](auto-approval-cli-ui.md)

## 状态

这是 S3 CLI 切片的提案。共享的 `AutoApprovalSnapshot` 生命周期已经在 core 中存在，并可从 `ToolCall` 获取；本次改动仅限 CLI UI 的投影和渲染。

## 问题陈述

AUTO 审批决策已经以显式快照发布，但 OpenTUI CLI 工具 transcript 当前在渲染前丢弃了这些快照。因此用户无法区分仍在运行的 AUTO 审查和人工确认，也无法看到已完成的 AUTO 决策是批准、阻止、转人工复核还是取消。现有工具执行 glyph 与执行结果有意独立于审批决策，必须保持这种分离。

## 当前状态

- `ToolCall.autoApproval` 含有生命周期快照，包括 `source`、`result`、可选的 `durationMs`，以及 `fast`、`thinking`、`main` 分类器阶段。
- `InteractiveModToolScheduler.onToolCallsUpdate` 能收到快照，但 OpenTUI 只发出工具描述、确认、排队、结果和执行事件。
- `LiveToolItem`、本地 stream event 联合类型和 CLI 工具显示类型都不会保留快照。
- 当前工具卡状态描述的是确认或执行；不能复用它来推断 AUTO 审批。
- CLI 已经将用户侧模式称为 `Auto mode`；不应引入 `Classifier Approval` 术语。

## 目标

1. 在 CLI 工具卡上渲染显式、紧凑的 Auto 审批状态，不暴露分类器推理、工具参数、原始错误或思维链。
2. 只有审查可见约 500ms 后才显示 `reviewing`，并区分当前 `fast`、`thinking`、`main` 阶段。
3. 将 Auto 终态显示为 `approved`、`blocked`、`fallback` 或 `cancelled`，并在可用时显示来源与耗时。
4. 只有快照提供真实 model 和 token 数量时才显示；不把缺失值补成零，也不从其他结果推断。
5. 保持旧调用、非 Auto 调用、人工确认、执行结果、增量输出、按 call id 替换、取消和窄终端布局不变。
6. 避免每次渲染重复显示 Auto 进入提示。

## 范围边界

### 范围内

- OpenTUI 事件投影与实时历史折叠、Ink 调度器投影、共享显示映射，以及两套渲染器的工具卡和测试。
- 通过共享 i18n 词典本地化标签。CLI 不持久化快照，也不在恢复会话时重建审查。

### 范围外

- Core 审批生命周期或分类器行为。
- `packages/sdk-protocol/**`、Web Shell、ACP 协议合同、统计或 core 持久化 schema 改动。
- 展示分类器 prompt、模型推理、分类器原始 reason、工具参数或原始执行错误作为 Auto 详情。
- 改变审批策略或 `fallback` 的语义。
- VS Code companion 工具卡：companion 跳过仅携带 `_meta.autoApproval` 的元数据更新，因此不展示 AUTO 审批进度或决策。
- 紧凑的仅 memory 摘要与纯并行代理面板中的内联 Auto 行；完整展开的单个工具卡会展示这些信息。

## 提议方案

### 安全快照投影

使用已有 core `AutoApprovalSnapshot` 类型增加可选的 UI-only `autoApproval` 字段。live scheduler 回调在调用带有快照时发出 `auto-approval` 中性事件。事件只包含已有的安全快照字段，不附带请求参数、用户 prompt、推理或原始错误。

Ink 的 `useReactToolScheduler` 将可选快照传给 `IndividualToolCallDisplay`。OpenTUI 从实时调度器更新接收快照，而非通过 canonical history 投影。旧历史和非 Auto 调用保持不变。

### 增量折叠

`LiveToolItem` 保存最新快照。折叠 `auto-approval` 事件时按相同 call id 找到最后一个工具卡并用新快照替换旧快照。未知 call id 忽略。重复快照在渲染状态层面保持幂等，不创建额外卡片或通知。缺少快照时不改变审批或执行状态。

### 显示映射

引入纯 CLI UI helper，将快照映射为安全的显示模型：

- `reviewing` 只有在审查持续约 500ms 后才有资格显示；标签包含 `Auto · reviewing` 和当前阶段。
- 终态使用显式结果：`approved`、`blocked`、`fallback` 或 `cancelled`。
- 终态来源标签为 `classifier`、`shell fast path`、`fast path`、`destructive guard`、`policy`、`allow rule` 和 `fallback`。未知来源显示 `source`。结果已是 `fallback` 时省略同名来源。
- 将终态可选的 `reasonCode` 映射为本地化标签，如 `classifier unavailable`；未知原因码显示 `reason`。若来源已说明原因，则省略重复的原因标签：`blocked:destructive-command` 只显示 `destructive guard`，不再显示 `destructive command`；`classifier` 配 `classifier_blocked` 只显示 `classifier`。
- 阶段行只显示 `fast`、`thinking` 和 `main`。阶段没有 model 或 token 字段时省略该字段。未知或缺失 token 省略；真实零值保留为 `0`。模型标识在显示前会去除终端控制序列并压平为单行。
- 仅在存在时显示耗时，并使用现有 CLI duration 约定格式化。
- 映射不读取 `tool-end.success`、`tool-end.summary`、确认结果、工具输出、args 或错误文本来创建 Auto 状态。

### OpenTUI 与 Ink 布局

OpenTUI `transcript-view` 与 Ink `ToolMessage` 按相同规则逐调用展示：从首个阶段的 `startedAt` 起计 500 ms，而非从分组创建时起计。即使 props 不变，到期也要重新判断。若 `startedAt` 超前（例如远端 daemon 时钟快于本地），将其钳制到首次本地观测时间，使等待不超过 500 ms。OpenTUI 紧凑组同样基于成员快照和该计时器计算摘要，而非在投影时冻结。终态立即显示。`approved` 用绿色，`reviewing` 和 `fallback` 用黄色，`blocked` 和 `cancelled` 用红色。

Ink `CompactToolGroupDisplay` 对单个调用保留单卡行。多个调用则逐项判断是否达到展示阈值，再用一行汇总可见结果的计数。含阻止或取消结果时保留错误色。子组件可在父组件不重渲染时自行显示审批行，因此 Ink 在计时器触发前就预留高度。紧凑组只要包含快照就预留一行。对于展开的调用，`ToolGroupMessage` 通常为每个终态快照或已有阶段的进行中审查预留一行。

在较矮的终端中，先为工具标题、参数行以及 `MaxSizedBox` 显示截断结果所需的两行预留空间。逐条显示审批状态会超出高度时，将展开调用的审批状态合并为一行摘要。如果连一行摘要也放不下，则优先保留工具输出。按 Ctrl+O 仍可逐条查看审批详情。

Auto 详情在可用时作为工具标题下、工具输出前的一行紧凑状态文本。它复用现有卡片缩进和宽度预算，在窄终端安全截断。现有工具 glyph、描述、args 设置、结果正文和确认箭头保持不变。没有 `autoApproval` 的调用不显示 Auto 行。

### 进入提示

保留当前用户侧 `Auto mode` 用语和已有的进入/切换保护。仅在从其他模式进入 Auto 时，或会话以 Auto 启动时显示一次；重渲染和重新投影不再次发出。

## 设计决策与理由

| 决策                           | 理由                                                                                       |
| ------------------------------ | ------------------------------------------------------------------------------------------ |
| 消费显式快照而不是工具执行状态 | 审批和执行有不同生命周期；耦合会误标执行失败但已批准的工具，以及执行成功但非 Auto 的工具。 |
| 在 CLI 全链路保持快照可选      | 旧 history 和非 Auto 调用没有快照，必须保持原有渲染。                                      |
| 按 call id 替换快照            | Core 会为同一审查发布增量快照；追加会重复同一工具调用并显示过期阶段。                      |
| 延迟显示 reviewing             | fast-path 更新不应制造干扰性的瞬时 UI；持续时间超过阈值的审查仍然可见。                    |
| 省略缺失 model/token           | 缺失元数据有语义，不应伪造为零或推断模型。                                                 |
| 使用一行紧凑显示               | 工具卡已有宽高预算；紧凑行能保留窄屏行为，无需新面板或 modal。                             |
| 用户侧继续使用 Auto            | `Auto` 描述模式和自动审批行为；`Classifier Approval` 是实现术语，不用于用户界面。          |

## 约束与风险

- Core 快照未来可能增加新的 source 或 stage。UI 应降级为中性标签并继续渲染，不暴露原始内部值。
- live 快照可能在工具卡出现前到达。事件必须安全忽略，或在卡出现后应用；后续 tool-start/description 事件不能丢失同 id 已保留的快照。
- 不同 history batch 可能复用 tool call id。现有 render id 与 canonical-history 边界必须继续保证卡片分离。
- 500ms 判断仅用于 UI 展示，不得延迟审批或执行。
- OpenTUI 渲染测试需要现有 native surface mock，并保持当前终端宽度测量。

## 受影响文件

生产文件及共享词典依赖：

- `packages/cli/src/ui/types.ts`
- `packages/cli/src/ui/hooks/useReactToolScheduler.ts`
- `packages/cli/src/ui/opentui/event-adapter.ts`
- `packages/cli/src/ui/opentui/live-session.ts`
- `packages/cli/src/ui/opentui/live-session-model.ts`
- `packages/cli/src/ui/components/messages/ToolGroupMessage.tsx` — Ink 高度预算。
- `packages/cli/src/ui/semantic-colors.ts` — Ink 主题颜色。
- `packages/serve/src/support/i18n/locales/*.js` — CLI 共享标签词典。
- `packages/cli/src/ui/opentui/auto-approval-ui.ts` — 共享延迟、标签与分组计数。
- `packages/cli/src/ui/opentui/transcript-view.tsx`
- `packages/cli/src/ui/components/messages/ToolMessage.tsx`
- `packages/cli/src/ui/components/messages/CompactToolGroupDisplay.tsx`

受影响的测试（在 `packages/cli` 运行）：

```bash
npx vitest run src/ui/hooks/useReactToolScheduler.test.tsx \
  src/ui/opentui/{auto-approval-ui,live-session,live-session-model}.test.ts \
  src/ui/opentui/transcript-view.auto-approval.test.tsx \
  src/ui/components/messages/{ToolMessage.auto-approval,CompactToolGroupDisplay,ToolGroupMessage.heightBudget}.test.tsx
```

## 验证计划

1. 在仓库根目录运行 `npm run build && npm run typecheck && npm run bundle`。
2. 运行上述 CLI 测试。
3. 确认长审查无需新帧也能到期显示，终态原位替换，旧调用不增加行或预留高度。
4. 在已配置模型的临时工作区对比全局 `qwen` 和本地构建 `node <repo>/dist/cli.js`。进入 Auto 模式，请模型通过 shell 列出文件，再在默认模式重复。将审批行与 shell 输出分开核对；模型未触发的时间边界与结果用上述测试验证。
5. 对完整 diff 做两轮开放式自审；任何修复后重跑受影响检查，并在提交前做聚焦 code review。

## 验收标准

- 长时间 Auto 审查在展示阈值后显示 `Auto · reviewing`，并显示当前 `fast`、`thinking` 或 `main` 阶段。
- 终态快照显示明确的 `approved`、`blocked`、`fallback` 或 `cancelled`，附安全来源和可用耗时；`fallback` 不渲染为拒绝。
- 只有提供真实 model/token 元数据时才显示；未知 token 隐藏，`0` 保留。
- 同一调用的快照更新替换旧行；重复通知不重复卡片；取消保持显式。
- 缺失/旧快照、普通人工确认和非 Auto 工具调用保持原有输出。
- `reasonCode` 仅显示为本地化原因标签，不重复来源。Auto 行不包含思维链、请求参数、分类器原始原因文本或原始执行错误。
- 窄宽度渲染仍受限，不改变工具结果渲染。
- Auto 进入提示不会在重渲染中重复。
- 聚焦测试、build、typecheck、格式化/lint、可运行的 E2E 检查和自审结果在最终回复中如实记录。

## 待决问题

本切片没有待决问题。如果 core 后续增加新字段，CLI 应先保持可选安全投影；只有提出新的用户可见行为时才新增后续设计。
