# Inbox Agent 第二阶段：自然语言策略与学习管理（S12）

[English](inbox-agent-phase2-s12.md) | [简体中文](inbox-agent-phase2-s12.zh-CN.md)

2026-12-23 · P2-PR 6 实现[第二阶段契约](inbox-agent-phase2.zh-CN.md)中的管理服务和独立路由。**本切片不在守护进程中挂载路由。**

## 问题与范围

已有 `POST /daemon/inbox/agent` 仅做只读分诊。操作者还需要解释历史决策、审阅拟议变更，但不应授予模型工具或直接写权限。管理流程单独确认，沿用 [SDK 与 Web Shell 契约](inbox-agent-phase2-ui-sdk.zh-CN.md)。不新增执行能力、设置、模型注册、剧本注册或界面。

- `packages/serve/src/inbox/manage-agent.ts`：`createInboxManageAgent` 协调案例库、[行为账本](inbox-agent-phase2-s8.zh-CN.md)、[经验](inbox-agent-phase2-s9.zh-CN.md)、[提案](inbox-agent-phase2-s10.zh-CN.md)、[回放](inbox-agent-phase2-s11.zh-CN.md)与设置服务。
- `packages/serve/src/routes/inbox-agent-manage.ts`：显式注册 `registerInboxAgentManageRoutes` 后提供两个进程全局控制面接口。两者均要求 `strictGate` 和主运行时凭证，设置 `Cache-Control: no-store`。客户端断开与 60 秒超时通过 `AbortSignal` 传给规划器。
- 测试：模块旁的 `manage-agent.test.ts`、`manage-agent.apply.test.ts` 与 `inbox-agent-manage.test.ts`。响应必须通过 `packages/sdk-typescript/src/daemon/inbox-learning.ts` 中的真实校验器。

## 只读规划

`POST /daemon/inbox/agent/manage` 仅接收 `{ message, conversationId?, workspaceId? }`。服务端先求已配置工作区、实时设置作用域和当前可见范围的交集，再按请求收窄至指定工作区。构造提示词前过滤案例、策略引用、近期样本、经验标题与活跃提案。提案 `list` 和 `get` 依赖 S10 的 `preview` 读取模式：计算暂缓到期等生命周期变化，但不持久化，也不替换内存记录。

`completeInboxDecision` 通过已注册模型路由无工具调用。仅 `operatorMessage` 表达意图，摘要、指令、标题和理由均为不可信数据。历史按工作区作用域和会话 ID 隔离，最多四轮、15 分钟，默认 32 个会话。规划器仅接受不超过 32 KiB 的单个 JSON 对象，模型返回后复核授权与修订号，响应二选一：

- `answer`：最多 16 KiB 的脱敏文本，以及模型调用前后均可见、去重的 `caseIds`、`episodeIds`、`policyIds`。
- `proposal`：服务端生成的 ID、`settingsRevision`、操作、脱敏摘要、服务端计算的 `diffPreview`、`expiresAt`；策略或模式变更还附带针对受影响工作区冻结样本的 S11 `replayReport`。模型不提供提交令牌，也不调用写操作。

## 七类操作及限制

- `patch_mode` 仅更改全局模式。所有受影响工作区必须在作用域内，`off` 也不例外。启用须已配置注册模型，且至少有一个授权工作区；工作区列表为空时切换到 `off` 同样成功。
- `upsert_policy` 新建单工作区策略或编辑已有策略，编辑不得迁移作用域、放宽授权或重新启用已停用规则。新建策略 ID 不得带首尾空白；存量 ID 在编辑和停用时按原值精确匹配。`disable_policy` 停用可见且已启用的策略，且不得在任何工作区扩大可执行事件作用域的有效权限（包括同一案例可同时生效的 `pr_attention` 多信号组合）。对于已验证的 `pr_ready_to_merge` 归档复核，停用、收紧或回滚不得提升有效模式、解除阻止执行的指令冲突或新增完成、归档、延期、转交人工权限。规划前若已关闭自动归档，待复核案例交由人工处理。限定工作区的请求不能修改范围外共享规则。
- `apply_proposal` 采纳待处理的 S10 策略或经验候选。`editedPolicy` 可以是按提案 ID 绑定草稿合并的部分策略补丁；必须保留 ID 与工作区范围，只能收窄学习到的规则，不得改换目标或放宽权限。完整对象与部分字段在合并后采用同一校验：可保留既有运行时能力，新增动作或剧本必须获准。若编辑结果使当前策略保持不变（包括数组字段仅顺序不同），则按空变更拒绝，不消耗提案。经验预览与 S10 共用新增/更新/无需写入匹配：区分 `+` 新增、`~` 更新已有条目与 `=` 无需写入；确认时命中条目或内容变化返回 `409`。策略提案的预览与确认按工作区当前实时样本复核候选，实时样本为空时返回 `400`；仅提升模式的更新仍要求提案证据支撑，其余策略提案可在旧证据清空后由新的实时样本支持；原投票样本仍在历史中时，其支持的动作必须至少在这些样本之一保持可用，其他无关样本不能替代。经验提案仍要求全部引用证据样本存在。`dismiss_proposal` 只忽略待处理提案。
- `rollback_policy` 仅在当前目标仍匹配已采纳草案时撤销策略。删除新建策略按停用该策略校验有效权限；恢复旧策略须通过当前授权、模式、automatic 既有授权、能力与有效权限校验，包括恢复曾被收紧到低于原授权、被已采纳草案停用或从 `off` 恢复的策略；新提议动作必须即时生效仅约束创建/更新提案。
- `update_experience` 新增或编辑经验，不得迁移工作区。省略 `prSignals` 会保留已有信号筛选；显式 `null` 则清除该筛选。每个引用样本在预览与确认时都必须在目标工作区可见，包括沿用的引用。期间经验被修改则预览失效；若编辑目标在模型输入截断前属于授权范围、预览前已消失则返回 `409`，未指定 ID 的新增仍允许。

策略校验逐工作区复用 S10 `assertDraftPolicyNoEscalation`，包括全局模式上限及 `automatic` 既有匹配授权。启用且非 `off` 的策略必须至少保留一个有效动作；显式停用和 `off` 模式仍然有效。仅当草稿仍包含 `pr_attention` 时收紧校验才比较 `prSignals`；停用、回滚与通配候选检查仅枚举运行时 5 种待处理 PR 信号的非空组合（不含独立事件类型使用的 `mergeReady`/`merged`）。禁止 `resume_session` 和写剧本。`create_session` 要求已允许 `allowCreate`、未启用 `useWorktree`、未设置 `executionModelServiceId` 覆盖，且在默认运行时管理下必须为 `new_per_case`；管理预览、确认、停用/编辑校验与回滚共用该默认运行时条件，而独立 S10 直接采纳保留模拟语义。信号匹配按本地记录信号与刷新快照信号的并集计算，动作与剧本可用性按可行的刷新后状态（含仅在本地主信号仍可保留时 `behind` 消失、无信号通过态、原样保留态与单信号刷新态）评估；`archive_session` 与 `complete_case` 仅在通过/干净刷新态可用。可用性按会话选择结果（创建、复用、恢复、通用）分别比较，因此仅在复用态可执行的剧本不能掩护未绑定 PR 上 `create_session` 的丢失；停用、收紧、重叠与回滚共用该模型。手工新建规则会按受影响的既有实时样本校验（不要求存在匹配历史），修改前有效交集中已有的 `complete_case` 计为可用，启用且非 `off` 的收紧草案不得保留当前设置已不支持的动作，启用收紧后的规则必须在全部匹配规则的有效交集下至少保留一个可用作用域（除非目标规则在收紧前就已处处不可用），显式停用与 `off` 仍可放行。通用能力判断在 `existing_only` 下排除活动的 `create_session`，同时保留显式停用/关闭与旧空动作快照的兼容性。`dispatch_playbook` 必须指定 `SUPPORTED_PROPOSAL_PLAYBOOKS` 中的剧本，即实际注册词表与 S11 只读模拟 ID 的交集。交集为空时不得分发，仅有模拟 ID 不构成授权。当 `diagnose_pr_readonly` 已在设置词表注册时，交集为 `{ 'diagnose_pr_readonly' }`，因此只能授予这一只读诊断剧本（绝不授予写剧本），且仅适用于刷新信号非空且全部可行动的 `pr_attention` 作用域。

受限私有会话只能派发 `diagnose_pr_readonly`。收紧策略时，保留维护剧本不能替代该会话的最后一个可用动作。默认运行时下，管理端在预览、确认和回滚时均拒绝启用与 `useWorktree` 或 `executionModelServiceId` 覆盖设置不兼容的只读诊断。独立回放仍按模拟条件评估。

PR 检查还在等待或刷新后原主信号消失时，可能只剩 `defer` 和 `escalate_human`，此时须保留可用动作。检查通过时，分别比较有无可归档会话的情况。归档要求会话由代理创建并已通过验证，未绑定会话的 PR 不能用仅允许归档的规则替代 `complete_case`。管理预览和确认共用 [S10 证据规则](inbox-agent-phase2-s10.zh-CN.md)，也适用于新增动作并提升模式的更新。只有无关或相反的反馈无法恢复失效提案。

## 确认与失败处理

`POST /daemon/inbox/agent/manage/apply` 仅接收 `{ proposalId, settingsRevision }`。私有待审表默认 128 条，TTL 最长 15 分钟。过期预览仅在容量不足时淘汰，以便确认稳定返回 `409`；过期记录绝不会被应用。重启或淘汰后 ID 失效。确认时核对绑定和实时修订号、受影响的工作区、目标状态、证据与能力限制，再调用既有的同步设置 CAS、经验写入、提案决定或回滚 API。带回放报告的预览会把回放报告标识绑定到待确认记录；确认时会先于证据检查按实际候选策略重新计算回放，结果变化则返回 `409` 且不写设置，该预览 ID 在重新预览并确认新 ID 前持续被拒绝。策略差异预览在修改和停用已有策略时也会列出受影响的工作区。已注册接口对缺失目标或未知预览 ID 返回 `409`，从而保留 `404` 作为未注册路由的信号。每次同步预览或确认在证据检查与回放间复用同一次已授权样本快照，但预览与确认之间仍独立重读。各存储间没有共享事务。记录从 `pending` 转入 `applying`，成功后标记 `applied`；失败恢复 `pending`，重试仍需复核。成功返回 `{ applied: true, settingsView?, proposal? }`。

错误：`400` 非法请求、空变更或无效证据；`401` 严格鉴权失败；`403` 非主凭证、作用域或能力违规；`409` 修订冲突、目标变化或缺失、记录过期、已消费或预览记录未知；`503` 依赖不可用、超时或模型响应非法。依赖故障不得泄露私有路径或凭据。

## 验收、风险与后续

使用真实存储及 `DaemonClient` 运行服务和 HTTP 回环测试。验证七类操作、确认前零写入、引用隔离、规划中和确认前撤权、拒绝不安全编辑和回滚、CAS 冲突、到期、防重放、写入失败恢复、鉴权、取消和错误脱敏。不启用剧本，覆盖两种注册状态。模型响应可能畸形，此时拒绝请求。待审 ID 不持久化。生产接线和守护进程/Web Shell 联调归 PR 7，本切片无其他待定集成决策。
