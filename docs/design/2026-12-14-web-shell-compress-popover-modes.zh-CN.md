# Web Shell 上下文用量浮层模式与压缩操作

[English](2026-12-14-web-shell-compress-popover-modes.md) | [简体中文](2026-12-14-web-shell-compress-popover-modes.zh-CN.md)

状态：已实现，2026-12-14。

## 1. 问题与基线行为

在 Web Shell 中，输入框上下文用量圆环（`data-web-shell-context-usage`）由 `ContextUsagePopover` 包裹。桌面端悬停 300ms 可预览用量卡片，但左键点击圆环会关闭卡片，并冒泡到宿主回调直接打开右侧详情面板。触屏设备（`pointerType === 'touch'`）忽略指针移动，点击圆环根本无法打开浮层，导致触屏用户永远无法从圆环进入手动压缩。

浮层的压缩区只有一个发送无参 `/compress` 的按钮。daemon 已经暴露 `/compress-fast`（不调用模型，快速清理旧工具输出）与 `/compress <保留说明>`（附带最多 2000 字符说明的摘要压缩），但 UI 都无法触达。`/compress` 斜杠命令也没有参数提示，用户直接键入时无法发现可选说明。点击圆环即“查看详情”是绕过浮层的宿主隐式回调，只想快速查看卡片的用户也缺少将其固定打开后继续互动的方式。

## 2. 目标与非目标

### 目标

- 统一桌面端与触屏端圆环点击行为：点击/轻触圆环切换固定打开（pinned）的上下文用量浮层，而不是立即打开详情面板或插入快照。
- 保留桌面端悬停预览：悬停 300ms 打开临时预览，指针与焦点离开 150ms 后关闭；悬停预览态下点击圆环应转为固定打开，而不是关闭。
- 固定状态下指针移开与失焦不自动关闭；点击外部区域、按 `Escape` 或再次点击圆环关闭。
- 将“查看详情”（`onOpenDetails`）与“查看快照”（`onShowSnapshot`）移入浮层作为次级按钮；点击后先关闭浮层再触发对应动作。当没有任何压缩控件或次级动作时，仍保留只读固定浮层作为兼容回退。
- 当 daemon 广播内置 `compress-fast` 命令且走 daemon 压缩路径时，展示次级“快速压缩”（`/compress-fast`）按钮，并附清晰说明：不调用模型，快速清理旧工具输出。
- 提供默认收起的“+ 添加保留说明（可选）”表单：展开时自动把浮层升级为固定态；提交时去除首尾空白并把内部换行压为空格后发送 `/compress <instructions>`；输入上限 2000 字符，接近上限（1600 起）显示 `n / 2000` 计数，达到 2000 时标红并显示上限提示；支持 `Enter` 提交、`Shift+Enter` 换行，严格处理 IME 组合态避免误提交；提交成功后清空并收起，失败/取消或提交期间继续编辑时保留已输入文字与展开表单，浮层被关闭时也保留草稿与展开态，且不吞掉外层输入框草稿。
- 保持键盘无障碍：`ArrowDown` / `Tab` 进入浮层动作，`Tab` / `Shift+Tab` 在浮层控件（含说明输入框）内循环，`Escape` 关闭并恢复焦点——但用于取消输入法候选词的 `Escape` 必须原样送达输入框——Shadow DOM portal 行为不变。
- 为内置 `/compress` 在五语种 Web Shell 目录中补齐多语言斜杠参数提示，并确认 `/compress-fast` 明确不带参数提示。
- 所有新增用户文案放入独立消息模块，接入 `en`、`zh-CN`、`zh-TW`、`ru`、`ar` 目录及 transcript 构建 stub 映射。

### 非目标

- 一次性压缩模型选择器：`compactionModel` 属于会话级配置，临时切换模型会破坏主模型 KV Cache 共享。
- 修改浮层外的压缩运行态 UI：`ContextCompressionFeedback`、`ContextUsagePanel`、`ComposerStatusStack` 由并行切片负责。本改动对 App/ChatPane 的修改仅限上下文用量接线（实时 transcript 读取器与提示门控）。
- 修改圆环 SVG 视觉动画（由并行切片负责）。
- 为压缩 hook 增加异常透传、具体禁用原因或取消控制（由并行切片负责）。
- 让 `/compress-fast` 接受保留说明；快速路径只清理旧工具输出，不调用模型。

## 3. 交互设计

### 3.1 打开态：悬停预览与固定打开

| 状态     | 进入方式                                        | 自动关闭                                      | 显式关闭                                 |
| -------- | ----------------------------------------------- | --------------------------------------------- | ---------------------------------------- |
| 关闭     | —                                               | —                                             | —                                        |
| 悬停预览 | 桌面端指针悬停 300ms 或键盘聚焦                 | 指针与焦点离开 150ms 后（固定态不启动定时器） | 点击圆环转为固定而非关闭；Escape 关闭    |
| 固定打开 | 点击/轻触圆环、悬停预览时点击圆环、展开保留说明 | 指针移开或失焦永不自动关闭                    | 再次点击圆环、外部指针/点击、Escape 关闭 |

锚点自身的点击处理器始终负责切换浮层。`ChatEditor` 以最小改动阻止圆环点击冒泡，使宿主回调不再抢先执行，同时不触碰圆环 SVG。Radix 的 pointer-down-outside 关闭会忽略锚点内部事件，因此点击圆环只通过显式切换关闭，不会出现先关闭又立刻重开的问题。

由于 Radix 会把外部指针关闭延后到对应的 click 事件，真实浏览器与单测中的圆环点击顺序保持确定。动作点击的焦点恢复改为在调用宿主动作前聚焦锚点，这样右侧面板记录的真实 opener 是圆环，之后关闭面板也能把焦点还给圆环。

本浮层第一次包含文本输入框，因此同样接入分支、git 模式与工作区浮层共用的 `usePreserveImeEscape(open)` 守卫。Radix 的关闭层只判断 `Escape` 而不检查 IME 状态，取消候选词的 `Escape` 否则会连同正在组合的文本一起卸载卡片，并吞掉原生的组合取消。该 hook 只对那个监听器掩码按键，并在事件到达聚焦输入框前还原，绝不调用 `preventDefault`。

保留说明草稿与展开标志存放在关闭卡片时仍然挂载的 `ContextUsagePopover` 中，以受控 props 传给 `ContextCompressionActions`。因此按 `Escape`、点击外部或再次点击圆环关闭卡片时，最多 2000 字符的已输入内容不会随内容卸载而丢失；重新打开会恢复展开的表单但不把焦点移进输入框，避免点击圆环或悬停预览抢走外层输入框的焦点。

圆环的禁用条件与浮层的已知用量谓词保持一致：推断为已知用量或已接入压缩控件时圆环保持可用，因此无需宿主回调也能打开只读或压缩浮层。键盘入口判断（`ArrowDown` / `Tab`）同时计入仍处于展开态的保留说明表单与仅含快照按钮的卡片，Tab 焦点循环也把可用输入框纳入列表。卡片关闭后提交才以成功结算时，仍会清理并收起由浮层持有的表单（草稿比较基于父组件当前状态），而只有在收起时焦点仍位于表单内才会把焦点还给保留说明切换按钮。

### 3.2 次级动作

- 新组件 `ContextCompressionActions` 负责渲染压缩按钮、快速压缩、可选保留说明表单，以及“查看详情”/“查看快照”次级按钮。
- 提供 `onOpenDetails` 时显示“查看详情”；提供 `onShowSnapshot` 时显示“查看快照”。`ChatEditor` 仅在没有详情面板的宿主上传递快照动作，保持原有的能力区分。
- 两个动作均在触发回调前关闭浮层。若既无压缩控件也无次级动作（例如显式观测到的 0 token 只读浮层），点击圆环仍会切换只读固定浮层。

### 3.3 触屏行为与热区

触屏轻触遵循同一套点击切换：首次轻触固定打开浮层，再次轻触关闭。触屏指针移动不会触发悬停预览。所有操作按钮（压缩、快速压缩、查看详情、查看快照、保留说明展开、提交）在 `@media (hover: none), (pointer: coarse)` 下应用 `min-height: 44px`，确保实际渲染盒满足 44px 触控目标。保留说明多行输入框本身已有 64px 最小高度与舒适内边距。

## 4. 压缩命令契约

`ContextCompressionControls` 保持向后兼容，同时新增可选能力：

- `canFastCompress?: boolean` — 当 daemon 广播内置 `compress-fast` 命令、宿主走 daemon `/compress` 路径（不是自定义 `backendCompressContext` 或 Managed 默认实现）且当前可压缩（不在压缩中）时为真。
- `supportsCustomInstructions?: boolean` — daemon `/compress` 路径为真；自定义 `backendCompressContext` 与 Managed 控件为 `false`/省略。
- `compress(options?: { mode?: 'summarize' | 'fast'; instructions?: string }): Promise<CompressOutcome | void>`（既有返回 `Promise<void>` 的实现保持兼容；daemon hook 返回结算结果，使保留说明表单能够区分成功与失败）：
  - 无参调用等价于 `{ mode: 'summarize' }`，以 `suppressInputHistory: true` 发送 `/compress`。
  - `mode: 'fast'` 以 `suppressInputHistory: true` 发送 `/compress-fast`；daemon 未广播该命令时为 no-op。
  - 摘要模式带非空 `instructions` 时，去除首尾空白并把内部换行压为空格，再以 `suppressInputHistory: true` 发送 `/compress <instructions>`。虽然 `parseSlashCommand` 与 `compressCommand` 当前支持多行参数，单行化仍可规避斜杠解析与框架层的边界差异。
  - Managed/自定义后端压缩忽略 instructions，也不会暴露 daemon 专属模式。
  - 快速压缩通过可选的 `getTranscriptBlocks` getter 检查新增 transcript 块；两个接线点都读取实时 transcript store（应用注册表用 `getLatestBlocks`，ChatPane 用 `readCurrentBlocks`），而不是节流的渲染快照。若快速命令后的末尾压缩元数据为 `noop`，hook 结算 `{ kind: 'noop' }`，不显示常规“压缩完成”状态，也不强制刷新用量；摘要压缩会忽略更早的快速 noop 块，快速压缩出现 `done` 块时按常规刷新用量。

保留说明输入对齐后端上限 `MAX_COMPRESS_INSTRUCTIONS_CHARS = 2000`（在消息模块导出、由操作组件再导出）：输入被截断到 2000 字符；从 1600 字符起显示 `n / 2000` 计数；达到 2000 时计数标红并显示可见上限提示，且提示中的阈值按配置的上限插值。

## 5. 斜杠补全参数提示

`localizeBuiltinDescriptions` 新增内置命令名到参数提示键的映射。内置 `/compress` 在英文下显示 `[focus instructions]`，并在 `zh-CN`、`zh-TW`、`ru`、`ar` 下显示对应本地化提示；由于 daemon 把无参数内置命令标为自动提交，同一映射也会清除 `autoSubmit`，让补全行显示参数提示并为输入参数留出空间。使用自定义 `backendCompressContext` 的宿主传入 `allowCompressInstructions: false`，在参数会被忽略的路径不显示提示也不改动自动提交。内置 `/compress-fast` 没有映射，因此不显示参数提示并保留自动提交。名为 `compress` 的自定义命令保持原样。

## 6. 国际化

新增文案放在 `packages/web-shell/client/components/composer/context-compression-modes-messages.ts`，配套 `.transcript-stub.ts` 为所有语种导出空目录。该模块展开接入五个 Web Shell 目录，并加入 `vite.lib.config.ts` 的 transcript 构建 stub 映射，避免导出的 transcript 携带仅交互界面使用的词典。`zh-TW` 条目不含简体专属字形。

## 7. 设计决策与依据

| 决策项                         | 选择                                                                | 依据                                                                                    |
| ------------------------------ | ------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| 分离悬停与固定状态             | 单个 `open` 状态加 `pinned` ref；只有显式关闭或外部关闭会清除固定态 | 保留既有悬停预览时序测试，同时让桌面与触屏点击固定行为确定。                            |
| 圆环点击不再调用宿主动作       | `ChatEditor` 只阻止冒泡，由浮层负责切换                             | 将改动控制在 +10 行预算内，并消除宿主详情跳过浮层的竞态。                               |
| 详情/快照作为浮层次级按钮      | `ContextCompressionActions` 渲染它们，并在派发前先关闭浮层          | 为触屏用户提供详情入口，并保留键盘焦点归还，无需圆环隐式动作。                          |
| 快速压缩按能力门控             | 仅当 daemon 在 daemon 路径广播内置 `compress-fast` 时展示           | 避免 Managed/自定义后端出现死按钮，同时兼容非 daemon 宿主。                             |
| 保留说明默认收起               | 主按钮一键仍发 `/compress`；展开才进入表单并固定浮层                | 默认零额外点击成本，同时避免打字时因指针移开丢失浮层。                                  |
| 保留说明单行化                 | 发送前 trim 并把 `\r?\n` 连续换行压为空格                           | 当前斜杠解析器虽支持多行参数，单行可规避 framing/解析边界并把命令压成单条提示。         |
| 快速压缩 transcript noop 识别  | `/compress-fast` 完成后检查可选实时 store block getter              | 避免与节流渲染快照竞态，防止快速 no-op 被展示成常规摘要压缩完成；无 blocks 时平滑回退。 |
| 独立消息模块与 transcript stub | composer 下新模块覆盖五语种并接入 vite stub 映射                    | 避免主目录膨胀并保持 transcript 包精简；一致性测试覆盖全部五语种。                      |

## 8. 下游消费方与边界

- `ContextUsagePopover` 消费新的 `ContextCompressionActions` 组件与 `onShowSnapshot` 回调；`ChatEditor` 提供不再冒泡宿主动作的圆环按钮以及快照/详情 props。
- `useContextUsageControls` 提供 `canFastCompress`、`supportsCustomInstructions` 与支持选项的 `compress`；应用注册表与 `ChatPane` 传入实时 transcript store 块读取器以识别 noop。Managed/自定义后端继续使用既有控件，新增字段均为可选所以无需改动。
- `localCommands` 在所有本地化命令列表处（AddMenu、斜杠菜单、Help 对话框）本地化 `/compress` 参数提示，并对自定义后端压缩宿主关闭该提示。
- 并行切片保持隔离：反馈渲染、右侧上下文面板、状态栈、圆环 SVG 动画与压缩错误/取消行为不在本切片修改。App 接线修改仅限传入 `getLatestBlocks` 以读取实时快速 noop，以及传入 `allowCompressInstructions` 对后端宿主关闭参数提示。

## 9. 验证与验收标准

- 单元测试覆盖：悬停预览与固定打开、悬停态点击升级为固定、触屏轻触开合、外部点击/Escape/二次点击关闭、详情与快照次级动作、只读回退、快速压缩能力门控与 `/compress-fast` 发送、实时 store noop 结算（含同 tick turn complete）、摘要压缩忽略快速 noop 块、`done` 块快速完成、保留说明展开固定/2000 字符上限与计数、IME/Shift+Enter/keyCode-229 守卫、成功后清空收起、提交期间编辑与失败/取消时保留文字和展开表单、重复提交的重入守卫与按钮点击提交路径、取消输入法候选词的 `Escape`（`isComposing` 与旧式 `keyCode` 229 两种形态）不关闭卡片、`Escape` 与外部点击关闭后保留草稿与展开态且重开不抢焦点、快速压缩 noop 判定的两处陈旧状态保护、后端宿主提示在选项层、pane 接线层与 App memo 接线的门控、App 层实时 transcript 的 noop 结算、圆环在推断已知用量/保留展开表单/仅快照卡片下的禁用与键盘入口门控、输入框参与 Tab 循环、关闭后重开悬停预览的 pinned 重置、卡片关闭后成功结算的清理且不抢焦点、hook 结算返回值断言、计数默认值与上限提示的上限插值、aria-controls/aria-describedby 接线，以及 `/compress` 斜杠参数提示且 `/compress-fast` 不新增提示。
- 五语种目录与 transcript stub 校验键集合一致、翻译完整、插值保留与繁体字形纯净。
- `ChatEditor.tsx` 净增保持在 +10 行预算内，本地通过 TypeScript 文件体积棘轮。
- Playwright E2E 更新覆盖圆环点击 → 浮层 → 详情/导航，既有悬停/键盘压缩流程适配新增的保留说明按钮参与 Tab 循环，斜杠提示渲染，并新增真实浏览器用例覆盖固定浮层、快速压缩、保留说明输入、从未固定悬停预览展开表单后经圆环开关见证固定、失败保留说明，以及移动端触控热区尺寸。
- 构建、类型检查、定向 ESLint、`i18n.test.ts`、`build-artifact.test.ts`、受影响单测与定向 Playwright E2E 全部通过。
