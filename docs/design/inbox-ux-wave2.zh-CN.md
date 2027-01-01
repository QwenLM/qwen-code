# 以决策为首页的事件收件箱 — 第二批（条件唤醒、上下文问 AI、增量简报）

[English](inbox-ux-wave2.md) | [简体中文](inbox-ux-wave2.zh-CN.md)

## 提案与范围

基于[第一批](inbox-ux-wave1.zh-CN.md)（`c72c386543c3`），第二批在纯前端侧进一步减少日常操作，不修改后端协议、不新增执行权限、也不重复建设原始事件级延后（`qwen-web-shell-event-inbox-snoozes-v1`）。打开界面不触发模型请求；所有新增本地持久化均有上限与校验，在 `localStorage` 写入失败时安全降级。

## 组合契约

在 `packages/web-shell/client/components/event-inbox` 内使用 SDK 类型（下文 `Case` 指 `DaemonInboxCase`）。各切片独立维护对应测试、CSS Module 与五语文案（`0..4`，顺序同 `schedulerMessages`）。父侧合流提交负责注册文案并接线进 `EventInboxPanel`、`InboxAgent`、`InboxScheduler` 和 `WebShellSidebar`；各切片不得修改共享文件。

- G（S7 — 任务级稍后处理与条件唤醒）：
  - `inbox-case-wake.ts`：独立存储键 `qwen-web-shell-inbox-case-wakes-v1`，变更事件 `qwen:inbox-case-wakes-changed`，键格式 `caseWakeKey(workspaceId, id)`。支持 `CaseWakeCondition`：`{ kind: 'until'; until: number }`、`{ kind: 'session_idle'; sessionId: string; workspaceId: string }`、`{ kind: 'case_updated'; updatedAt: number; eventVersions: string[] }`。
  - 导出 `readCaseWakeMap`、`setCaseWake`、`clearCaseWake`、`clearResolvedCaseWakes`、`hasCaseWakeEntries`、`hasPendingCaseWakes`、`evaluateCaseWake(item: Case, entry: CaseWakeEntry, context: CaseWakeContext)`、`partitionSnoozedCases(items: readonly Case[], wakeMap: Readonly<CaseWakeMap>, context: CaseWakeContext)` 返回 `{ active: Case[]; snoozed: Array<{ item: Case; entry: CaseWakeEntry }>; resolvedWakes: CaseWakeEntry[] }`，以及 `useCaseWakeMap()`。分页重复行先按工作区和任务 ID 归并到最新修订再判断提醒；已履行的条目仅在仍为当前条目时清除，避免误删刚改设的新提醒。
  - 安全约束：当 `item.revision !== entry.revision`、`item.state !== 'awaiting_user'`、`until <= now`、目标会话变空闲或消失、或事件版本变化时一律自动早醒。绝不压制人工阻塞告警（权限、提问、未确认错误、daemon 告警）。后端 `defer` 保持原样且独立区分。存在匹配当前已加载任务的待唤醒提醒时，共享决策快照每 30 秒刷新一次，覆盖收件箱面板关闭期间的更新。暂时失败会保留上一份完整快照及已继承或失败后新到达的最新详情同步证据并标记 `reason: 'failed'`（缓存列表为空时显示加载失败与重试入口）且保持自动重试轮询；定时轮询遇到在途分页刷新会跳过本轮，只有明确关闭或不支持才清空快照。打开的详情页会把最新任务原位同步进共享快照并折叠重复行，保持顺序且不让迟到的旧列表响应覆盖已同步详情，重复行取 `updatedAt` 和事件版本最新者。列表刷新在途期间的详情同步（包括移出待决策）会被记录，并在被新刷新取代时继续继承：若响应与这些同步在任务是否仍待决策上冲突，本轮保留同步后的状态并立即追加一次确认刷新；普通移除仍直接生效。详情确认移出的任务还会留下修订墓碑（列表确认缺行时转入有上限的列表移除墓碑），直到后续响应确认该任务已不在列表或返回严格更新的待决策行，避免滞后列表把已延后任务重新复活。列表缺行也会保留被移除任务的修订用于比较迟到的待决策详情：不新于移除修订的详情会先触发一次确认刷新而不是直接加回，严格更新的详情仍可重新进入，而新列表响应包含该任务时以列表为准。比仍存续的移除墓碑更旧的过期非待决策详情会被忽略，不会削弱墓碑。当列表行修订号旧于提醒修订时，仍按本地时钟和提醒中记录的目标会话判断到期、空闲与缺失；过期的修订、事件版本与更新数据等待快照追赶，更旧的同修订 `case_updated` 行不会清除较新的提醒。打开的详情页设置提醒时绑定到匹配的最新快照修订；会话数据尚未加载时按 fail-open 唤醒但保留提醒，确认空闲或缺失后则在唤醒时清除提醒。
  - `InboxCaseWakePicker.tsx`：参数 `{ item: Case; entry?: CaseWakeEntry; sessionBusy?: boolean; onSet: (condition: CaseWakeCondition) => void; onClear: () => void }`。提供 30 分钟后、2 小时后、明天上午、自定义合法未来时间（最多 30 天）、原会话空闲时（仅存在明确忙碌的 `item.sessionId` 时可选）与收到更新时；已有提醒时展示当前条件并支持一键立即唤醒。
- H（S8 — 全局上下文问 AI 抽屉）：
  - `inbox-ask-context.ts`：导出 `InboxAskScope = 'all' | 'view' | 'selected'`、`InboxAskTarget` 与 `buildInboxAskPrompt(question: string, scope: InboxAskScope, target?: InboxAskTarget): string`，将范围元数据清晰标为只读上下文，并保留空输入/去空白校验。
  - `InboxAskDrawer.tsx`：参数 `{ open: boolean; onClose: () => void; client: DaemonClient; initial: DaemonInboxAgentState; scopeDefault?: InboxAskScope; target?: InboxAskTarget; narrow: boolean; onInspectEvent?: (eventId: string) => void; onOpenManual?: () => void }`。
  - 提供可访问抽屉（`Escape` 只关抽屉不退出收件箱；窄容器下占满宽度；`390px` 和 `1360px` 均无横向溢出）。仅在用户显式提交时调用 `client.analyzeInbox`，打开抽屉零请求。渲染 `answer`、分类 `groups`（`human` / `watch` / `info`）及关联事件查看入口，并在存在可执行动作时提供只读摘要与 `onOpenManual` 跳转。关闭、重发或卸载时中止在途请求。
- I（S10 — 轻量增量简报）：
  - `inbox-briefing.ts`：独立存储键 `qwen-web-shell-inbox-briefing-watermark-v1`，按可信范围（`resolveInboxDecisionScope`）隔离。导出 `readBriefingWatermark(scope: string | undefined)`、`writeBriefingWatermark(scope: string | undefined, items: readonly Case[], now?: number)`、`computeInboxBriefing(items: readonly Case[], watermark: InboxBriefingWatermark | undefined, meta?: { activeCount?: number; manualCount?: number })` 返回 `{ newCases: Case[]; activeCount?: number; manualCount: number; hasChanges: boolean }`。
  - 默认安静：无历史水位线的首次访问仅静默写基线并返回 `hasChanges: false`；无新增待决策时渲染 `null`（`0px` 占位）。绝不虚构未验证的已完成或自动处理数量。
  - `InboxBriefingBar.tsx`：参数 `{ briefing: InboxBriefing; onSelectCase: (id: string) => void; onDismiss: () => void }`。仅在 `briefing.hasChanges` 为真时渲染单行可展开摘要条，展开最多展示 5 条新增任务加余量计数，支持点击直达对应任务与一键已读消隐。

## 验收与风险

W 在 `1360px` 与 `390px` 视口下基于隔离打包 `dist/cli.js serve` 验证且打开零模型调用：S7 覆盖定时/条件/修订早醒、延后区展示与侧栏角标一致且不压制人工告警；S8 覆盖打开抽屉零请求、显式提交携带范围发往 `analyzeInbox` 并渲染结构化分组且不修改任务；S10 覆盖首访与无变化不占位、新增时展示、点已读回到 `0px`。全部 CSS Module 必须满足 `--web-shell-font-scale` 排版合约。
