# Session Supervisor：Web Shell 界面设计

[English](session-supervisor-ui.md) | [简体中文](session-supervisor-ui.zh-CN.md)

## 问题与范围

会话总览中的状态筛选无法识别答复中正在等待人类拍板或提前停工的会话；同时，直接平铺完整路径、会话 ID、不透明版本和按类别拆散的列表，在 390px 窄屏上高度拥挤，也会把父子会话或同一 PR 下的关联工作拆开。

本设计覆盖建立在 [Session Supervisor 后端、协议与 SDK](session-supervisor.zh-CN.md) 之上的 Web Shell 前端交互：

- 集成进 `SessionOverviewPanel.tsx` 与 `OverviewSplitShell.tsx` 的标签页视图（不新增全局页面或常驻摘要条）
- 手动有界分诊工作台（`packages/web-shell/client/components/overview/SessionSupervisor.tsx`）
- 模型发现与本地偏好持久化（`packages/web-shell/client/components/overview/supervisor-model.ts`）
- 紧凑身份展示与关联结果归并（`packages/web-shell/client/components/overview/SupervisorIdentity.tsx`、`SupervisorResults.tsx`）
- 带可选本地模板的确认式人工跟进（`packages/web-shell/client/components/overview/SupervisorFollowUp.tsx`）
- 双语文案定义（`packages/web-shell/client/components/overview/overview-messages.ts`）

不在本设计范围内：自动推理、后台轮询、服务端持久化、自动重试，以及改动主输入框默认模型或目标会话权限。

## 总览标签页、工作区范围与模型选择

### 显式范围与快捷选择

- 在 `SessionOverviewPanel` 中新增主管分诊视图标签页，直接作用于表格分页前已加载的筛选结果卡片（每页 50 条的表格分页不得限制 100 条分诊轮次）。
- 必须显式选择一个可信普通工作区。排除独立会话与已移除的工作树，避免就地打开结果时触发恢复工作树。
- 提供快捷选择，按总览顺序从单一可信工作区已加载的可选卡片中替换选区，最多 100 条（最近 24 小时、空闲或任一绑定 PR 开放）。始终标明为已加载范围而非工作区总数；绝不自动翻页或自动推理。

### 模型发现与偏好持久化

- `supervisor-model.ts` 仅列出非运行时的工作区提供方模型，要求 `authType === 'openai'` 或 `authType === 'anthropic'`、具备显式环境变量键与端点主机，且 `registryRouteKey` 与偏好键一致。
- 使用 Supervisor 专属 `localStorage` 键保存手动选中的模型，按 daemon 源与基础路径、可信工作区 ID 及 `cwd` 隔离。作用域与选中的 `(registryRouteKey, modelId, endpointHost)` 均经 SHA-256 哈希，不存储 URL、凭据、标签或会话内容。
- 仅在手选时写入，清空时删除；存储异常时手选流程仍可正常使用。
- 每次工作区目录加载时，仅恢复与摘要匹配的唯一合格路由；若路由不可用或端点发生漂移，则保持留空并给出本地化重选提示，绝不静默回退。
- 切换模型通过既有重置路径清空结果与草稿。SDK 仅提供配置状态而不含渠道健康度，不主动探测或推断健康度。

## 有界轮次、局部失败与过期检测

- 仅在展示数据范围告知后由人工点击启动：启动时冻结所选会话 ID 与已观察到的卡片证据，通过 `DaemonClient.triageSessions` 按每批最多 24 条串行提交；单批（≤24 条）省略 `roundId`，多批时首批传 `roundId: 'new'` 并在后续批次原样回传服务端签发的 UUID。
- 批次进度与跟进投递回执分开展示。跨批保留已完成结果并在整轮范围内归并关联条目。
- 取消会中止当前在飞请求，并将未完成项与失败项分开显示。切换工作区、模型或范围（包括总览搜索筛选）时丢弃当前轮次并忽略迟到响应。
- 遇到 HTTP 429（`rateLimited`）时停止调度后续前端批次并保留已完成结果，不自动重试也不切换路由。
- 终态结论（`decision`、`followup`、`waiting`、`running`、`completed` 以及带 `insufficient`/`uncertain` 的 `unknown`）只计一次；仅允许对可重试诊断项（`rateLimited`、`timeout`、`unavailable`、`invalid`）手动重试，并按会话 ID 原地替换结果。
- 仅串行化分诊推理，不串行化跟进投递：重试互不相交的目标不得使在途确认复核失效；开启新轮次仍会作废旧凭证。
- 由于目录卡片不含可比较的转录版本，凡时间戳或活动状态相对提交时发生变化、或会话消失，一律标记为过期并保持过期直至重新分诊；过期条目隐藏旧理由且不具备跟进资格。

## 紧凑身份、关联归并与只读摘录

- `SupervisorIdentity.tsx` 展示足以区分的路径尾段与可读名称，依据会话身份而非列表顺序消歧同名会话；提供键盘与触摸可访问的展开控件以查看完整路径、会话 ID 与可用版本，确保 390px 窄屏无横向滚动。
- 在当前选中工作区内，`SupervisorResults.tsx` 仅对已选目标按父子关系或同一仓库的同一 PR 建立关联（取传递闭包，避免交叠关系与环导致重复行；缺失或非法的 PR 身份绝不仅凭编号建立关联）。
- 组间与组内均按类别优先级排序，`decision` 居首。每个成员保留状态、新鲜纯文本理由与右侧就地打开会话入口。
- 将独立的 `completed` 分组默认折叠收纳于 `<details data-supervisor-group="completed">` 中，高优先级关联组仍默认展开。当条目带有 `excerpted: true` 时，在展开内容中展示行内摘录提示并提供查看原会话入口；缺省该字段时沿用旧展示，且不代表跟进授权。
- `SupervisorResults.tsx` 将 `diagnostic` 诊断码翻译为本地化文案。归并分组仅用于展示，绝不是跟进收件人；仍以原有逐目标资格与确认为准。

## 确认式跟进与可选本地模板

- `SupervisorFollowUp.tsx` 默认不勾选。仅允许勾选当前工作区内会话唯一、未过期、带 `canFollowUp: true` 与不透明 `version` 的 `followup` 项；资格缺失时禁用发送。
- 预览目标标识、不透明版本，并明确提示目标会话保留原有工具权限、并非只读。证据只保留在结果区，绝不向草稿插入模型理由、证据或模型自由文本。
- 可选 P4 跟进模板：仅当恰好选中 1 个合格收件人且带有 `followUpIntent`（`clarify_blocker` | `check_delivery`）时，提供本地双语模板。采用必须由人工显式点击，且要求输入框完全为空（不含空白字符），采用本身不发送任何消息。多目标始终仅允许手写输入。
- 要求人工输入去掉首尾空白后 1–4,000 字符的纯文本，经单独确认后逐目标调用 `DaemonClient.followUpSession` 提交 `{ sessionId, version, prompt, confirmed: true }`。
- 取消或所选收件人身份、版本、理由、`followUpIntent` 变化时立即丢弃草稿并使预览失效；切换工作区重置全部草稿。
- 展示 `sent`、`stale`（含 HTTP 409）或不确定投递时的未知状态。挂载期间锁定已尝试过的 `(sessionId, version)` 组合，不自动重试（本地锁无法保证跨标签页或重新挂载去重，仍以服务端一次性消耗为准）。

## 验证与验收标准

- 组件单元测试（`packages/web-shell/client/components/overview/`）：
  - `SessionSupervisor.test.tsx`：零自动推理、显式工作区/模型/选区边界、49（`24/24/1`）与 100（`24/24/24/24/4`）多批轮次、取消、429 停调度、局部失败手动重试、切范围重置、过期检测以及跨批后首批目标确认。
  - `SessionSupervisor.model.test.tsx`：OpenAI 与 Anthropic 路由发现、SHA-256 偏好恢复、工作区/源作用域隔离、端点漂移留空与本地化提示、存储失败容错及切模型重置。
  - `SupervisorResults.test.tsx`：紧凑路径/名称消歧、身份展开、无跨仓误关联的父子与 PR 传递闭包归并、类别排序、默认折叠的 `<details data-supervisor-group="completed">`、行内摘录提示、诊断码翻译与过期理由隐藏。
  - `SupervisorFollowUp.test.tsx`：资格过滤、单收件人模板采用（空编辑器门控、采用不发送）、多收件人仅手写、目标/意图/工作区变更草稿失效、权限提示、精确载荷、混合 `sent`/`stale`/未知回执及挂载期版本锁。
- Playwright `@smoke` 浏览器端到端测试（`packages/web-shell/client/e2e/web-shell.session-supervisor*.spec.ts`）与独立打包 daemon 的桌面（1440×900）和移动端（390×844）可视化验收：无横向溢出、Anthropic 选模、快捷选择、分组结果含默认折叠已完成项与摘录提示、身份展开及确认式跟进预览。
