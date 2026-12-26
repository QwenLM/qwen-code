# Web Shell：Managed 会话复用 Daemon 轨迹面板

[English](web-shell-managed-trajectory-reuse.md) | [简体中文](web-shell-managed-trajectory-reuse.zh-CN.md)

状态：已通过 PR #20220 合入 `main`（合入提交 `270bb760acf6`，Managed/Daemon
右栏统一工程 S1–S8 中的 S3；S1 #20197 与 S2 #20192 亦已落地 `main`）。本切片
在 S1 的新组合模块中只增自己一个贡献项，不修改 `App.tsx`、`ArtifactPanel.tsx`、
`ManagedSessionsPage.tsx`。

## 问题

轨迹面板（i18n `trajectory.title`：回合表格、时间轴瀑布图、详情检查器、筛选、
实时跟随）目前仅 daemon 可用。Managed 会话——统一 Web Shell 的 managed 模式
与独立 `ManagedAgentWebShell`——右栏渲染的是 `ManagedToolResultPanel` 等组件，
因此 Managed 用户完全没有轨迹视图。

面板本身边界上已是后端中立的：它接收 `TrajectoryPageLoader` prop，并从
`TrajectoryLiveContext` 读取实时生命周期。S2 已交付从中立 Managed provider
协议产生这两个输入的 Managed 数据层。S3 是 UI 复用：一个自包含视图把 S2
契约接进现有面板，外加回合落定时刷新所需的最小面板面。

## 目标

- 两个入口的 Managed 会话渲染**同一个** `TrajectoryPanel` 组件：窗口导航
  （latest/older/newer 书签）、时间轴瀑布图、详情检查器、类型/状态/文本筛选、
  实时跟随。
- 不复制、不分叉轨迹 UI。Managed 路径中不出现 daemon 客户端、daemon URL 或
  daemon 回退。
- 不伪造测量：按 S2 契约携带的全部是记录数据；缺失测量保持缺失（em dash /
  面板既有提示），绝不写零。
- 会话与租户隔离：loader 与 live-store 身份按 `(provider.storageKey,
sessionId)` 作用域化；每个读经 provider 鉴权传输携带调用方 `clientId`；
  其他会话的帧在 ingest 前被丢弃。
- 入口与读取按 `managedTrajectoryCapabilities` 能力门控。

## 非目标

- 宿主接线（右栏入口、tab 宿主、页面能力标志）——归 S1。
- 数据层变更（分页、帧映射、测量 join、实时 feed）——S2 拥有
  `components/managed/managed-trajectory.ts`。
- 每请求历史计时与每轮 token 用量：Managed 读面不暴露（S2 生产者追踪）。
  面板既有「未记录」面顶替；会话级用量汇总归 S4。
- 子代理汇总：Managed 子会话是独立会话；轨迹行深度为 0。

## 设计

### `ManagedTrajectoryView`（新增，`client/trajectory/`）

自包含视图，沿用既有 Managed 面板模式（`ManagedToolResultPanel` 接收
reader/sessionId/clientId 并自取数据）。Props：

```ts
{
  provider: ManagedAgentProvider;
  sessionId: string;
  clientId: string;
  session: Pick<ManagedAgentSessionSummary, 'capabilities'>;
}
```

- 能力来自 `managedTrajectoryCapabilities(provider, session)`。无 `history`
  时视图不渲染（宿主不应挂载）；无 `live` 时渲染纯历史面板并跳过 feed。
- 页 loader 正是 S2 规定的转换：
  `createTrajectoryPageLoader(createManagedTrajectoryTranscriptClient(provider,
{ clientId }, { toolTiming }), sessionId, provider.storageKey)`。client 把
  页钳到服务端 100 条上限；窗口钩子默认 250 的请求在那里被钳，因此分页无需
  改面板。
- 每次挂载一个 `TrajectoryLiveStore`，经 `TrajectoryLiveContext` 提供。
  `begin` 回放 bootstrap 页事件，使用 epoch
  `managed:<storageKey>:<sessionId>`、scope `storageKey`、
  `lastEventId = bootstrap.lastEventId`，使 store 的序列去重下限与转录覆盖
  一致（S2 契约）。
- 挂载与会话切换时读 `readManagedTrajectoryBootstrap(provider, sessionId,
{ clientId, signal })` 取覆盖序列，然后消费
  `createManagedTrajectoryLiveFeed(provider, sessionId, { request, lastEventId,
onTurnSettled })` 并把每帧 ingest 进 store。feed 自身在建连时发合成
  `replay_complete`（store 转 `live`）、工具 started 生命周期帧、回合落定时的
  测量 ended 帧、`stream_gap` 时的 `state_resync_required`。
- `onTurnSettled` 递增传给面板的 `refreshRevision`，面板在当前读取落定后重读
  最新窗口，使测量覆盖层落为行，无需手动刷新。已翻到旧页的读者会被带回最新
  窗口——面板自身的刷新动作本来就是这个语义。
- feed 无 resync 结束 → `store.invalidate('stream_closed')` 并按导出的
  `failureRetryDelayMs` 退避重新 bootstrap + 重订阅；feed 出错 →
  `invalidate('stream_error')` + 同一阶梯。`state_resync_required` → 递增
  `refreshRevision`（重载被撤回的历史）并在同一有界延迟后重新 bootstrap，
  持续 resync 状态不会空转。
- 纵深防御：`data.sessionId` 与所选会话不同的 `session_update` 帧在 ingest
  前丢弃。
- 卸载/会话切换清理：abort bootstrap/feed 信号、清重试定时器、
  `store.clear()`。

视图挂载期间多开一条事件流。聊天 bootstrap 的流在 `useManagedSession` 内部，
未暴露为 tap；S2 feed 自包含，两种接线都可（S2 开放问题）。多开的流以视图
生命周期为界。

### `TrajectoryPanel` additive prop（与 S1 共有）

`refreshRevision?: number` —— 递增时，面板在窗口空闲后调用其既有
`refreshWindow()`。读取在途时到达的递增保持「未见过」，直到该次读取落定：
先于落定开始的读取未必携带它，因此刷新在其后以一次额外读取落地，而不是被
吞掉。`refreshWindow()` 执行的是 `latest` 操作，因此已翻到旧页的读者会被带回
最新窗口——空闲时落定本来就是这个语义，与面板自身的刷新动作一致。daemon
入口不传，行为不变；该 prop 只增加 Managed 落定流程所需的落定触发刷新。无其他
面板改动。

### S1 组合模块中的入口（只增自己一项）

S1 的 `ManagedRightPanel` 暴露贡献列表与明确扩展点（「S3–S8: add one
contribution per slice here, from its own module」）。本切片只增一个 import
加一个条件数组项：来自 `trajectory/managed-trajectory-contribution.tsx` 的
`managedTrajectoryContribution(t)`，仅当
`typeof provider.getTranscript === 'function'` 时纳入（按 S1 扩展契约做
provider 字段门控；stub provider 无转录面的宿主自然不出现该入口）。贡献项
以中立 host 的 provider/sessionId/clientId 渲染 `ManagedTrajectoryView`。

共享 host 携带所选会话的能力声明（S1 `eb76300200f8`），贡献项将其传给视图
可选的 `session` prop。summary 仍在加载时 prop 缺席，diagnostics 能力门控
回退到 provider 的 diagnostics 面（`provider.diagnostics !== undefined`）。
每个读仍由服务端授权；被拒或不可用的 diagnostics 读与 summary 声明门控一样
降级为「无计时帧」。

入口 title/hint 复用 daemon 面板既有 i18n 键（`trajectory.title`、
`trajectory.description`）；不新增 locale 键。daemon 接线（`main.tsx` 右栏
项、`openTrajectoryPanel`、`ArtifactPanel`）不动。

挂载示例（贡献项的 render；宿主自行挂载面板）：

```tsx
render: (_tab, host) => (
  <ManagedTrajectoryView
    provider={host.provider}
    sessionId={host.sessionId}
    clientId={host.clientId}
    session={
      host.capabilities ? { capabilities: host.capabilities } : undefined
    }
  />
);
```

tab id 为命名空间化常量 `trajectory`（每个挂载会话一个轨迹 tab；容器按
sessionId 键控面板，跨会话 id 不冲突）。菜单项与空态动作由贡献列表自动
推导。

## 渲染的数据边界（来自 S2 契约）

- 工具时长是执行器测量（`measurements.executionDurationMs`），按
  `functionCallId` 在有界 activity 游走内 join；不可用或失败的读降级为无计时
  帧，绝不让页失败。
- 历史工具计时不带 `startedAt`（执行起点未记录；`requestedAt` 是 admission）。
  因此瀑布图渲染同一组件但历史不画条：overview 展示既有
  `trajectory.noStart` 提示，单元格显示缺失标记。实时工具活动在执行条以
  服务端记录的起点呈现。
- 不从 statistics 造请求行：样本无回合身份，不得归属到行。Managed 的汇总栏
  请求/token 总量保持缺失；会话级用量面归 S4。

## 约束

- 不改 `App.tsx`、`ArtifactPanel.tsx`、`ManagedSessionsPage.tsx`。
- 无 daemon 回退：Managed 路径绝不构造 daemon 客户端或读 daemon URL；数据
  缺失渲染面板既有空/错误态。
- 所有读经 provider 鉴权传输携带调用方 `clientId`；租户/actor 授权留在服务
  端。loader/live 身份包含 `provider.storageKey`，两个租户绝不共享 loader
  或快照。

## 风险与限制

- 行身份：已由 S2 解决（`cd95b7728e2`）。文本帧打
  `_meta['qwen.session.recordId']` = 物化 itemId、
  `qwenTranscript.segmentId` = contentPartId（缺省回退 itemId）；同 part
  delta 合并单块、异 part 分离、多块 prompt 合并单 user 行。跨旧页前插行键
  稳定（S2 单测 + 真实链路见证）；视图无需改动即受益。
- 历史瀑布条在服务端记录执行起点前保持缺失：S2 维持该边界——live 观测的
  `tool_started.at` 是客户端瞬时观测而非持久记录，写入历史帧会把观测混入
  重放。面板 `trajectory.noStart` 提示是正确渲染。
- bootstrap 读与窗口钩子的首次最新读会取同一首页两次（每次挂载）。有界
  （一个 100 条页）；为保持 S2 契约与面板窗口所有权不变而接受。
- 本机无真实托管 Managed 后端；E2E 以真实 `JavaManagedAgentProvider` 走路由
  的契约忠实 HTTP 响应。
- parity 集成期 follow-up（与 S1 约定、非阻塞）：注册处按 provider 转录面
  门控，故 server 未声明轨迹能力时 Trajectory 标签仍出现、内容为面板诚实
  空态——不同于 tool_results 的注册处 capabilities 门控。reads 仍在 render
  按服务端声明门控、不伪造。待服务端声明键存在后于集成期收紧注册门控。

## 验证计划

- 单测（同目录，vitest，jsdom）：视图经 S2 client 渲染面板；建连后实时工具
  执行；回合落定刷新窗口；跨会话帧丢弃；`stream_gap` 重载 + 重新 bootstrap；
  卸载 abort；diagnostics 关闭跳过 activity 读；无 summary 宿主回退 provider
  diagnostics 面；流结束按退避重订阅；bootstrap 页回放进 live store；窗口首次
  读取在途时到达的落定在空闲后补一次读取；会话切换后才落定的 settlement 被
  忽略；无转录面不渲染任何内容，无 live 面只读一次历史且不订阅。store 边界
  被 instrument，因此隔离与回放两条见证在删掉视图自身守卫/回放时即红——只看
  渲染面区分不了（executions 投影同样丢外会话帧，回放的历史帧不带生命周期
  元数据）。贡献项测试挂载 S1 `ManagedRightPanel`：provider 供转录时
  Trajectory 入口出现并打开面板，不供时保持缺席，并透传会话能力声明
  （diagnostics 关闭的会话即使 provider 暴露 activity 也不读）。
- 回归：完整 `client/trajectory/` 套件、S2 `managed-trajectory.test.ts`、
  S1 `ManagedRightPanel.test.tsx` 与 `RightPanelShell` 套件、
  `TrajectoryPanel.test.tsx` 在 additive prop 与新增贡献项下通过。
- 真实浏览器 E2E（Playwright，Chromium）：fixture 页以真实 provider 挂载
  `ManagedTrajectoryView`，对路由的 `transcript/query`、
  `session-activity/query`、`events/stream` SSE。桌面 1280px 与 390px 加触摸
  模拟（Pixel 7）：行、测量时长、瀑布边界提示、详情检查器、搜索/类型筛选、
  实时执行条。S1 `managed-right-panel` spec 同轮跑，证明新增贡献项不回退共享
  容器。截图附 PR。两个 fixture 页都声明
  `<meta name="viewport" content="width=device-width, initial-scale=1.0" />`，
  使设备模拟项目按设备宽度布局，而不是缩放的 980px 页；`mobile-webkit`
  （iPhone 13）在 Debian 12 容器内实跑（宿主缺 WebKit 系统库），CI 亦跑。
- `npm run build`、`npm run typecheck`、bundle、所改文件 prettier/eslint。

### 第 4 轮 —— 沙箱验证发现的闭合

以合入 S2 `cdb21027fea6` 后的本分支实测：

- F1（阻塞）：缺 viewport meta 在 Linux WebKit 复现——980px 布局、scale
  0.398、`locator.tap` 被 `<html>` 拦截、3 次尝试全红。加 meta 后：390px /
  scale 1 / dpr 3，`mobile-webkit` 2 passed（21.3s）。
- F2/F3/F5/N1：七条提交见证与变异体一一对杀（能力透传、history 门、live 门、
  store 级隔离、bootstrap 回放、加载期落定、切换后落定）。F4 落地后迟到的
  settlement 守卫变得可观测：递增被推迟后，来自已离开会话的 bump 会重读新
  会话已空闲的窗口。
- F4：loading 期间到达的递增保持未见过，落定在被持有的那次读取返回后，以
  恰好一次额外读取落地（探针 2 → 2 → 3）。
- F6/N2（本堆叠 PR 承载的 S2 契约）：移除无生产读者的 `usageSummary` 能力与
  `readManagedTrajectoryUsage`——用量面板自行读 `diagnostics.getStatistics`；
  终态判定每个分支都有隔离见证（四个子句变异体被杀）。
- 套件：31 文件 / 639 单测、路由 E2E 10/10（Chromium + Pixel 7）、真实环境
  rig 3/3、根 build + typecheck 绿、eslint 覆盖 27 个可 lint 改动文件、
  prettier 覆盖全部 36 个改动文件均干净。

## 验收标准

- 两个 Managed 入口都能经 `ManagedTrajectoryView` 挂载同一个
  `TrajectoryPanel`，无 UI 复制、无 daemon 依赖。
- 行、回合、执行器测量的工具时长来自真实 Managed 数据；无伪造；缺失面渲染
  面板既有提示。
- 筛选、详情检查器、窗口导航、实时跟随与 daemon 面板行为一致——因为是同一
  组件；回合落定重读最新窗口，把历史读者带回最新，与面板刷新动作完全一致。
- 会话/租户隔离成立：切换会话或 provider 重置窗口、loader 身份与 live 快照；
  外会话帧绝不进快照。

## 开放问题

无待决项。行身份已由 S2 落地（`cd95b7728e2`）；历史执行起点边界由 S2 维持
至服务端记录起点（见风险与限制）。

## 中性协议包（confinement 决议，2026-12-13）

managed-host 的 zero-daemon 棘轮（`chat-core/boundary.test.ts`）把任何可从
`managed-host.tsx` 可达的 `@qwen-code/sdk/*` 值导入计为越界。复用 daemon 轨迹
面板因此引入 5 条 daemon value-import 边（归因臂：摘掉 S3 贡献项 import 与数组
项后守卫 6/6 绿，还原复现 5 边）。经维护者批准的决议：中性单源包
`@qwen-code/sdk-protocol` 持有纯协议值；SDK 旧路径留薄重导出。

- 四批逐字迁移：ui helpers＋execution/tool/hook lifecycle reducers＋timing meta
  类型；ui types＋tool preview＋session-agent meta＋shell-result 包装；
  normalizer＋transcript reducer＋事件 guard 层＋纯 session-PR guards＋错误 kind
  分类＋background-turn 解析；随后 web-shell 消费点改引中性包（tool-call 内容
  改用已有中性 shell-result 包装）。
- 类型单源留 SDK；中性模块以 type-only 反引（运行时擦除、棘轮之外），经 tsconfig
  `paths` 解析——中性包在依赖序中先于 SDK 构建。
- 两个面向 client 的 session-PR fetcher 留 SDK；只迁纯 guard。
- workspace 依赖以 `file:` 声明在 `devDependencies`（由 `.pnpmfile.mjs` 统一
  重写为 `workspace:*`；不进运行时 `dependencies`，因 `@qwen-code/sdk-protocol`
  为 `private: true` 且构建期内联），既避免 `node-linker=hoisted` 下裸 `file:`
  拷贝陈旧快照，又在递归构建（根构建与 `--cli-only`）中严格先编一次
  `@qwen-code/sdk-protocol` 再编 `@qwen-code/sdk` 与 `@qwen-code/web-shell`。
  单包/过滤式构建（`pnpm --filter <pkg> build`、`npm run build --workspace <pkg>`）
  不遍历工作区依赖边，因此独立工作流显式前置构建 `@qwen-code/sdk-protocol`，同
  时 SDK 保留条件式 `prebuild` 在缺少已发射声明或声明旧于协议源码时自愈（递归
  构建期零重复编译）。
- SDK 各薄重导出仅按模块子路径重导出 `@qwen-code/sdk-protocol/<module>`（避免
  barrel 污染）。`tsconfig.build.json` 将 `@qwen-code/sdk/daemon/types` 映射回
  `./src/daemon/types.ts`（使 `sdk-protocol` 的纯类型反引既不碰撞重名，也不在
  缓存恢复后的非空 `dist/` 上触发 `TS5055`），并排除纯编译期对齐文件
  `src/daemon/types-sync.ts`（仍由 `npm run typecheck` 校验）。SDK 构建用
  `--external-inlines @qwen-code/sdk-protocol` 分别打包 `dist/index.d.ts` 与
  `dist/daemon/transcript.d.ts`，将协议 `.d.ts` 正文原地内联覆盖各 SDK shim
  `.d.ts`（保持 `src/` ↔ `dist/` 1:1 映射以满足 composite 项目引用），把
  `acp-bridge/daemonEventTypes` 的四个字面量声明内联进 `dist/daemon/events.d.ts`
  并清理临时自检配置，发射后用 `skipLibCheck: false` 校验全部公开声明，并以零私
  有包断言阻断任何指向 `@qwen-code/sdk-protocol`、`@qwen-code/acp-bridge` 或
  `@qwen-code/qwen-code-core` 的导入。`projectHistoricalLifecycle` 显式标注来自
  `@qwen-code/sdk/daemon` 的纯类型返回值，使
  `packages/web-shell/scripts/verify-publish-artifacts.mjs` 零泄漏通过。
- 合入 `8c305194997d` 后，文档运行时实测 2,197,561 字节（低于 main 基线
  2,197,844 达 283 字节，零警告、forbidden-input 守卫通过），因此
  `packages/web-templates/src/export-html/build.mjs` 无需修改预算基线。
- 逐 head 验证矩阵与残余项见 PR 验证报告评论（全量单测并集、managed-host 边界
  6/6、`verify-publish-artifacts`、路由/真实/S1 容器 Playwright E2E 及 daemon 轨迹
  回归；mobile-webkit 仍由 CI 承担）。
