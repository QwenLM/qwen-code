# Web Shell 聊天状态密度与宽屏层级

[English](2027-01-01-web-shell-chat-status-density.md) | [简体中文](2027-01-01-web-shell-chat-status-density.zh-CN.md)

状态：已实现。

## 问题

长时间运行的 Web Shell 会话目前通过多个互相竞争的表面展示同一回合：时间线回合行、`StreamingStatus`、输入框状态栈、上下文压缩时间线消息以及授权卡片。模型路由和压缩事件也会以视觉重量较大的全宽时间线消息出现。在宽屏下，低优先级诊断信息看起来像主要对话内容，输入框被推向视口底部，用户很难一眼回答以下四个问题：

- 会话是否仍在运行？
- 当前回合正在做什么？
- 用户现在是否需要操作？
- 当前实际使用哪个模型？

本切片由一张会话截图触发：其中运行元数据重复显示，压缩事件体积过大，provider/channel 内部名称不透明，授权动作也在视觉上脱离了对应请求上下文。

## 当前状态

- `ChatSurface` 为主聊天和分栏聊天共同拥有决策卡片与输入框边界。
- 时间线通过 `LiveMessageList`/`MessageList` 渲染；`TurnExecution` 已经支持紧凑图标和 tooltip 回合摘要。
- `StreamingStatus` 是单行实时状态表面，并且已经处理压缩进度和作用域取消。
- `ComposerCompressionStrip` 是结算后的输入框反馈表面，必须保留上下文用量前后对比和重试结果。
- `SystemMessage` 将 `context_compression` 与 `model_switch_summary` 时间线块作为普通系统内容渲染，没有专门的紧凑事件展示。
- 当前模型通过现有模型标签和选择器链路提供给输入框，但内置聊天头部不显示当前模型。
- `ToolApproval` 已保留安全默认选择、焦点管理和选项排序。`ChatSurface` 将授权卡片渲染在输入框上方，而对应工具行仍留在时间线中。
- 消息列表和输入框已经使用独立的 flex 区域和容器查询。宽屏密度的主要问题是头部、状态栈、决策区和输入框的垂直预算，而不是时间线虚拟列表。

## 目标

1. 用一条紧凑的时间线回合摘要和一条可操作的输入框状态行表达活动回合；不要在多个主行中重复时长、工具计数或 token 估算。
2. 将压缩和模型路由事件渲染为低干扰的紧凑时间线事件，同时保留细节和现有交互路径。
3. 让活动授权明确说明当前等待的内容，并保持现有安全默认行为不变。
4. 在内置聊天头部显示当前模型，主会话与分栏会话分别使用自己的会话模型和已有模型标签/选择器路径。
5. 改善宽屏的垂直空间利用率，不改变时间线顺序、虚拟行归属或窄屏/移动端触控热区。
6. 保留全部 daemon、transcript、压缩控制器和授权协议契约。

## 非目标

- 不把授权移动到虚拟时间线中，也不改变授权语义。
- 不改变模型路由、provider 选择、压缩算法、斜杠命令解析或 daemon API。
- 不删除已结算的 `ComposerCompressionStrip` 或进行中的 `StreamingStatus` 压缩状态。
- 不重做上下文用量浮层、上下文面板或模型选择器内容。
- 不在每个页面常驻右侧状态栏。本切片中的宽屏状态区只在活动回合或阻塞状态下按需出现。
- 不改变 transcript 导出或只读 transcript 内容；交互渲染只调整现有的展示类。

## 设计

### P0：紧凑状态层级

#### 活动回合摘要

继续以 `TurnExecution` 作为工具统计来源，将桌面端回合行收敛为紧凑摘要，包含：

- 状态（`处理中`/`已处理`）；
- 一份时长；
- 紧凑工具图标与计数；
- token 估算只在现有详情/tooltip 路径显示。

当同一聊天区域内有实时回合摘要时，输入框状态行显示简短的运行提示。没有实时摘要时，输入框继续显示耗时，包括宿主关闭回合折叠或请求仍在处理但流式输出暂停的情况。每个分栏独立判断。取消操作的无障碍名称和键盘行为保持不变。

#### 压缩事件展示

压缩进行中只保留 `StreamingStatus`，结算后的输入框结果继续使用 `ComposerCompressionStrip`。为 `source === 'context_compression'` 的 `SystemMessage` 事件增加专用紧凑展示：

- 完成、无需压缩和进行中状态各占一行；
- 使用低视觉重量的状态图标和 muted 样式；
- 保留前后 token 数；
- 详情与警告可以在事件内部展开或换行，但不形成全宽章节分隔线；
- 不新增压缩请求或控制器状态。

不能删除现有输入框结果条，因为它是交互式重试/关闭/查看入口。

#### 模型路由事件展示

保留模型切换 transcript 记录以支持审计，但将其渲染为紧凑事件行而非主消息块。优先使用本地化事件标签和短模型名称。provider/channel 来源信息保留在标题或详情入口中，不再作为主视觉文本；不新增 transcript 记录。

#### 授权上下文

使用现有 `PermissionRequest` 字段，为共享授权卡片增加紧凑上下文头：

- 本地化的「需要授权」状态；
- 本地化工具/命令显示名称；
- 可用时显示现有命令或描述；
- 保留现有授权选项与安全默认值。

卡片仍位于 `ChatSurface` 决策区。相关时间线工具行继续通过现有 pending-approval 逻辑保持展开。这样无需把授权卡片移动到虚拟列表中，也能提供足够上下文。

如果请求没有可展示的命令或描述，保留现有无障碍说明并显示完整工具名。长标识符可以换行，方便用户区分前缀相同的操作。

### P1：头部和宽屏布局

#### 内置头部显示当前模型

在内置 `ChatContextHeader` 和分栏头部增加紧凑模型胶囊。能够安全复用时，使用现有本地化/显示标签和模型选择器触发路径。胶囊显示当前模型，长标签安全截断，并通过 tooltip/无障碍名称提供完整值。分栏必须使用自己的 `connection.currentModel`；主窗使用自己的当前连接模型。

本切片不扩展自定义头部 renderer，现有公共 API 保持稳定。

#### 按需活动状态区

当回合正在运行、等待授权/提问、重试、压缩或存在阻塞错误时，在宽屏下显示与聊天内容列对齐的小型元数据区域。只放置已有的紧凑状态：

- 当前状态和时长；
- 工具计数；
- 上下文用量摘要；
- 当前模型。

空闲时隐藏，不作为第二套操作来源。输入框和授权控件仍是唯一操作表面。如果现有布局无法在不影响分栏或右侧面板的情况下容纳状态栏，则退化为紧凑头部/状态带；验收关注信息层级，不强制某一种 DOM 拓扑。

#### 垂直预算

仅对宽屏桌面聊天壳收紧可避免的垂直留白：

- 压缩头部元数据高度；
- 没有阻塞卡片时，状态栈保持单行；
- 已结算压缩结果继续使用无外框单行；
- 输入框保留现有移动端/极简模式最小高度和触控热区；
- 时间线列表继续保持滚动和底部 inset 行为。

不需要修改 `MessageList` 虚拟列表或滚动跟随算法。

## 设计决策与理由

| 决策                                       | 理由                                                                                                 |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------- |
| 保留一套实时状态和一套已结算压缩结果       | 删除任意一套都会破坏取消或压缩完成反馈；通过降低时间线事件重量来消除重复，而不是删除状态。           |
| 保留 `ChatSurface` 中的授权卡片            | 移入虚拟行会带来焦点、滚动跟随、分栏和重挂载风险；在现有决策边界补充上下文即可低风险解决可见性问题。 |
| 复用 `TurnExecution` 和现有模型标签/选择器 | 仓库已有紧凑工具统计和模型选择行为；重新做一套会造成本地化和无障碍漂移。                             |
| 宽屏状态栏按活动状态出现                   | 常驻诊断会占用对话相同的垂直和视觉预算；仅活动时显示，空闲会话不会变成仪表盘。                       |
| provider/channel 来源作为次级信息          | 内部路由标识对调试有用，但不是用户主要关心的模型身份；应可发现而非主导聊天。                         |
| 不修改协议                                 | 所需状态已经存在于 connection、transcript、压缩控制器和 permission request 对象中。                  |

## 受影响文件

生产文件：

- `packages/web-shell/client/components/messages/SystemMessage.tsx` 与 `SystemMessage.module.css` 将事件改为左对齐紧凑行。用户可通过悬停、触摸或键盘查看完整通道名和精确 token 数。文档导出保留通道名，省略交互控件和图标。
- `packages/web-shell/client/utils/modelDisplay.ts`：新增 `compactModelLabel` 剥离前置 `[Provider]` 前缀。
- `packages/web-shell/client/components/messages/ToolApproval.tsx` 与 `ToolApproval.module.css`：授权卡片标题前缀本地化「待审批」状态并使用警示语义色。
- `packages/web-shell/client/components/MessageList.tsx` 标记实时回合摘要。`StreamingStatus.tsx` 与 `StreamingStatus.module.css` 根据此标记避免重复显示耗时，同时保留取消入口与 token 估算。
- `packages/web-shell/client/components/ChatModelLabel.tsx`、`ChatContextHeader.tsx`/CSS、`ChatPane.tsx`/CSS 与 `App.tsx`：在主聊天头部与分栏头部显示只读当前模型胶囊。分栏头部优先为分支和 PR 信息预留空间。

测试：

- `packages/web-shell/client/components/messages/SystemMessage.timeline-dividers.test.tsx`
- `packages/web-shell/client/components/ChatPane.split-header.test.tsx`
- `packages/web-shell/client/e2e/web-shell.mcp-approval.spec.ts`
- `packages/web-shell/client/e2e/web-shell.smoke.spec.ts`
- `packages/web-shell/client/e2e/web-shell.loading-phrases.spec.ts`
- 既有 `SystemMessage`、`ToolApproval`、`ChatContextHeader`、`TurnExecution`、`ComposerCompressionStrip` 及 Web Shell Chromium E2E 套件。

不修改 daemon/core 协议文件。

## 约束与风险

- 现有压缩可见性设计明确要求压缩期间使用 `StreamingStatus`，结算后使用 `ComposerCompressionStrip`；两个契约都必须保留。
- 头部模型展示不能引入第二套分叉的选择器实现，也不能在分栏中使用主会话模型。
- 授权文本可能包含工具提供的不可信内容；必须继续经过现有展示/本地化/清洗路径，不得当作 HTML 渲染。
- 宽屏 CSS 不能降低移动端触控热区或改变极简输入框上限。
- CSS 视觉变化难以用 jsdom 断言；使用 data 属性和无障碍标签断言状态契约，再用 Chromium 几何检查屏幕利用率。
- 现有自定义聊天头部扩展必须保持源码兼容。

## 验证计划

1. 在 `packages/web-shell` 内执行修改渲染路径的定向组件测试。
2. 从仓库根目录运行 `npm run build` 和 `npm run typecheck`，再根据现有脚本运行相关 E2E 构建/预览命令。
3. 在 1440px 和 1280px 宽度的桌面 Chromium 中验证：
   - 活动回合只保留一份可操作状态和一份紧凑回合摘要；
   - 压缩事件紧凑，不新增第二条进行中横幅；
   - 当前模型可见且长名称安全截断；
   - 授权卡片包含等待中的工具/命令上下文；
   - 输入框保持可见，没有多余的大块垂直留白。
4. 在 700px 和 390px 宽度验证无溢出、不丢失 44px 控件、不出现重复状态行。
5. 确认现有压缩、模型选择器、授权、回合头部和状态换行 E2E 套件仍然通过。
6. 读取完整 diff，并在报告完成前执行两轮开放式自审。

## 验收标准

- 活动回合不再暴露重复的主时长/工具计数行；保留一份紧凑回合摘要和一份可操作输入框状态。
- 压缩进行中只由 `StreamingStatus` 表示；结算后的输入框反馈仍可用；时间线压缩事件紧凑，不形成大型章节分隔区。
- 模型切换事件保留审计能力但视觉上降级为次级信息；内置头部显示当前模型，并提供安全截断和可访问的完整标签。
- 待处理授权卡片显示正在等待授权的工具/命令，并保持现有安全默认和选项语义。
- 宽屏桌面布局中时间线、状态、输入框和按需活动元数据保持对齐，不因不必要的空白把输入框推离主要工作区。
- 在 700px 和 390px 宽度下，内容不发生水平溢出，现有移动端触控热区契约保持不变。
- 不改变 daemon/core 协议行为、模型路由、压缩执行、授权策略或 transcript 顺序。

## 已决问题

- 内置聊天头部渲染只读 `ChatModelLabel` 模型胶囊；模型选择器入口仍唯一保留在输入框，不引入重复浮层锚点。
- 不新增独立宽屏右侧状态栏；通过头部模型胶囊、紧凑 `StreamingStatus` 与现有时间线回合摘要建立清晰层级，避免与右侧面板竞争。
