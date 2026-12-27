# 以决策为首页的事件收件箱

[English](inbox-ux-wave1.md) | [简体中文](inbox-ux-wave1.zh-CN.md)

## 提案与范围

在 `0566c6e11e41` 上先打开原始事件。发现调度器后可在 Agent 内自动打开任务，但侧栏统计的是其他信号。直接展示待决策项，打开不触发分析。保留手动事件、设置、预览、Agent 和限定范围的批量操作。不新增执行权限、策略、模型调用或协议变更。参见[第一阶段](inbox-agent-phase1.zh-CN.md)。

## 组合契约

在 `packages/web-shell/client/components/event-inbox` 内使用 SDK 类型（下文 `Case` 指 `DaemonInboxCase`）。各切片独立维护对应测试和局部文案。集成分支合流后接入独立验证的组件，不交付占位实现。

- A（S1/S5）：`EventInboxPanel`、`InboxAgent`、`InboxScheduler` 及其样式。展示待我决策、处理中、已完成、全部事件。收起筛选与历史；区分无匹配与无任务。关闭、不支持或失败时保留原始入口。从待决策可达权限、提问、错误和 PR 告警。
- B（S2）：`inbox-case-groups.ts` 导出 `groupInboxCases(items: readonly Case[])` 返回 `{ key: string; items: Case[] }[]`。同一页签内按工作区和精确非空关联键分组，否则按工作区和任务 ID。每个身份保留最新修订。不从标题推断身份，不合并授权。
- C（S3）：`InboxDecisionCard` 参数 `{ detail: DaemonInboxCaseDetail; busy: boolean; onDecide: (choice: DaemonInboxCaseChoice['choice'], sessionId?: string) => void; settingsRevision?: number; unconfirmed?: boolean }`。展示理由、目标、预期结果与证据。仅当前有提案的待决策任务可操作；批准还要求设置修订已知且匹配、投递结果已确认。保留改派、拒绝、延后和取消。父组件保留修订与决策 ID 校验。
- D（S4）：`InboxCaseProgress` 参数 `{ item: Case; history?: DaemonInboxCaseDetail['history'] }`。区分提案、派发、运行、验证、完成。只展示有证据的处理者和时间；投递不确定时不提供重发。
- E（S6）：`use-inbox-decision-snapshot.ts` 导出 `useInboxDecisionSnapshot(client: DaemonClient, scope: string | undefined)` 返回待决策快照 `{ cases: readonly Case[]; available: boolean; reason?: 'off' | 'failed' | 'unsupported'; refresh: () => void; revalidate: () => void }`。按客户端和可信范围共享；undefined 禁用。`revalidate` 重校验已完成的空闲快照并复用进行中的游标翻页；打开工作台时重新校验。按游标翻页，部分页不能充当总数。集成时使用 B 统计展示数量。保留既有关注信号且只计一次；无法可靠关联的信号单列为可操作的人工关注区。不猜测身份扣减。范围变化时失效，写入后刷新。区分成功读取到的空列表与读取失败或调度关闭：失败时提供重试，切回待决策页签时重新校验失败快照，确认调度关闭时自动打开的工作台回到原始事件。
- F（S9）：`InboxCaseLayout` 参数 `{ list: ReactNode; detail?: ReactNode; onBack: () => void }`。按容器宽度分栏，窄屏详情视觉上替代列表，返回恢复滚动和焦点。无仅悬停可用操作。

## 验收与风险

V 覆盖 1360px 和 390px、500/1000/5000 条事件、身份冲突、过期写入、调度不可用与手动回退。同一快照下角标等于未筛选的待决策数，包含人工关注。一次批准只对应一个当前提案；冲突或投递不确定时不重发。检查无溢出、键盘返回、打开不发模型请求。合流打包后另用隔离 daemon 验证。仅有 PR 汇总数时提供标明含义的来源入口，不虚构单项任务。
