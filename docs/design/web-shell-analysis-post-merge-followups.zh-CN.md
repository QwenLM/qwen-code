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

daemon 和输入框使用 `hasPossibleTablePreview` 阻止原始提示词直接写入历史。扫描候选预览时允许 JSON 分隔符前后存在空白。只有解析后确认的预览记录或具有足够结构特征的畸形片段才会被移除，因此引用 `"rowBasis":` 或简单 JSON 示例的提问得以保留。扫描器限制标记前瞻范围，并跨行跟踪字符串、转义和大括号深度。

daemon 和输入框也会识别被换行拆开的键名，以及独占一行且以样本行、数组及预览对象的闭合符号结尾的 `values` 残片。历史保留行内示例和普通 JSON 对象的续行字段。若该行与前后正文均有空行分隔，且未匹配已知样本，就按示例保留。其他独行残片仍会被过滤。两种情况下 daemon 都会阻止原始提示词写入历史。

从预览完整时开始，草稿记录匹配的 `values` 数组或闭合符号上方残留的带引号单元格的序号。新增元数据不含单元格文本。匹配时保留字符串内部的空白。重新挂载后，输入框从草稿正文恢复匹配关系，即使在两次编辑之间重新挂载，或在移动端将行内标签移到顶部，也能恢复。若提升行内引用改写了草稿正文，则按缩短后的文本重新映射这些序号，只保留仍然存在的样本。如果既没有匹配项也没有已保存的序号，粘贴在两个段落之间的样本与示例无法区分。仅有预览缓存时，不对无关文本执行结构解析。切换会话会清空缓存，当前草稿首次分配会话时则保留缓存。

输入框使用原始序列化内容定位编辑后的预览。插入或删除单个字符，或替换预览内部的单个字符时，至少有一半内容保持不变。匹配这一半只能定位候选位置，输入框还会核对编辑点两侧的全部预览内容才移除该范围。仅有共同子串不会导致整行正文被删。若某行与已记住的预览后缀或去掉标头后的预览前缀完全匹配，且长度至少为 24 个字符，则从草稿历史中过滤该行。所有重叠范围在原文中合并。

如果删除前缀后样本仍与 `omitted` 字段相连，即使重新挂载后缓存已清空，也能通过闭合括号识别残留的样本行。首行完整时，从该行对象的开头删除。若只剩部分单元格，则从残留样本的首行开始删除。即使没有空行分隔，也保留上一行的提问。过滤器只沿符合 JSON 语法的相邻行回溯数组，遇到空行或普通文字就停止，包括以数字、逗号或左方括号结尾的提问。

完整 JSON 对象仅有行列数不足以认定为预览；键名被改写但保留样本行数组的对象仍可识别为预览记录。格式有误但结构闭合的记录只删除至闭合处，保留后面的提问。对末尾 `omitted` 残片中受损的前导键名进行修复，或在受损引号、折行之后找到有界的末尾终止结构，可进一步收窄删除范围，再走兜底逻辑。过滤紧随预览的同行连续 `@` 引用。后续每行仅过滤独占一行且无缩进的单个引用，保留装饰器和含多个词的行。未闭合且无标头的片段仅删除其所在段落。重新挂载后，受损的引号可能让扫描器漏掉实际闭合的括号，此时通过 JSON 解析确认样本部分或末尾元数据，再采用该边界。如果带标头的预览既没有可核对的原文，也没有可确认的闭合结构，则跳过至文本末尾，避免样本值进入历史。本地召回和工作区草稿保存使用相同的过滤逻辑。实际提交内容保持不变。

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
- `packages/web-shell/client/hooks/composer-draft-storage.ts`
- `packages/web-shell/client/hooks/composer-draft-storage.test.ts`
- `packages/web-shell/client/hooks/composer-draft-session.ts`
- `packages/web-shell/client/utils/composerTag.ts`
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
5. 引用 `"rowBasis":`、`"rowBasis":"worksheet"` 或 `{"rows":[[1]]}` 等 JSON 片段的普通提问不会被当作恢复的表格预览，完整/编辑后预览（含无 banner、无起始括号片段与标记跨行形态）仍能识别；无 banner、无起始括号片段可在任意列剥离，未闭合的非 banner 片段只删除其锚定段落，带 banner 的畸形预览仍保守跳过。结构闭合预览之前、之间和之后的文本在恢复过滤后保留，包括含 `}}`、不配对括号、以引号/花括号/冒号或类 JSON 散文开头的尾部，以及样本值含引号或括号的编辑后预览；同一行多个预览会被一并清除。重新挂载后，即使 JSON 分隔符前后有空白或前缀已删除至样本行或单元格值，本地召回和草稿保存历史也只保留提问。在 `values` 或 `omitted` 之前换行时同样保留提问。提交时发送完整的编辑后提示词。
6. 保留闭合符号上方带引号的提问、段落间独立的 values 示例、带缩进的装饰器和包含行列数的示例。重新打开草稿前后都要过滤同一份草稿中匹配的样本。
7. 已记住的预览在任意位置删除一个字符或插入换行后，后续问题保留，样本无残留。单元格中多出的引号不会导致重新挂载后丢失提问。在样本行数组后截断且字段间带空格的预览保留两侧正文。仅与已记住的预览共享子串的无关草稿保持原样。
8. 定向测试、类型检查、构建、Web Shell 生产构建和浏览器 smoke/回归检查均通过。

## 待决问题

- 如果 profiling 证明长会话中 `acpDataResult` 占用可测量时间，再设计以完整 wire text 或明确 transcript version 为 key 的有界缓存。
- 下一阶段产品工作需要另行决定是否提供通用执行元信息、provider-neutral 数据资产目录或 Managed 结果列表契约；本跟进不预设其中任何一项。
