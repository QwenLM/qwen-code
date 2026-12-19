# Web Shell 父会话消息标识

[English](web-shell-parent-message-marker.md) | [简体中文](web-shell-parent-message-marker.zh-CN.md)

状态：已随本次改动实现（本地验证；尚未发布）。

## 问题陈述

子会话会收到两类发送者的 prompt：派发它的父会话（agent 通过
`create_sub_session` 自动派发，或真人通过 `/send` 转发），以及直接在子会话
输入框里打字的真人。在 Web Shell 转录里，两者都渲染成完全相同的右对齐用户
气泡，读者无法在不打开父会话的情况下区分「编排指令」和「人工介入」。

wire 上其实已经带了发送者：prompt `_meta` 的 `inputAnnotations` 里有一条
`type: "source"` 记录，归一化为 `sourceAnnotation` 后由 `UserMessage` 渲染成
一行小字 `sentFrom`。但有三个缺口让这行字在实际中不可用：

1. **发送者标题永远缺失。** 对一个真实工作区全部会话转录的扫描发现 172 条
   `type: "source"` 标注中带 `title` 的为 0 条。`create-sub-session.ts` 从
   `bridge.getSessionSummary(sessionId).displayName` 读标题，但 bridge 从不
   为自动命名的会话填充 `entry.displayName`：
   - `initializeSessionTitle` 通过子进程持久化标题并发布
     `session_metadata_updated`，却从不写 `entry.displayName`。
   - 子进程的 `qwen/notify/session/title-update` 通知被转广播为
     `session_metadata_updated`，同样不更新 `entry.displayName`。
   - 会话恢复（restore）也从不把持久化标题回填到 `entry.displayName`，
     重启也找不回来。

   只有手工重命名和子会话创建（都走 `updateSessionMetadata`）会设置该字段。
   因此每条 `sentFrom` 都退化成「来自 `<workspace>` · 未命名会话」。

2. **没有视觉区分。** `sentFrom` 只是气泡上方一行 12px 灰色小字，气泡本体与
   本地输入的消息完全相同。定时任务和自动触发已有独立卡片样式，跨会话 prompt
   没有。
3. **没有父会话语义、不能跳转、不区分发送者类型。** 这行字不说明发送者是不是
   当前会话的父会话，不能点击打开对方，也无法区分 agent 自动派发与真人 `/send`。

## 目标

- P0：在源头（bridge）修好发送者标题；对已落盘、无标题的历史标注提供前端兜底。
- P1：给跨会话 prompt 独立而克制的视觉处理；显式标注父会话；来源行可点击打开
  发送者会话。
- P2：在 source 标注上携带发送者类型（`agent` / `user`），真人转发时显示徽章。

## 非目标

- 不改消息排序、编辑、删除、重试行为。
- 不新增面板类型：打开对方复用现有 session 面板。
- 不回填历史转录；由前端兜底覆盖。
- `sentTo` 行除共享标题兜底外不做其他改动。

## 分层改动方案

### Bridge（`packages/acp-bridge`）

- `SessionEntry` 新增 `displayNameSource?: 'auto' | 'manual'`。
- `initializeSessionTitle` 同步写入 `entry.displayName` 与 `displayNameSource`
  （与 `updateSessionMetadata` 对齐），在子进程拒绝持久化
  （`persisted !== true` 或抛错）时回滚该乐观值，且仅当 entry 仍持有该 auto
  标题时才发布元数据事件——持久化期间落地的手工重命名或子进程标题更新优先。
- `updateSessionMetadata` 仅在名称确实变化时记录 `displayNameSource`；同名
  PATCH 是空操作，不会产生未持久化的来源翻转。
- `qwen/notify/session/title-update` 处理器把子进程标题应用到
  `entry.displayName`，但后台 `auto` 标题永不覆盖 `manual` 标题。进程内显式
  `/rename` 与 `/rename --auto` 在通知上携带 `explicitRename: true`，因此其
  `auto` 来源标题仍会覆盖当前手工名称。
- 会话恢复在 entry 无名时通过 `SessionService.getSessionTitleInfo(sessionId)`
  回填 `entry.displayName`/`displayNameSource`，使恢复后的会话摘要报告其
  持久化标题。

### 启动器（`packages/cli/src/serve`）

- `SubSessionPromptSource` 新增 `origin?: 'agent' | 'user'`；`promptSource()`
  接收本次派发的 `byPerson` 标志并据此打上 `origin`。本地与跨工作区两条派发
  路径都传入。
- daemon-link 派发的 `origin` 恒为 `'agent'`：直接发送者是远端 daemon，而非
  本地真人。路由本就拒绝远端声称 `byPerson`（该标志授予的审批特权不得跨越
  链接），`origin` 遵循同一边界。

### 协议（`packages/sdk-protocol`）

- `DaemonInputSourceAnnotation` 新增 `origin?: 'agent' | 'user'`。
- `extractUpdateMeta` 仅在 `origin` 为两个已知值之一时将其复制到归一化后的
  `sourceAnnotation`。

### Web Shell（`packages/web-shell/client`）

- 新增 `MessageSenderContext`，提供当前会话的 `parentSessionId`（实时摘要，
  缺失或过期时像头部父会话链接一样回退到目录 peek）、观察者的
  `workspaceCwd`、宿主注入的 `resolveSenderTitle` 查找、可选
  `onOpenSession` 回调，以及宿主传入的目录 revision——目录 hydrate 或发送者
  重命名后使解析器失效重算。`App` 在主消息列表外提供、`ChatPane` 在其
  surface 外提供（分屏与内嵌面板），打开回调由 `App` 经 `SplitView` 传入。
  目录查找作为 `peekSenderTitle` 由这些宿主注入，使导入该上下文不会把会话
  目录拖进只读转录包。
- `UserMessage` 的发送者标题解析顺序：标注 `title` → 宿主
  `resolveSenderTitle`（底层为目录的 `peekSessionCatalogSummary`）→ 短
  session id。`sentFrom`/`sentTo` 不再使用「未命名会话」兜底。
- 发送者是当前会话的父会话时，使用专门的父会话文案（仅当对方在另一工作区时
  带工作区前缀）；其他发送者沿用现有 `user.sentFrom` 措辞并配解析后的标题。
- `sentFrom` 行渲染为带血缘图标的 pill；`sentTo` 行保持纯文本，仅共享解析后
  标题的兜底。宿主提供 `onOpenSession` 且其工作区门禁接受该发送者时，
  `sentFrom` pill 是按钮，通过现有 session 面板打开对方会话。门禁用与头部
  父会话链接相同的 `resolveSessionPrWorkspaceScope` /
  `canOpenParentWorkspace` 判定（不走 `repliedHere` 旁路），因此不受信任的
  工作区、被锁定挡住的工作区，以及目录里不存在的 daemon-link 远端路径都会
  保持静态标签，而不是打开一个错误的本地会话。门禁还会收到宿主解析好的父
  会话血缘（实时摘要缺失时回退到目录快照），因此在实时摘要尚未加载或已过期
  期间，daemon-link 调用者路径碰撞守卫依然生效。当实时摘要与目录缓存都尚未
  解析出观察者自身的血缘时，门禁 fail-closed，pill 保持静态，直到任一者解析；
  目录里解析出无父会话的根会话同样算作已解析。宿主传入的 opener（拆分视图
  各面板共享的 App opener）会在面板内按观察者自身的血缘再复检，因此即使该
  opener 是按另一会话构建的，面板里的 daemon-link 调用者与冷启动未解析血缘
  仍保持静态。
- 带 `sentFrom` 的气泡获得描边 + 浅底色处理（`forwardedBubble`），与本地输入
  消息和定时任务卡片都区分开。
- `origin === 'user'` 时在 pill 上追加「真人转发」徽章。
- 新增文案键覆盖 EN、zh-CN、zh-TW、ru、ar；现有 `user.sentFrom` 缺失的
  zh-TW/ar 条目在同一改动中补齐。

## 设计决策与理由

- **在源头修标题，而不只在 UI。** bridge 摘要被启动器、SDK、目录共同消费；
  修好 `entry.displayName` 一处修复全部，UI 兜底只覆盖显示。
- **内存中保持 manual 优先于 auto。** 持久化路径本就拒绝覆盖手工标题；内存
  字段现在遵循同一规则，迟到的后台 auto 通知不会让重命名回退。显式
  `/rename` 或 `/rename --auto` 由子进程打标，仍可覆盖手工命名的会话，守卫
  不会吞掉用户操作。
- **`origin` 可选且增量。** 旧 daemon、旧转录、旧对端都省略它；消费方把缺失
  当「未知」，不渲染徽章。无需提升 wire 版本。
- **来源 pill 在头部工作区门禁后复用 session 面板。** `openSessionPanel` 执行
  工作区锁定检查；发送者门禁补上与头部父会话入口相同的信任/范围判定，使外部
  或远端发送者不会加载错误 daemon 的会话。pill 不传 `repliedHere`，与头部
  父会话入口语义一致，而非子会话回报的快捷方式。
- **目录 peek 留在宿主侧。** `peekSessionCatalogSummary` 是同步缓存读取，
  会话树渲染期已在用；宿主把它作为 `peekSenderTitle` 注入，上下文暴露
  `resolveSenderTitle` 闭包。把目录导入留在转录可达模块之外，避免该 store
  被拖进导出 HTML 渲染器（此前会多出约 34 KB）；本标识在该渲染器自身的足迹
  约 2.2 KB，已在导出预算中重新跟踪。

## 受影响文件

- `packages/acp-bridge/src/session-control-plane.ts`、`bridgeClient.ts`、
  `session-title-hydration.ts`（+测试）
- `packages/cli/src/serve/create-sub-session.ts`、`routes/daemon-link.ts`（+测试）
- `packages/sdk-protocol/src/ui/types.ts`、`ui/normalizer.ts`（+测试）
- `packages/web-shell/client/messageSenderContext.tsx`（新增）/ `.test.tsx`（新增）、
  `senderNavigation.ts`（新增）、`useSenderCatalogRevision.ts`（新增）、
  `components/sidebar/parent-workspace-gate.ts`（新增）、
  `components/messages/UserMessage.tsx` / `.module.css` / `.test.tsx`、
  `App.tsx`、`components/ChatPane.tsx`、`components/SplitView.tsx`、
  `i18n.tsx`、`i18n-zh-cn.ts`、`i18n-zh-tw.ts`、`i18n-ru-part6.ts`、`i18n-ar.ts`、
  `i18n.sender-marker.test.ts`（新增）、`UserMessage.sender-marker.test.tsx`（新增）、
  `e2e/web-shell.parent-message-marker.spec.ts`（新增）
- `packages/web-templates/src/export-html/build.mjs`（为约 2.2 KB 的发送者标识
  刻意重新跟踪导出预算）

## 约束与风险

- 恢复回填通过 `SessionService` 读标题（转录尾部 + sidecar）。每次恢复只跑
  一次，且做了包裹：读取失败只让 entry 保持无名，不会让恢复失败。
- `displayNameSource` 仅存内存；重启后从持久化的标题来源重新推导。
- 来源 pill 仅在宿主提供 `onOpenSession` 且发送者工作区通过头部父会话链接的
  范围/信任门禁时是按钮；没有该回调的内嵌表面（如事件收件箱侧栏）、不受信任
  或被锁定挡住的工作区、daemon-link 远端路径，以及尚未解析出观察者血缘的
  情形都渲染静态 pill。这是刻意的范围边界。
- 目录反查依赖发送者在已加载的目录页内；不在时用短 id 兜底，不发额外请求。
  宿主向上下文传入目录 revision，使首帧只渲染短 id 的 pill 在目录 hydrate 或
  发送者重命名后重新解析。

## 验证计划

- 单元测试：bridge 标题初始化/优先级/恢复回填；启动器 `origin` 打标（本地、
  跨工作区、daemon-link）；normalizer `origin` 提取与未知值拒绝；`UserMessage`
  父会话文案、兜底标题、点击打开、真人徽章、气泡类名；新键在全部 locale 的
  目录 parity。
- E2E（mock daemon + 真实浏览器）：首条 prompt 带 source 标注的子会话转录
  渲染父会话 pill 与转发气泡；点击 pill 打开对方 session 面板。
- Node 22 上跑 `npm run build`、`npm run typecheck` 与相关包聚焦套件。

## 验收标准

- 新派发子会话的首条 prompt 在其 source 标注中携带父会话真实标题与 `origin`。
- 恢复后的会话摘要报告其持久化标题。
- 无标题的历史标注渲染目录标题或短 id，绝不显示「未命名会话」。
- 父会话发送者被标注为父会话；宿主允许导航时 pill 可打开对方（不受信任、被
  锁定挡住或 daemon-link 远端发送者保持静态）；真人转发的消息显示徽章。
- 手工重命名在内存中永不被迟到的后台 auto 标题覆盖，而显式 `/rename` 或
  `/rename --auto` 仍会更新实时摘要。

## 开放问题

- 无阻塞项。后续可细化区分 agent-team `send_message` 与 `create_sub_session`
  派发；今天两者都是 `origin: 'agent'`。
