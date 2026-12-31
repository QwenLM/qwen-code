# Web Shell：统一 Managed 工具结果与产物内容层

[English](web-shell-managed-tool-result-content.md) | [简体中文](web-shell-managed-tool-result-content.zh-CN.md)

状态：已随本次改动实现（Managed/Daemon 右栏统一工程的 S6 切片）。验证结果记录在
PR 的 E2E 报告评论中。

## 问题陈述

Managed Web Shell 通过 `ManagedToolResultPanel` 渲染工具结果捕获的输出，而
Daemon Web Shell 通过轨迹检查器与回合调用面板共用的 `ToolCallDetail` 视图渲染
工具调用文本。两个内容层已经漂移：

- Managed 的获准预览与产物字节页渲染为自写的 `<pre>` 块。JSON 摘录得不到代码
  呈现，而同样的字节在 Daemon 工具结果里渲染为带高亮、可复制的代码块。
- Managed 内容完全没有复制交互；Daemon 轨迹检查器提供逐节复制，并带
  已复制/失败反馈。
- `ManagedToolResultPanel` 只有对话框形态。共享右栏容器（S1）无法在不嵌套
  第二层对话框（「双层面板」）的情况下内嵌 Managed 输出内容。

结果是两个界面体验不一致，且每个移动端、主题、i18n、无障碍问题都要修两遍。

## 现状

- `packages/web-shell/client/components/artifacts/tool-call-content.tsx`
  导出 `ToolCallDetail`：合法 JSON 经 `Markdown` 渲染为围栏代码块（Shiki
  高亮，带体积守卫与内置复制按钮），显式语言渲染为该语言的代码，其余保持
  纯文本 `<pre>`。文本经过 `capEscapedText`，它施加
  `sanitizeControlChars`（C0/C1 控制字节与 Unicode bidi 控制符）与长度上限
  （默认 `MAX_TOOL_PAYLOAD_LENGTH = 4000`）。
- `packages/web-shell/client/components/managed/ManagedToolResultPanel.tsx`
  在 `Dialog` 内渲染：执行/捕获/投递状态徽章、纯 `<pre>` 的获准预览、产物
  选择按钮，以及 `ManagedArtifactContent`——有界字节范围读取器（64 KiB
  分页、LRU 页缓存、UTF-8 边界预热），带上一页/下一页翻页、受
  `reader.canDownload` 门控的下载按钮，以及任何字节读取前的逐产物访问检查
  （`can_read_content`、`availability`、revision/sha256 匹配）。
  `ManagedArtifactContent` 同时被 `ManagedArtifactLibraryPage` 与
  `ManagedTaskPanel` 内嵌。
- Daemon 的 shell 流界面（`ShellToolOutput`）把原始 stdout 渲染为纯
  `<pre>`；只有结构化工具文本走 `ToolCallDetail`。

## 目标

1. 两个界面共用一个工具结果文本内容呈现层：Managed 复用现有 Daemon
   `ToolCallDetail` 视图，而不是自写预览渲染器。不复制 UI。
2. 在数据允许的范围内对齐交互：Managed 产物页获得复制与已复制/失败反馈，
   使用共享剪贴板工具与 Daemon 轨迹检查器相同的 i18n 键。
3. 提供可内嵌、无对话框的 `ManagedToolResultContent` 导出，让 S1 的共享
   容器无需嵌套对话框即可承载 Managed 输出内容；同时
   `ManagedToolResultPanel` 保持完全相同的 props 与对话框渲染结构以兼容。
4. 保留 Managed 全部受控读取与安全不变量：读取前访问检查、revision/sha256
   守卫、下载门控、中止与迟到响应丢弃、有界缓存、控制字符/bidi 净化。

## 范围边界

- 改动：`ManagedToolResultPanel.tsx` 及其同目录测试；新增不含 daemon 值导入的
  `tool-call-detail.tsx`；`tool-call-content.tsx` 仅移出视图并 re-export；
  `ManagedToolResultsTab.tsx`（S1 已落地的右栏标签）改为承载可内嵌内容，
  不再重复编排；两个 Playwright 用例与共享夹具模块；本双语设计文档。
- 行为不改动：Daemon 面板（`TrajectoryDetail`、`TurnCallsPanel`、
  `ToolGroup`、`ShellToolOutput`）、S1 容器文件（`App.tsx`、
  `ArtifactPanel.tsx`、`ManagedSessionsPage.tsx`、`ManagedRightPanel.tsx`、
  `RightPanelShell.tsx`）、Managed 数据适配器与 Java 客户端、i18n 文案目录
  （只复用现有键）。
- `ManagedArtifactLibraryPage` 与 `ManagedTaskPanel` 的导入与 props 不变；
  它们经由 `ManagedArtifactContent` 继承复制交互。
- 不模拟任何新的后端能力。Managed 没有的数据（例如逐调用计时）不造假补齐。

## 方案

### 可内嵌内容拆分

`ManagedToolResultContent`（新导出，同一文件）承载今天位于 `DialogContent`
内的全部状态、副作用与内容渲染：刷新操作、加载/错误状态、摘要徽章、预览、
产物选择按钮、游标翻页，以及选中的 `ManagedArtifactContent`。其 `onClose`
prop 为可选；仅在提供时渲染关闭按钮。

`ManagedToolResultPanel` 保持现有 props（`reader`、`sessionId`、`clientId`、
`itemId`、`onClose`），渲染相同的 `Dialog`、`DialogHeader` 与描述，把主体
委托给 `ManagedToolResultContent` 并转发 `onClose`。对话框渲染 DOM 不变，
现有消费方与测试继续工作。

### 共享右栏标签承载同一内容

S1（#20197）先落地：Managed「查看输出」现在打开共享右栏
（`ManagedRightPanel`，桌面停靠为 `aside`、移动为抽屉对话框），其 Outputs
标签即 `ManagedToolResultsTab`。该标签最初落地时重复了读取编排并渲染裸
`<pre>` 预览，统一预览因此到不了用户路径，可内嵌导出也没有生产消费方。
经维护者确认的集成期联合 delta 把该标签改为在原有带标签 section 内承载
`<ManagedToolResultContent>`，删除重复编排与标签本地错误映射。标签保持其
props 与 section 标签；对话框包装仍导出并有测试以兼容，但不再有生产调用点
——共享右栏即 Managed 输出界面。

### 预览走共享视图

获准预览在原有带标签的 section 内渲染为
`<ToolCallDetail text={result.preview.text} limit={NO_DETAIL_CAP} />`，保留
服务端裁剪提示。`NO_DETAIL_CAP` 为 `Number.MAX_SAFE_INTEGER`：摘录已由审批
流程在服务端限定，套用转录卡片上限会隐藏账号有权阅读的内容。JSON 摘录现在
与 Daemon 轨迹完全一致地渲染为带高亮、可复制的代码块；纯文本走同一个净化
`<pre>`，使用 Daemon 视图相同的 240px 有界滚动盒（替代旧的 160px 盒）。

### 字节页保留流视图，获得复制

产物页是 stdout/stderr 流的任意字节切片——页边界可能切开一个 JSON 文档，
对切片自动加围栏会歪曲其语义。Daemon 对原始流的处理同样是纯 `<pre>`。
因此有界的 `<pre data-managed-output-bytes>` 保留，仅在内容访问获准时显示
的操作行新增复制按钮：

- 复制的恰是当前显示的、已解码净化的页文本。
- 使用共享 `writeClipboardText` 工具（Clipboard API，非安全上下文回退到
  对话框感知的 `execCommand` 路径）。
- 成功时按钮在共享 `useCopiedFlash` 窗口内闪现已复制标签
  （`trajectory.inspector.copied`），并替换一个常驻 `role="status"` 区域
  的文本；失败把同一区域替换为 `trajectory.inspector.copyFailed`。实时
  区域只播报内容变化、不播报带文本的插入，因此区域常驻——与 Daemon
  轨迹检查器同键同模式。开始新的复制会立即清除上一次反馈，镜像
  `download()`。
- 按钮以 `trajectory.detail.copySection` 加流角色（「Copy stdout」）作为
  可访问名称与 title，与同一对话框内预览代码块的「Copy」区分，让辅助
  技术能分辨两个复制目标。
- 每次复制调用与产物/页变化时递增的版本计数器丢弃迟到的剪贴板落定（无论
  成功或拒绝），使同页较新的复制作废较旧的在途尝试（其迟到拒绝不会覆盖较新
  的成功），镜像检查器的 `copyVersion` 守卫。卸载无需递增：React 忽略已卸载
  组件的状态更新，迟到落定无处上屏。
- 加载中、尚无已加载页（字节读取失败时错误已上屏且 Copy 失效）与空
  （0 字节）产物时禁用；`can_read_content` 为 false 或产物不可用时
  从不渲染。

## 设计决策与理由

- **复用而非复制。** `ToolCallDetail` 以导入方式复用，不复制。它位于不含
  daemon 值导入的 `tool-call-detail.tsx`，由 `tool-call-content.tsx`
  re-export 供 Daemon 面板使用：chat-core/managed-host 边界守卫禁止
  `managed-host.tsx` 传递性值导入 `@qwen-code/sdk/daemon`，而
  `tool-call-content.tsx` 自身含一条（`isShellResultDisplay`）。移动视图
  而非复制，保持单一实现且 Daemon 行为不变。
- **获准预览不设上限。** 4000 字符上限是转录卡片的渲染预算，不是读取限制。
  Managed 预览是获准摘录，账号有权阅读其全文；客户端截断会静默隐藏获准
  内容。
- **字节页不做 JSON 自动围栏。** 64 KiB 切片不是逻辑 JSON 值；加围栏还会
  让每次翻页对最多 64 KiB 文本跑 Shiki。纯 pre 与 Daemon shell 流处理一致，
  并保持字节页契约（`data-managed-output-bytes` 文本等于解码页）不变。
- **复制即所见。** 复制的是净化后的显示文本，与轨迹检查器同一原则
  （「在渲染器之外裁剪，让 Copy 拿到的恰是显示的」）。
- **可选 `onClose` 而非独立 chrome 组件。** S1 容器自带标题/关闭；内容保留
  刷新操作，因为它是数据交互而非对话框 chrome。

## 约束与安全不变量（不变）

- `ownsContent` 门控：过期 owner 的响应绝不上屏。
- 任何 `readRange` 前的逐产物 `getArtifact` 访问检查
  （`can_read_content`、`availability === 'available'`）与 revision/sha256
  匹配（412）。
- 下载仅在访问获准且 `reader.canDownload` 时提供；卸载时中止；sink 失败
  上屏。
- 会话/provider 变化中止在途读取并丢弃迟到响应；LRU 页缓存保持有界
  （`MAX_CACHE_BYTES`）并做 UTF-8 边界预热。
- 控制字符与 bidi 净化作用于每个渲染文本面（预览经 `capEscapedText`，
  字节页经现有 `sanitizeControlChars` memo）。

## 风险

- 预览滚动盒从 160px 增至共享的 240px；视觉变化是有意的统一，由截图覆盖。
- 围栏预览懒加载 Shiki 语法；Markdown 组件现有的体积守卫与纯文本回退
  原样适用。
- 复制按钮出现在所有内嵌 `ManagedArtifactContent` 的界面（产物库页、任务
  面板）；这是预期的一致交互。

## 验证计划

- 单测（jsdom，同目录）：现有 `ManagedToolResultPanel` 安全、翻页、缓存、
  中止测试不改断言全绿；新增用例覆盖可内嵌内容（无 dialog role、可选
  关闭）、预览与 `ToolCallDetail` 的 parity（JSON 与纯文本渲染结构一致）、
  超过 4000 字符的不截断契约、净化、复制成功/失败/门控/重置、翻页后
  Copy 标签复原、产物页净化同时作用于显示与剪贴板，以及字节读取失败后
  Copy 保持失效。评审跟进补充：服务端截断提示断言、同一常驻状态区域
  播报两种结果、按流命名的可访问名称、迟到拒绝丢弃、闪现窗口后标签
  复原（fake timers）、复制开始时清除陈旧反馈。集成跟进补充：
  `ManagedToolResultsTab` 用例断言 JSON 预览经共享详情视图渲染（裸 pre
  回退无法满足），tab/右栏/页面套件在标签承载可内嵌内容后仍全绿。
- E2E（Playwright，真实 Chromium）：`managed-tool-content.spec.ts` 按现有
  `managed-usability.spec.ts` 的路由模式在网络层 mock Managed API，并带
  `@smoke` 标签使 PR smoke 分片执行它；转录 → 「查看输出」→ 共享右栏
  （1280px 停靠 `aside[aria-label="Right panel"]`、390px 抽屉对话框），
  加拒绝访问臂；夹具 mock S1 的 `tasks/query` 与 `tasks/get`；截图落在
  Playwright 每用例输出目录（`test.info().outputPath`，工作流会上传），
  干净检出即可通过。
- 真实线路 E2E：`managed-tool-content-real-backend.spec.ts` 用真实本地
  `node:http` 服务提供 Managed API（socket 上真实的 Range、ETag 与
  If-Match 处理，无路由 mock），在真实浏览器驱动同一用户路径，证明
  路由 mock 所编码的传输假设成立。两个 spec 经
  `e2e/utils/managed-tool-content-fixtures.ts` 共享保存接缝、已保存字节
  读回与打开面板助手；真实线路 spec 保留自己的 Range 响应器与剪贴板
  写入间谍，它们的存在意义就是独立建模与观察传输层。
- `npm run build`、`npm run typecheck`、`npm run bundle`、聚焦单测与新增
  用例，均在 Node 22（`.nvmrc`）下运行。

## 验收标准

1. `ManagedToolResultPanel` 渲染与之前相同的对话框 DOM；全部既有测试不改
   断言通过。
2. `ManagedToolResultContent` 可独立渲染，无对话框；省略 `onClose` 时无
   关闭按钮。
3. JSON 获准预览经与 Daemon 视图相同的 `ToolCallDetail` 结构完整渲染
   （无 4000 字符截断）、已净化。
4. 产物页仅在内容访问获准时提供复制；复制按钮带按流命名的可访问名称，
   与预览复制区分；已复制/失败反馈用共享键替换同一常驻状态区域，已复制
   标签在闪现窗口后复原；页变化后的迟到落定（成功或拒绝）被丢弃；尚无
   已加载页时 Copy 失效。
5. Daemon 行为不变、不修改 i18n 文案目录；`tool-call-content.tsx` 仅
   re-export 移出的视图，managed-host 边界守卫保持绿。S1 容器文件
   （`App.tsx`、`ArtifactPanel.tsx`、`ManagedSessionsPage.tsx`、
   `ManagedRightPanel.tsx`、`RightPanelShell.tsx`）不触碰。
6. S1 已落地的 `ManagedToolResultsTab` 承载 `ManagedToolResultContent`
   （维护者确认的集成期联合 delta）：统一预览经共享右栏到达 Managed 用户
   路径，标签保持 props 与 section 标签，其既有测试保持绿。

## 开放问题

- 时序已定：S1（#20197）先于 S6 落地并自接 `ManagedToolResultsTab`；S6 现把
  可内嵌内容承载进该标签（上述集成 delta）。对话框包装仍导出并有测试以兼容，
  但无生产调用点；共享右栏即 Managed 输出界面。
