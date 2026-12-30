# Web Shell 中的 PR 建议

[English](web-shell-pr-suggestions.md) | [简体中文](web-shell-pr-suggestions.zh-CN.md)

## 状态

已在 [#20862](https://github.com/QwenLM/qwen-code/pull/20862) 落地，并演进为输入框上方的单行带原因紧凑条，补齐结构化验证失败/发现项、落后主干直调更新与重跑失败 CI、bot 噪声过滤、按状态指纹持久化忽略、Watch 人工接管、草稿替换与防幽灵复活、直连右侧 PR 面板与过期就地刷新、窄屏单行收口及统一提示词模板配置。

## 问题与范围

模型追问反映上一回合，无法反映稍后到达的 PR 动态。在 `App.tsx` 使用当前 daemon 会话已有的 PR 快照，不增加轮询、模型调用或常驻头部控件。不从评论正文推断自动化结论，不向无关会话发送。

## 决策

通过 `prAttention` 和看守索引选择有待办的开放 PR。多问题优先组合处理，同时在计划中保留按优先级去重的单项修复列表 `fixKinds`；接入匹配当前 head 的结构化 `verification` 失败/发现项（`verify`）以及无在途 CI 时的落后主干分支（`behind`）；过滤自动化 bot 评论（`*[bot]` 账号、已知生命周期/CI/评审机器人与发布通知）；对「CI 运行中且零条新鲜未解决线程」的程序性 `changes_requested` 降级为只读汇总。

正常运行的活跃看守及外部排队/已准入的启动负责修复；归属当前会话且可恢复的 `idle` 看守保留建议条并提供一键「恢复 Watch」入口；Strict 模式下协议无法恢复既有任务，按钮显示为禁用并以内联状态说明不可用，不会派发新建 Watch 请求。当看守需要人工介入（`watch.health === 'needs_human'`、活跃阶段 `needsHumanCount > 0` 或 `phase === 'abandonedFix'`，排除 `merged`/`closed`/`ended`/`unscheduled` 与启动在途态）时，解除看守抑制，浮出 `handoff`（或具体 PR 修复动作）与打开看守详情的「查看 Watch」入口，并将看守介入状态纳入指纹，使状态跃迁可唤醒已忽略的条。

PR 快捷建议收敛为输入框上方的单行紧凑条（`PrSuggestionBar`），不再在回复下方铺开多行列表：

- **摘要与详情直达**：左侧显示 `#编号` 与触发原因摘要（不与右侧按钮重叠）。非只读/非归档会话点击摘要时，优先通过 `usePrLinkOpener()` 直开右侧 `PrPanelView`（打开成功即确认注意态）；不可用时降级为携带真实 `onRefreshPr`、`prActions` 与 `details` 的可操作 `SessionActionSheet`，其中 `details` 对应当前可见建议条的同一 PR（顶栏原有详情仍保留首个 PR；归档/未受信任/未知工作区严格保持只读）。
- **过期态就地刷新**：快照超过 5 分钟后不再静默消失，而是附加滞后指示并在桌面露出紧凑的就地刷新图标按钮，520px 以下收进 `▾` 下拉菜单（并发锁防重入、卸载与切换 PR 代际守卫、失败内联提示与重试清理），同时要求代理核实实时状态。
- **填入替换、防幽灵复活与工作区门控**：点击提示词动作将完整指令填入草稿而不自动发送。同一 PR 切换动作时，通过 `EditorHandle.replaceTextRange` 原地替换上一次由 PR 条填入的片段（保留用户前方自定义草稿与内联标签），不再拼接互斥指令；最近一次填入记录按工作区 + 会话范围键持久化在 `localStorage`（读取时校验形状，仅清空草稿或提交当前范围时删除该范围记录），因此页面刷新恢复草稿后切换动作仍可原地替换，且不会被其他会话覆盖。用户真正提交该草稿（准入或入队确认）后标记 `handled`（`analyze` 记 `analysis:${key}`，其余含 `comment` 记 `key`），避免相同信号在回合结束后幽灵复活；Shell 模式或 `/`、`!` 命令草稿受阻时给出内联 `role="status"` 提示。外层门控按工作区信任态（`isTrustedPrSuggestionWorkspace`）判定，不再以 `canStartAutofixInWorkspace` 误杀无法开启 Watch 的受信任工作区上的纯聊天 PR 动作。
- **确定性直调动作与多问题拆分下拉**：移除 `▾` 下拉中与左侧主按钮重复的首项；多问题（`all`）场景在下拉中列出 `fixKinds` 的各单项修复及「全部处理、深度验证并推送」。无冲突 `behind` 具备 `session_pr_actions` 时，主按钮直调 `updateBranch`（已获批准的 PR 先弹确认 `Dialog` 提示可能使审批失效），下拉保留「用 Agent 同步主干并解决冲突」兜底；CI 失败且具备 `workspace_github_pr_actions` 时，下拉提供工作区作用域的跨主机 host-qualified「重跑失败 CI」直调项。对 `DropdownMenuContent` 的 `onPointerDownOutside` 屏蔽命中触发器自身的点击，避免退场动画期间快速重开下拉被意外关回。
- **窄屏单行收口**：视口宽度 `<=520px`（`data-compact="true"`）下主行严格 `flex-nowrap` 单行排布（`[摘要] [主动作][▾] [×]`；过期刷新收进 `▾` 下拉并隐藏摘要装饰图标，为完整 PR 编号与可辨识原因预留宽度），将次要「只读汇总」与「开启/查看 Watch」（含加载态与 Strict 禁用态）收进 `▾` 下拉菜单，且绝不渲染空菜单。
- **统一 PR 动作提示词模板**：将 `serve.sessionPrWatch.actions`（别名 `setting:pr-watch-actions`）暴露为 `user-only` 高级设置，校验封闭的 `PR_TRANSITION_TYPES` 键集合，并在 Settings 的 User → Advanced 挂载 `PrActionTemplatesEditor`（Workspace 隐藏）。`pr-prompt-templates.ts` 按 `fix:<event>` → `fix:default` → `<event>` → `default` → 内置 `prPrompt` 解析（与 daemon 角色优先于事件的顺序一致；`comment` 隔离为仅 `new_comment` → 内置，`verify`/`behind`/`handoff`/`analyze`/`deep` 保持内置），采用安全 `Map` 替换 `%repo%`、`%pr%`、`%url%`、`%event%`、`%sender%`、`%role%`、`%%`（绝不插值 PR 标题或评论正文）。在 `▾` 菜单内提供「预览 / 编辑提示词」弹窗（默认条面零新增按钮），支持「仅本次填入输入框」及在 `!managedMode && projectFeaturesAvailable` 且具可写 `templateKey` 时「存为默认模板并填入」；取消时焦点回到菜单触发按钮，填入成功后回到输入框。弹窗预填匹配到的原始模板（内置动作预填仅含 `%url%` 等变量的 starter），确保未编辑直接保存仍保留占位符，不会把当前 PR 渲染后的 URL 或快照线索固化进全局默认模板，填入动作再按编辑后的模板渲染变量。由于显式 actions 映射会把 PR 看守投递切换为模板映射模式，首次保存或首次新增模板会先请求确认；删除最后一项模板时改为 unset 该设置而非写入 `{}`，恢复未配置的旧投递状态。
- **忽略与并存**：`×` 忽略按 `(workspace, session, PR URL)` + 状态指纹持久化（仅在存在可办评论时计入评论 ID），忽略当前 PR 后回退展示同会话其他未忽略的可办 PR，保留顶栏详情，并无论绑定顺序持续抑制所有已忽略 PR 的状态入口。条内发起的 Watch 在途期间保持挂载与 `Starting…` 禁用态，有效范围变化即清理过期错误。移至输入框上方后，回复下方的模型追问列表与输入框单条补全均可并存。

## 验收

覆盖迟到更新、陈旧评论、bot/发布通知过滤、CI 运行中的程序性 `changes_requested`、冲突、修改请求、CI 失败、匹配当前 head 的验证失败/发现项、落后主干直调 `updateBranch`（含审批确认与 Agent 兜底）、跨主机直调重跑失败 CI、多问题下拉去重拆分、Watch 启动与抑制、Watch `needsHuman`/`abandonedFix` 人工接管与「查看 Watch」、Strict 模式恢复不可用（桌面与窄屏菜单）、两种 PR 绑定顺序下按状态指纹持久化忽略与状态变化重现、超 5 分钟滞后提示与就地刷新、摘要直开右侧 PR 面板与可操作降级抽屉（含未受信任只读门控）、切换动作草稿替换（含刷新后恢复的草稿）、提交后防幽灵复活、受阻填入内联提示、非 Watch 受信任工作区保留聊天动作、窄屏（`<=520px`）单行收口零重叠（含过期落后主干且直调 `Update branch`、刷新收进菜单）、统一 `serve.sessionPrWatch.actions` 模板解析/隔离/保存（`user-only` 强约束、角色优先于事件顺序、原始模板预填、未编辑保存保留占位符、首次切换确认、删除最后一项 unset）、与模型追问和行内补全并存以及草稿保留。繁中文案不得混入简体专用字形。
