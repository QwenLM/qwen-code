# AUTO 审批 Web Shell S2

[English](auto-approval-web-shell-s2.md) | [简体中文](auto-approval-web-shell-s2.zh-CN.md)

## 问题与范围

S1 已在 daemon 工具 transcript block 上携带可选的 `autoApproval` 快照。当前 Web Shell 将这些 block 投影为 `DaemonMessageToolCall` 时没有传递该字段，因此用户看不到 Auto 审批是否仍在进行、执行了哪个分类器阶段，或最终应用了哪种 Auto 决策。现有 `ToolApproval` 组件用于仍需用户决定的实时人工权限请求，不能复用它，也不能从执行状态反推 Auto 结果。

本切片覆盖 Web Shell 客户端投影、工具卡进度/详情渲染、Auto 模式通知、用户可见的 Auto 命名、本地化文案和 collocated 测试。不修改 core、`sdk-protocol`、CLI、持久化、审批模式语义、统计、工具参数、模型思维链或分类器原始错误。

## 目标

- 在现有工具卡上保留并渲染可选的 S1 快照。
- `reviewing` 持续约 500 ms 后才显示稳定的审批进度，并能辨识 `fast`、`thinking`、`main` 阶段。
- 直接依据快照显示终态 `approved`、`blocked`、`fallback`、`cancelled`；绝不从执行状态推导这些结果。
- 仅在快照存在时显示 `durationMs`、阶段模型和 token 数量。缺失用量保持未知，绝不渲染成零。
- 同一工具调用的增量快照替换原快照，不创建第二张卡；终态取消保持可见。
- 没有 `autoApproval` 的旧 transcript 保持不变。
- 每次进入 Auto 只 dispatch 一次 `mode.auto.notice`，重渲染或 Auto 已提示过时不重复 dispatch；在计划模式中选择 Auto 时把首次提示延后到退出计划模式。
- Web Shell 用户侧统一称为 `Auto`，描述为自动审批，不把分类器称为模式名称。

## 当前状态

`packages/sdk-protocol` 已在 `DaemonToolTranscriptBlock` 上解析并保存有界的 `autoApproval` 快照。`packages/web-shell/client/adapters/transcriptToMessages.ts` 会复制其它工具字段，但不会复制该快照。`ToolGroup.tsx` 渲染人工审批和工具执行详情，但还没有 Auto 审批展示。文案目录已有 `mode.auto.notice`，但没有调用点；`App.tsx` 和 `ChatPane.tsx` 各自拥有一套审批模式切换路径。

## 方案

### 1. 投影

- 为 `DaemonMessageToolCall` 增加可选 `autoApproval` 字段，类型复用现有 `@qwen-code/sdk-protocol/ui/normalizer` 导出。
- 在 `daemonToolBlockToToolCall` 中复制 `block.autoApproval`。
- 在 `mergeToolCall` 中，当输入的投影工具携带新快照时替换该字段。旧帧缺失字段时保留最后已知快照。
- 将快照身份/引用纳入 `ToolLine` 的 memo 相等性判断，确保进度帧或终态帧重渲染现有行。

### 2. 工具卡展示

- 增加一个仅客户端使用的 Auto 审批展示视图，由 `ToolLine` 使用。
- `reviewing` 的内联摘要在前 500 ms 不显示；超过后保持挂载，并随快照变化更新，避免 reviewing 到终态时布局闪烁。只显示当前阶段，不暴露 prompt、参数、思维链或原始错误。
- 折叠组中恰有一个前台活动工具时，在摘要中显示该调用的 Auto 标记，并在终态快照切换时保持挂载；没有或多个前台活动工具时不汇总徽章。展开后仅在对应工具行显示该标记。并行子代理等待人工确认启动时，禁用的启动行保留只读审批标记。
- 展开工具详情包含一个 Auto 审批区，显示映射后的结果、所有已观察阶段、阶段状态、非空模型和可选的耗时/token 字段。组件只读取 `autoApproval`，不使用 `tool.status` 选择审批结果。
- 未提供的 token 字段省略；明确为零时显示零。`cancelled` 是映射后的终态，不是失败执行的回退。
- 保持现有 shell/read/edit/workflow 等专用详情不变；Auto 区域作为附加信息，也适用于所有工具类型。

### 3. Auto 模式通知

- 记录当前会话是否已提示过 Auto，而不是比较切换前的模式。
- 成功切入 `auto` 且不在计划模式时，若 Auto 尚未提示过，用 `t('mode.auto.notice')` dispatch 一条本地 status。
- 不在 render/effect 中 dispatch；重渲染和重复状态观察不重复提示。在计划模式中选择 Auto 时，把首次提示延后到退出计划进入该 Auto 执行模式；退出计划回到已提示过的 Auto 不重复提示。

### 4. 本地化

- 将 `mode.auto`、`mode.label.auto`、`mode.listLabel.auto` 的用户可见值统一改为 `Auto`（按各语言保留周边标点习惯）。
- 将模式描述与通知改为描述自动审批，而不是“分类器审批”。
- 为 Auto 状态/结果/阶段/详情增加英文及现有懒加载目录文案；没有专门翻译的目录继续使用英文回退。

## 关键决策

| 决策                               | 理由                                                                            |
| ---------------------------------- | ------------------------------------------------------------------------------- |
| 全链路保持 `autoApproval` 可选     | 旧 transcript 记录和旧 peer 必须保持原有渲染。                                  |
| 快照是唯一审批事实来源             | 执行完成/失败不能说明 Auto 是批准、拦截、回退还是取消。                         |
| 只延迟 `reviewing`，不延迟终态快照 | 短暂审批不会闪烁；终态证据立即显示，也不会继承过期延迟。                        |
| 使用一个附加详情区                 | 保持专用工具详情稳定，并让所有工具都能看到 Auto 证据。                          |
| 模式通知使用本地 status dispatch   | 与现有模式切换反馈一致，同时覆盖 App 和拆分 `ChatPane` 路径，不改变持久化语义。 |

## 约束与风险

- 协议解析器当前限制阶段数量并校验结果值。Web Shell 仍必须容忍缺失的可选快照，不能在已校验快照之外暴露不受控字段。
- 500 ms 只属于展示延迟，不能延迟执行或审批决策。
- 工具行使用 memo，部分 group 内容保持挂载但隐藏，因此必须正确处理快照相等性和延迟计时器清理。
- 通知是本地 transcript 反馈，不是持久化设置或 daemon 事件。
- `serve` 的 hosted harness 在工具调用和循环唤醒时调用 `classifyAction` 不传入 `review`，因此这些 AUTO 决策不产生快照，无法在 Web Shell 中渲染。
- VS Code companion 跳过仅携带 `_meta.autoApproval` 的元数据更新，不展示 AUTO 审批进度或决策。

## 验证计划

- 用单测覆盖投影、替换、旧 transcript 兼容、结果/阶段映射、延迟 reviewing、取消、明确为零与缺失 token 的区分、模式通知去重。
- 运行 Web Shell 聚焦测试、包级 typecheck/build，以及根目录规范要求的 build/typecheck。
- 对比全局 `qwen serve` 和本地打包后 `node dist/cli.js serve` 提供的 Web Shell。在浏览器中从默认模式切换至 Auto，再次选择 Auto，请模型通过 shell 列出文件。确认只出现一次提示，工具卡原位更新。重新打开不含快照的 transcript，确认没有审批标签。

## 验收标准

- 带 S1 快照的工具在 reviewing 延迟前不显示审批标签；若仍在等待，延迟后显示稳定的 reviewing 和阶段。
- 同一调用的增量快照更新同一个渲染工具，终态显示快照结果及仅存在的真实元数据。
- 取消快照保持 `cancelled`；不使用执行状态替代它。
- 没有 `autoApproval` 的工具保持 S2 之前的输出和交互行为。
- 每次进入 Auto 只 dispatch 一次本地化 `mode.auto.notice`；已经处于 Auto 时选择 Auto、先在计划模式中选择 Auto 以及组件重渲染都不重复，退出计划模式后显示那一次延后提示。
- 用户可见的 Auto 文案不再称为“Classifier Approval”。
- 聚焦测试、build 和 typecheck 通过；创建本地 Conventional Commit checkpoint，不 push、不建 PR。

## 待定问题

- 后续切片可以增加更丰富的会话级 Auto 健康聚合。本切片只保留单个工具调用上的证据，不虚构聚合状态。
