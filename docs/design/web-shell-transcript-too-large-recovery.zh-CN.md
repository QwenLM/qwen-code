# Web Shell 超大 Transcript（413）恢复 UI

[English](web-shell-transcript-too-large-recovery.md) | [简体中文](web-shell-transcript-too-large-recovery.zh-CN.md)

- 状态：已实现（本 PR），待评审
- 日期：2026-12-15
- 范围：`packages/web-shell/**`、本设计文档对，以及 web-shell 视觉基线采集白名单条目。
  不改后端。

## 问题

当某个 daemon 会话的持久化历史超过 daemon 的索引上限时，transcript 的
load/events 路由会返回 `HTTP 413`，且 `code: 'transcript_too_large'`。目前
`DaemonSessionProvider.tsx` 把它当作终态错误：停止重连，并把 daemon 的原始英文
报错直接展示给用户，例如

```
Transcript snapshot for session ... is too large to index (1358873327 bytes, max 1073741824 bytes)
```

用户——尤其是在手机尺寸的 Web Shell 上——看到的是一句未翻译的技术报错，页面上
没有任何恢复或重开会话的途径。该会话在 UI 上实际上被「变砖」了。

## 现状

- `DaemonSessionProvider.tsx` 对终态 413 停在 `status: 'disconnected'`、
  `error: <daemon 原始报错>`、`errorStatus: 413`，并清空 `sessionId`。可重试
  （内存压力）的 413 会在上限次数内自动重试。
- 报错字符串被聊天界面原样渲染；没有结构化元数据、没有字节格式化、也没有恢复动作。
- 后端 compact 路由与 `session_transcript_compact` capability 由兄弟 PR（PR 1）
  交付。本 PR 与其解耦，必须能独立编译并通过 CI。

## 目标

- 把终态 413 变成一张结构化、本地化的诊断卡片，提供一键恢复路径，在桌面与
  390px 移动宽度下都清晰易读。
- 当 daemon 声明 `session_transcript_compact` 时提供无损压缩 + 重开；对旧版
  daemon 优雅降级为升级提示 + 今天即可用的下载导出动作 + 重开。
- 改动保持最小，并严守 diff-scoped 文件体积棘轮。

## 非目标 / 范围边界

- 不改 `packages/core/**`、`packages/cli/**`、`packages/acp-bridge/**`，也不改
  SDK capability 注册表。compact REST 契约按原样消费。
- 不新增逐会话轮询，也不额外打 GitHub API。
- 不改可重试 413 的重试策略；本 PR 只新增终态恢复界面。

## 共享契约（必须与 PR 1 逐字一致）

- Capability feature 标签：`session_transcript_compact`，通过
  `connection.capabilities?.features.includes('session_transcript_compact')` 判断。
- 413 载荷：
  `{ error: string, code: 'transcript_too_large', sessionId?: string, snapshotSize?: number, maxBytes?: number, dimension?: 'snapshot' | 'line' | 'index' | 'replay' | 'artifact_library', measuredBytes?: number, retryable?: boolean }`。
- Compact 路由：
  - workspace 作用域：
    `POST /workspaces/${encodeURIComponent(workspaceCwd)}/session/${encodeURIComponent(sessionId)}/compact`
    （现有 workspace-qualified 构造方式以 workspace cwd 作为选择器）；
  - primary/fallback：`POST /session/${encodeURIComponent(sessionId)}/compact`，
    body 可附带 `{ dryRun?: boolean, workspace?: string }`。
- `200 OK` 响应体：
  `{ v: 1, sessionId, status: 'compacted' | 'already_compact' | 'dry_run', beforeBytes, afterBytes, savedBytes, removedRecords: { attributionSnapshots, redundantReanchors }, rewiredParentUuids, migratedAttributionSidecar }`。
- `409 Conflict`：`{ error, code: 'session_busy', sessionId }`。
- `404 Not Found`：`{ error, code: 'session_not_found', sessionId }`。只有该 code
  对卡片是终态；其它 404 响应体（例如未放行新路由的代理，或正在 drain 的 workspace）
  仍作为可重试错误处理。

## 方案

### 结构化错误状态 + 客户端 API（新模块）

`packages/web-shell/client/daemon/session/transcript-too-large.ts`：

- `parseTranscriptTooLargeError(error)` 从 status 为 413 且 body code 为
  `transcript_too_large` 的 `DaemonHttpError` 中提取结构化元数据
  （`sessionId`、`snapshotSize`、`maxBytes`、`measuredBytes`、`dimension`、
  `retryable`）；其它情况返回 `undefined`。
- `formatTranscriptBytes(bytes)` 以二进制单位渲染（`1.27 GiB`、`153.1 MiB`、
  `1.00 GiB`）。
- `requestSessionTranscriptCompact(opts)` 复用 `createDaemonRestRequest`
  （鉴权/可用性/base-path 守卫），在已知 workspace cwd 时构造 workspace-qualified
  路由，否则走 primary 路由；按声明的契约校验 200 响应体（`v === 1`、已知
  `status`、有限的字节/计数字段、布尔 sidecar），并返回类型化的判别结果：
  `success`（校验后的 200 响应体）、`busy`（仅 409 `session_busy`）、`not_found`
  （仅 404 `session_not_found`）、`error`（其它一切，包括普通 404、未识别的 2xx
  响应体、其它 HTTP 失败与网络失败，均带 message）。
- `compactAndReloadSession(opts)` 编排「先压缩后重开」：`compacted` 时调用传入的
  reload 回调；其它结果原样返回给调用方。

### Provider 接线（极简）

`DaemonConnectionState` 新增 `transcriptTooLarge?: TranscriptTooLargeInfo`。
`DaemonSessionProvider.tsx` 在既有的终态 413 `setConnection` 处设置它；在 load
成功、会话清空、新建会话、workspace 会话创建处清空；此后每个错误分支都会重算或
清空该标记，使标记始终描述当前错误。load「发起」不算清空：action 的切换起点与
provider 的 load 起点都会在目标就是该标记所描述的会话时保留它
（`retainTranscriptTooLarge`），非终态 load 错误分支同样保留。否则重开失败会把
承载唯一内联错误面的卡片一起卸载，用户只剩空白聊天页、没有任何诊断。Provider 对齐
`sessionArchived` 的生命周期，并保持在 diff-scoped 生产棘轮内（既有超过 5,000 行
的文件最多净增 30 行）；恢复动作放在新模块/组件中，而不是继续撑大已逼近上限的
`actions.ts`（其中新增的清空编辑后仍低于 5,000 行）。

### 恢复组件

`packages/web-shell/client/components/TranscriptTooLargeNotice.tsx` 复用共享 `ui`
原语（`Alert`、`Button`、`Spinner`）与语义色 token，兼容 React 18/19，触摸目标 >= 44px。仅当 `connection.transcriptTooLarge` 存在时渲染。行为：

1. 标题 + 说明，展示当前体积 vs 上限（`1.27 GiB / 1.00 GiB`）。维度非 `snapshot`
   时优先使用 `measuredBytes`（`maxBytes` 限制的是该维度度量）并展示度量体积说明。
2. 当 daemon 支持 `session_transcript_compact` 且错误非 `retryable`、维度非
   `replay` 时：
   - 只读窗格绝不提供压缩：压缩会改写持久化的 transcript。卡片仍照常渲染并提供
     导出与重开动作。
   - 压缩 POST 自带调用方控制的 120 s 截止 signal，避免 REST 桥默认 30 s 超时
     截断对 >1 GiB transcript 的无损重写。
   - 413 载荷没有 `sessionId` 时没有任何动作能定位到会话：Reopen 渲染为禁用，
     也不提供压缩/导出，而不是挂出点击后静默无效的按钮。
   - standalone/Live 连接绝不借用 provider 的 workspace cwd，因此重开不会把
     workspace cwd 与其 `sessionContext` 一起传入，压缩走 primary 路由；
     workspace 作用域会话仍使用 workspace-qualified 路由。
   - 主操作「无损压缩并重新打开」，压缩中带 spinner 与禁用态，防止重复点击。
   - `compacted`：展示 `压缩前 -> 压缩后` 反馈并自动重新加载会话；重开失败时展示
     重开失败文案，而不是吞掉 rejection。
   - `already_compact`：说明不存在可自动回收的冗余快照、会话仍超上限；不再诱导
     压缩，改为提供导出——因为重开只会永远落回同一个 413，否则卡片无路可走。
   - `409 session_busy`：说明正被其他客户端写入；提供重试。
   - 其它错误：展示失败原因并保留重试按钮。
3. 当 daemon 不支持该 capability 时：升级提示 + 「下载会话记录」动作（复用现有
   session export，把活跃会话记录以 HTML 附件返回，活跃会话导出无体积上限，因此在
   当前 daemon 上即可用）+「重新尝试打开」按钮；导出失败在卡片内联展示。不打印
   尚未注册的离线 CLI 命令。下载本身走共享 `triggerBlobDownload`：它延后释放
   object URL，并阻止 click 冒泡，避免宿主把下载替换成导航。
4. 可重试 / `replay` 维度的情形提供重开（可用时也提供下载），而非压缩。

窗格错误横幅的隐藏范围收窄到 413 本身：同一窗格后来出现的无关连接错误仍会渲染
横幅及其重连动作。

### i18n

所有新增用户可见文案（含参数化模板）放入模块化目录
`components/transcript-too-large-messages.ts`，含 EN / zh-CN / zh-TW / ru / ar
pack 与空的 `.transcript-stub.ts`，spread 进每个 locale 目录并在
`vite.lib.config.ts` 注册。逐 locale parity 测试断言每个 pack 直接定义全部键
（不依赖英文回退），组件测试渲染非英语（zh-CN）locale。

## 设计决策与理由

- **结构化状态放 connection，动作放模块。** `actions.ts` 已接近 5000 行硬上限、
  provider 已超过上限，因此恢复动作在新模块/组件中组合，避免继续撑大两个热点
  文件；actions 中的清空编辑仍保持在 5000 行以内。
- **对齐 `sessionArchived`，但在「尝试」期间刻意不同。** 它是既有终态错误标志，
  清空位置（外加会话创建/清空路径）共用，可保持状态机一致。唯一刻意分歧是 load
  尝试：`sessionArchived` 在 load 发起时即丢弃，而 `transcriptTooLarge` 对同一会话
  保留，好让承载重开失败文案的卡片仍挂载着把话说出来。窗格横幅条件只隐藏 413 本身。
- **用今天可用的降级，而不是未来命令。** CLI 子命令由兄弟后端 PR 负责，因此无
  capability 分支提供今天即可用的导出/下载，而不是让用户执行未注册的命令。
- **在边界校验 wire。** 压缩 2xx 响应体与 404 code 在驱动 UI 阶段前先校验，避免
  意外响应把卡片永久卡在 spinner 或永久隐藏重试动作。
- **前置声明 capability 常量。** 本基线下 `session_transcript_compact` 尚未进入
  SDK `SERVE_CAPABILITY_REGISTRY`，因此不能在穷举的 `DAEMON_CHAT_CAPABILITY_MAP`
  中新增条目而不破坏独立编译。改从 `chat-capabilities.ts` 导出命名常量 + helper；
  map 条目随后端注册表标签落地。

## 约束

- diff-scoped 生产棘轮：provider 保持允许的小幅净增；新生产模块低于 5000 行硬
  上限；`actions.ts` 保持低于 5000 行。
- diff-scoped 测试体积门禁：新测试放新 `.test.ts(x)` 文件，不塞进超大的既有套件。
- Web Shell UI 规范：共享 `ui` 原语、语义 token、React 18/19 ref 兼容、>= 44px
  触摸目标、390px 可读性。
- 新截图 spec 既登记进视觉基线采集白名单，**也登记进
  `web-shell-visuals-cache-key.sh`**：before 缓存键必须描述基线臂真正渲染的同一
  spec 集合，否则会把过期基线当作「改前」面板复用。一条 workflow meta-test 钉住
  两者相等，另一条钉住白名单成员资格与每个被列出 spec 的存在性。
- 截图命名以 `-light`/`-dark` 结尾：合成器 `parseShot` 只接受该形状，命名解析不了
  是静默**不发布**（compose 仍以 0 退出，工作流随后删除原始改后截图）。compose
  meta-test 会扫描视觉 spec 里每个 `captureScreenshot` 字面量并对照 `parseShot`。

## 风险

- compact 路由/capability 由 PR 1 交付；在那之前 notice 走无 capability 的下载/
  重开降级。契约在此钉住以保持逐字一致。
- 压缩成功后重开失败会保持 notice 挂载并展示重开失败文案；状态由 load 成功 retire，
  而不是由 load 发起 retire。保留以 sessionId 为键，切到别的会话仍立即清掉卡片。
- 导出路由不可用时（旧 daemon/代理）内联展示失败，同时保留重开动作。

## 验证计划

- `npm run build && npm run typecheck`；定向 web-shell 单元/组件测试；文件体积
  棘轮、lint、format 检查。
- 单元/组件覆盖：standalone/Live 重开上下文、普通 404 与非法 2xx 处理、度量
  体积渲染、导出的降级与失败、provider 设置/清空生命周期、窗格横幅分流。
- 真实浏览器（Playwright Chromium）在 1280px 与 390px、挂满生产主题根属性下做
  视觉验证：改前（原始英文 413）vs 改后（本地化诊断卡片、压缩中、压缩完成自动
  重开），以及无 capability 下载路径、`already_compact`、`409 session_busy`，
  以及重开失败（HTTP 500）必须保留卡片并点名原因。前后对比截图贴入 PR。
- 针对基线采集白名单成员资格与文件存在性的 workflow meta-test。

## 验收标准

- 终态 413 在桌面与移动端渲染本地化诊断卡片（体积 vs 上限），而非原始英文串。
- 有 capability 且非 retryable、非 replay 时，主操作压缩并重开；
  `already_compact`、`session_busy`、一般失败各自渲染独立文案，不循环也不卡在
  spinner。
- 无 capability 时渲染升级提示 + 今天可用的下载导出动作 + 重开动作；
  `already_compact` 同样提供导出，卡片不会成为死路。
- 重开失败时卡片保持挂载并展示重开失败原因，而不是留下空白聊天页。
- standalone/Live 会话重开/压缩不携带 `workspaceCwd`；普通 404 保留重试动作；
  随后的无关连接错误仍然可见；load 成功、会话清空/新建、切到别的会话时清空标记。
- 所有新文案存在于每个 locale 目录，具备逐 locale parity 与非英语组件渲染用例；
  provider 保持在棘轮内。

## 开放问题

- 无阻塞项。`DAEMON_CHAT_CAPABILITY_MAP` 中 `session_transcript_compact` 的具体
  map 条目推迟到后端注册表落地（PR 1）。
