# Web Shell 数据分析合入后跟进

[English](web-shell-analysis-post-merge-followups.md) | [简体中文](web-shell-analysis-post-merge-followups.zh-CN.md)

## 问题与现状

A1–A12 数据分析切片已经合入 `main`。合入后的评审识别出若干边界明确的跟进项。当前实现已经能在回放期间保留结果架状态、同步时禁用 SQL 起草，并在编辑后的提示词中恢复表格预览；图表仍使用手写下载锚点，恢复预览的识别仍有两个较宽的匹配条件。剩余工作主要是测试覆盖、小范围重复计算优化，以及针对引用标记和闭合预览同一行后紧跟提问的收窄边界修复。

## 目标

- 避免结果架交互期间重复执行 `compareResults` 和重复分配 `pair` 字符串。
- 固化 transcript 回放同步期间不可使用 SQL 起草动作的契约。
- 让图表标签截断和多行折行测试真正覆盖对应分支。
- 图表 SVG 下载复用共享 Blob 下载 helper。
- 让一条代表性桌面 Line 图表下载浏览器用例进入 PR smoke 套件。
- 收窄恢复表格预览的识别，避免普通提问引用标记或 JSON 片段，或闭合预览同一行前后的文本被误删。

## 范围边界

包含：

- `ResultShelf` 的 pair memoization。
- `ResultComparison` 的比较结果 memoization。
- 定向单测和浏览器回归覆盖。
- `chart-image.ts` 复用下载 helper 与图表分支测试。
- 一条代表性桌面 Line 图表下载用例的 smoke 标记。
- `table-preview.ts` 收窄标记匹配并补恢复预览测试。
- 保留预览之前、之间和之后的文本，包括标注已失效的编辑后预览。

不包含：

- 新增 `ResultMeta` 组件。SQL 预览和结果卡的布局与语义上下文不同；当前没有缺陷，抽取会变成视觉重构。
- 通用 `acpDataResult` 缓存。transcript 组装过程中 tool 对象会被原地更新；身份缓存需要明确的文本/版本失效设计，并应先有 profiling 证据。
- 缩短或 hash 化 `stateKey`。完整结果值刻意用于在结果替换时失效重命名、固定、选择和比较状态；hash 冲突会带来正确性风险。
- 新 provider 接入、执行元信息，或 Managed 结果列表产品行为。
- 收窄带 banner 的畸形预览删除尾部闭合括号时的保守跳过跨度。当前保守跳过可避免部分预览数据泄漏回召回历史；修改需要单独隐私评审，留作后续跟进。

## 方案

### 结果架性能

根据两个选中结果的 `stateKey` 对 `pair` 做 memoization。以结果对象、键列选择和字段映射为依赖，对 `compareResults` 做 memoization。保留完整 `stateKey` 语义和现有状态清理行为。

### 回放契约覆盖

扩展 transcript viewport 回归测试：同步中的 viewport 不暴露 SQL 起草动作，但仍能查看同一结果；同步结束后动作恢复。测试应覆盖现有 `SqlDraftSession.Provider` 接线，不为了测试单独改变生产行为。

### 图表导出正确性与下载接线

`downloadChart` 调用 `triggerBlobDownload`，保留 `chart.svg` 文件名和 SVG MIME 类型。为图表图片增加超过横向标题限制的标签，以及需要多段 14 字符折行的标签测试；另加下载测试观察共享 helper 边界。

### Smoke 覆盖

给一条代表性桌面 Line 图表下载用例加上 `@smoke`，让 PR smoke 工作流执行图表下载行为。完整下载矩阵与报告预览/导出用例留在全量 E2E。所有用例保持离线和 mock-backed。

### 恢复预览标记边界

要求序列化表格预览标记包含结构化值前缀与结构性邻接字段（`"columns":[` 或 `"rows":[`），不再匹配普通文本中任意出现的 `"rowBasis":`。保留完整预览和现有 omitted-row fallback 的识别，并增加普通提问引用标记文字的测试。daemon/composer 的输入历史抑制门使用高召回的 `hasPossibleTablePreview`，而 `hasTablePreview` 保持严格用于跨度识别，使恢复预览内部的白空格编辑仍能抑制历史。在 `withoutRestoredSnapshots` 中改为从锚定预览标记扫描剩余全文，不再按行启发式判断：banner 预览用 `JSON.parse` 校验，失败时放宽删除其锚定段落（未闭合 banner 保留到文本末尾的保守跳过）；无 banner 的对象与片段只有在解析后的 JSON 含预览字段时才被接受，并以有界标记前瞻跳过合法的非预览跨度。从恢复注解/标签保留的已知序列化预览为解析器无法验证的编辑提供按行兜底，包括残留的预览后缀与缓存已空的重挂载草稿；没有缓存存活时高召回候选仍会进入结构校验。跨行跟踪 JSON 字符串、转义与括号深度，使样本值中的引号或括号无法提前结束预览；删除预览跨度及紧随预览的连续 `@` 提及，并保留预览之前、之间和之后的文本，使 JSON 片段、仅引用标记的散文、不配对括号和类 JSON 提问尾部都能保留。未闭合的非 banner 片段只删除其锚定段落；带 banner 的畸形预览仍保守跳过到文本末尾以保护隐私。仅一条桌面 Line 下载用例带 `@smoke`，完整下载矩阵与报告用例留在全量 E2E。

## 文件

- `packages/web-shell/client/components/messages/ResultShelf.tsx`
- `packages/web-shell/client/components/messages/ResultComparison.tsx`
- `packages/web-shell/client/components/DaemonTranscriptViewport.shelf.test.tsx`
- `packages/web-shell/client/components/table-analysis/chart-image.ts`
- `packages/web-shell/client/components/table-analysis/chart-image.test.ts`
- `packages/web-shell/client/e2e/web-shell.analysis-panel.spec.ts`
- `packages/web-shell/client/hooks/composer-submission.ts`
- `packages/web-shell/client/hooks/composer-submission.test.ts`
- `packages/web-shell/client/hooks/composer-preview-texts.ts`
- `packages/web-shell/client/hooks/composer-preview-texts.test.ts`
- `packages/web-shell/client/hooks/useComposerCore.ts`
- `packages/web-shell/client/hooks/useComposerCore.input-history-sync.dom.test.tsx`
- `packages/web-shell/client/utils/table-preview.ts`
- `packages/web-shell/client/utils/table-preview.test.ts`
- `packages/web-shell/client/daemon/session/actions.ts`
- `packages/web-shell/client/daemon/session/actions.table-history.test.ts`
- `docs/design/web-shell-analysis-post-merge-followups.md`
- `docs/design/web-shell-analysis-post-merge-followups.zh-CN.md`

## 约束与风险

- 结果数据不得进入 DOM 属性或持久化存储。
- 保持键盘、触屏、亮色/暗色、桌面和窄屏行为。
- `triggerBlobDownload` 会把锚点插入 `document.body`，并为嵌入宿主阻止事件冒泡；图表下载必须保留这些语义。
- `stateKey` 变化必须继续在结果 payload 被替换时清除旧比较映射。
- Smoke 测试不得依赖真实 daemon、模型或网络。

## 验证计划

- 运行结果架、比较、图表图片、table-preview、composer submission、table-history 策略和 transcript viewport 接线相关的定向 Vitest。
- 运行 `npm run typecheck`、`npm run build` 和 Web Shell 生产构建。
- 针对生产 preview 运行分析面板 smoke 用例和结果架 Chromium 回归。
- 对完整 diff（含双语设计文档和 E2E 计划）进行两轮开放式自审。

## 验收标准

1. `pair` 和 `compareResults` 已 memoization，比较输出与结果替换失效行为不变。
2. transcript 同步期间结果仍可查看，但不暴露 SQL 起草动作；回放完成后动作恢复。
3. 图表图片测试覆盖横向截断与多行标题，SVG 下载使用 `triggerBlobDownload`。
4. 一条代表性桌面 Line 图表下载用例在 `@smoke` 下通过；完整下载矩阵与报告用例留在全量 E2E 并离线通过。
5. 引用 `"rowBasis":`、`"rowBasis":"worksheet"` 或 `{"rows":[[1]]}` 等 JSON 片段的普通提问不会被当作恢复的表格预览，完整/编辑后预览（含无 banner、无起始括号片段与标记跨行形态）仍能识别；无 banner、无起始括号片段可在任意列剥离，未闭合的非 banner 片段只删除其锚定段落，带 banner 的畸形预览仍保守跳过。结构闭合预览之前、之间和之后的文本在恢复过滤后保留，包括含 `}}`、不配对括号、以引号/花括号/冒号或类 JSON 散文开头的尾部，以及样本值含引号或括号的编辑后预览；同一行多个预览会被一并清除。内部含白空格编辑且注解已为空的 banner-less 预览仍通过高召回 gate 抑制工作区/本地输入历史（包括重挂载后）；删除前缀后残留的已知预览后缀会从本地搜索与草稿保存两条历史路径中剥离。
6. 定向测试、类型检查、构建、Web Shell 生产构建和浏览器 smoke/回归检查均通过。

## 待决问题

- 如果 profiling 证明长会话中 `acpDataResult` 占用可测量时间，再设计以完整 wire text 或明确 transcript version 为 key 的有界缓存。
- 下一阶段产品工作需要另行决定是否提供通用执行元信息、provider-neutral 数据资产目录或 Managed 结果列表契约；本跟进不预设其中任何一项。
