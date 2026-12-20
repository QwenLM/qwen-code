# Web Shell 会话来源过滤

[English](web-shell-session-source-filter.md) | [简体中文](web-shell-session-source-filter.zh-CN.md)

## 问题

目前创建 Web Shell 会话时不携带来源元数据，所有会话列表请求也都不进行过滤。
因此，定时任务等其他功能创建的会话也会出现在 Web Shell 中。已有 Web Shell
会话同样缺少来源元数据，如果仅按来源精确匹配，就会隐藏历史数据。

## 设计

- 每个新建 Web Shell 会话都携带 `sourceType: 'default'`。
- Sidebar 的 Tasks 目录、Session Overview，以及工作空间的会话总数、运行数和
  待处理数，都使用 `sourceType: 'default'`。
- daemon 的公共 `sourceType=default` 过滤器包含 `sourceType: 'default'`、
  未设置 `sourceType` 的会话，以及 `qwen-live` 会话。其他来源过滤器仍然精确匹配。
  显式指定 `sourceId` 时，会在所选目录内进一步按标识符精确过滤。
- Sidebar 将定时任务运行会话（`sourceType: 'default'` 且 `sourceId` 以
  `scheduled_task_run:` 开头）放入专用分组。绑定的控制会话使用
  `sourceType: 'scheduled_task'`，不属于默认目录。Sidebar 的 Session source
  切换中的 opt-in `scheduled_task` 选项按精确来源过滤列出这些绑定的控制会话；
  默认的 `Tasks` 选项在具备 session source metadata 的 daemon 上保持不变。
  在没有该 metadata 的 daemon 上，绑定的控制会话仍列在默认 `Tasks` 选项中，
  但现在归入所属任务的分组，而不是独立成行。在已发布的 rail 布局中，
  Session source 切换不渲染（rail 的专用 Channels 入口取代了来源页签）；
  该布局下 `scheduled_task` 列表可从归档面板的类型过滤器进入，切换控件
  在 rail 布局中的可达性由 #16379 跟进。
  `sourceType: 'scheduled_task'`，不属于默认目录。
- Split View 选择器读取默认目录，并额外读取一份 `sourceType: 'scheduled_task'`
  目录，合并两者后在客户端按 `isSplitViewSessionSource` 加 `qwen-live` 收窄 ——
  即提供 default、legacy、子会话、定时任务和 live 会话，排除 channel、side-task
  和 standalone 会话。它不会发起未过滤的读取：daemon 将每个列表限制为 100 行，
  因此单页未过滤结果会让更新的被排除行挡住其后的可选会话。跨工作空间的 fan-out
  采用同样的两次读取拆分。
- 在支持组织结构的会话视图中提供来源过滤，避免过滤使分组、置顶或归档会话行为失效。
- 将组织视图的分页游标绑定到生成该游标时使用的来源过滤器。

## 兼容性

`default` 过滤器包含缺少来源元数据的会话，因此旧会话仍然可见。扩展后的目录统一
适用于 Sidebar 的 Tasks 视图、Session Overview、Split View 选择器和工作空间统计，
包括 `qwen-live` 会话的待处理数。持久化的来源元数据、定时任务资格判断、精确的
`channel` 过滤器，以及内部 Conversations 过滤器均保持不变。省略 `sourceType`
的调用方仍获得未过滤的结果。

Web Shell 对 `qwen-live` 侧栏行隐藏删除和归档操作，并将这些任务排除在永久删除
选择器之外。Session Overview 也禁用这些任务的单行和批量删除、归档。用户仍可打开任务，也可通过 Release 对话框显式释放其运行时。
这是 UI 策略，不是授权边界：客户端声明的来源元数据不授予 daemon 变更保护。
显式 REST 和 ACP close、delete、archive 保持既有行为，包括保护内置活动 Live
通话拥有的会话。外部客户端仍负责自身任务生命周期；这些 API 调用可以终止其工作。

## Standalone 会话

Session Overview 与 workspace 会话并列展示 standalone（无工作区）会话，在
`standalone_sessions_v1` 能力开关下从 standalone 客户端目录合并而来。
standalone 行的目录 `workspaceCwd` 是 daemon 内部 Conversations 根目录，
而不是产品工作区，因此面板将其重命名、导出、归档和删除操作路由到
standalone 客户端接口；workspace 限定接口会打到 Conversations 工作区，
绕过 standalone 生命周期（工作目录、删除日志、运行时保护）。
该内部根目录不会作为项目展示：行的工作区标签、其 tooltip、Details 弹层以及
Conversations 运行时对应的工作区筛选项都显示「无工作区」，与侧栏一致。
宿主锁定的 shell 隐藏 standalone 目录，与侧栏的范围门控保持一致。
