# Hooks：Daemon 管理 API、热重载广播与 Web Shell 管理界面

[English](hooks-daemon-webshell-management.md)

状态：已在本 PR（hooks 管理系列的 PR 2）中实现。

## 问题

Web Shell 的工作区 hooks 弹窗基本只读：它列出工作区 ACP 子进程上报的 hooks，
并允许用户对未信任项目的待审批 hooks 批准或拒绝。当用户在
`~/.qwen/settings.json`（user 作用域）或 `.qwen/settings.json`（workspace
作用域）中发现报错、噪声或不想要的 hook 时，无法在 Web Shell 里处置：

- 无法禁用单条 hook，也无法一键禁用全部（`disableAllHooks` 作为设置存在，
  但没有暴露成控制项）；
- 无法从 settings 中删除 hook 条目；
- 看不到哪些 hook 静态失效（可执行文件或脚本缺失、跨平台路径、遗留毫秒
  超时）；
- 侧栏总览不会提示某工作区存在失效 hooks。

外部工具（例如托管 profile 写入器）还可能在用户移除条目后重新往
`hooks.<Event>` 注入原条目；只编辑事件数组的禁用机制会被下一次重注入复活。

## 目标

1. 在 primary 与 workspace-qualified 两个面上提供 hooks 的 Daemon HTTP 管理
   路由，所有权边界与兄弟 settings 路由一致。
2. 稳定的单 hook 键（`hookKey`）与只读静态健康状态，在 serve 层按与 PR 1
   （hooks core）和 PR 3（CLI TUI）共享的契约计算。
3. 持久禁用状态（`hooks.disabled`），在外部工具重注入原条目后依然保持禁用，
   外加既有的顶层 `disableAllHooks` 开关。
4. 写盘后 best-effort 热重载活会话，并以工作区事件刷新 Web Shell；冷 daemon
   （无 ACP 子进程）正常工作并返回 `reloaded: false`。
5. Web Shell 管理界面：总开关、失效横幅与一键批量禁用、筛选芯片、单 hook
   健康徽章、启用/禁用开关、带确认的删除；回合级 hook 统计的快捷入口；侧栏
   总览的失效告警。

## 范围边界

- 本 PR 不修改 `packages/core/src/hooks/*`（PR 1 负责 core hook 系统对
  `hooks.disabled` 的消费、core `hookKey` 导出与 core 健康检查）；不修改 CLI
  `commands/hooks.tsx` 与 TUI `/hooks` 弹窗（PR 3）。
- PR 1（`#19955`）现已合入 `main`，因此 `hooks.disabled` 强制拦截
  （`settingsDisabled`）、`autoMuted` 与 `disableAllHooks` 活切换均已端到端
  生效。Serve 层在 `?includeHealth=true` 时复用子进程健康诊断（并对
  `health.message` 中的解析态环境变量密钥脱敏），同时严格对齐
  `HookRegistry` 作用域隔离（`workspace` 的 `hooks.disabled` 仅对 `project`
  hook 生效）。
- 近期单 hook 执行错误摘要（`errorCount` / `lastError` / `lastErrorAt`）在契约
  中可选。Daemon 目前没有按 hook 聚合执行错误的存储（执行结果在转录的
  hook-lifecycle 遥测里），本 PR 不新造存储；这些字段保持缺省，UI 不渲染。

## 共享契约（PR 1 / PR 2 / PR 3 完全一致）

### 稳定 hookKey

```
v1:<eventName>:<matcher || '*'>:<sha256(canonicalJson).slice(0, 16)>
```

按 hook 类型的 `canonicalJson`：

- 带 `args` 数组的 `command`：
  `JSON.stringify({ type: 'command', command: config.command, args: config.args })`
- 不带 `args` 的 `command`：
  `JSON.stringify({ type: 'command', command: config.command })`
- `http`：`JSON.stringify({ type: 'http', url: config.url })`
- `prompt`：`JSON.stringify({ type: 'prompt', prompt: config.prompt })`
- `function`：`JSON.stringify({ type: 'function', id: config.id ?? config.name ?? 'unknown' })`

命令键优先使用 `commandForDisplay` 和 `argsForDisplay`，避免环境变量轮换后
改变身份。执行和健康检查仍使用解析值。删除时按位置映射回原始条目，并清掉
它遗留的孤儿禁用项。重载时记录已装载的项目块及其环境的审批哈希，只接受针对
该版本的审批。

共享契约有两条刻意保留、并在本 PR 内收口的性质：

- `http` 与 `prompt` 哈希的是解析后的 `url` / `prompt`，契约没有为它们提供
  原文拼写。因此被引用的变量一旦变化就产生新身份：已持久化的禁用项不再指向
  该 hook，卡片随之报告为「已启用」，而不是声称一个已不生效的禁用。user
  作用域写入会在写入时记录每个 runtime 的别名（见下文），覆盖的是当时已注册
  的 runtime，不覆盖之后的 env 变更。
- `canonicalJson` 之外的字段（command/http/prompt 的 `if`、`onFailure`、
  `async`、`name`）不改变身份，因此这些变体互为别名。同源键冲突会被标记为
  `ambiguous`，界面禁用其开关、DELETE 以 409 拒绝，而不是只作用于其中一个。

### 持久化

- `hooks.disabled?: string[]` —— 被禁用的 `hookKey`，写入时去重保序。列表与
  事件数组并列而非嵌在其中，外部写入器把原条目重新加回 `hooks.<Event>` 不会
  复活 hook：键仍在列表里。
- `disableAllHooks?: boolean` —— 既有顶层键。

写入面按键编辑这些列表，不会把键改投到真正持有它的层级。决定作用范围的是
core 的 `HookRegistry`：workspace 列表只作用于 `project` hook，user/system
列表作用于所有设置来源。因此 workspace 作用域的 `disable` 若带上 user 层的
键，该键会被持久化并返回 200，但 hook 仍在运行，读面也仍报告它为已启用、
没有 `disabledScopes`——写入返回的是「已存储并已重载」，不是「某个 hook 已
停止」。界面按每行所属作用域寻址（`project` → workspace，其余 → user），
因此不会产生这种空转条目。`enable` 只有在请求的作用域自身没有可安全清除的
条目时，才拒绝仍被其他作用域持有的键；若请求的作用域持有该键，或持有未被
共享且未被 runtime 占用的非空 name，则清除本作用域这份，界面即可依次清掉
所有可写持有者，而不会因两个作用域互相拒绝而死锁。当 workspace 设置不活跃
（例如 workspace 解析到 `$HOME` 并与 user 共用文件）时，`workspace` 作用域
写入会以 409 `workspace_settings_inactive` 被拒绝——与 CLI 守卫一致；user
作用域写入仍可用。

`enable` 还会清除以 hook 非空 `name` 写下的禁用项——那是 core 匹配的另一种
身份。被请求的 key 本身总是被清除——key 寻址区分不了共享同一 key 的两个
hook。当有多个 hook 铸造同一 key 时，仅按 key 的启用只清 key 条目、保留所有
name 条目，因为它无法判断调用方指的是哪个同 key hook。名字取自 daemon 可见的设置作用域，若该名字被别的 hook 以名字或键占用，
则保持不动，因此写入不会重新启用调用方没有点名的 hook（与 CLI 开关同一规则）。
活 runtime 上报的、本次设置写入看不到的 hook 身份同样视为被占用：目标 runtime
的扩展 hook（以及未受信任目标未被设置快照加载、但活 runtime 仍上报的 project
hook），以及 user 作用域写入时兄弟 runtime 的 project 与扩展 hook。该
查询是 best-effort——冷或失败的 child 不报告任何内容——session（skill/SDK）
hook 不在 workspace 列表里，其条目也不在此集合内。这种共享名字的情形下列表
不变，响应仍是普通的 200，只是无可写入；仅由这些作用域之外的 hook 拥有的
name 条目不会被 `enable` 清除。

删除 hook 时会在同一批写入里清掉它留下的孤儿条目（只改该作用域的列表）：
没有其他 hook 继续铸造的 key，以及没有其他 hook 携带、也没有被当作键占用的
它自己的 name（沿用同一套共享归属与活 runtime 守卫）。user 作用域的删除也会
清掉先前禁用时为其他活 runtime 环境记录过的别名 key，前提是没有其他设置
hook 仍在铸造该 key。因此重新添加完全相同
的 hook 不会一出生就是禁用状态。其他作用域列表里的条目不会被触碰——
workspace 作用域的写入不能改 user 文件。

### 只读静态健康

```ts
{ status: 'ok' | 'warning' | 'broken';
  code?: 'missing_executable' | 'missing_script'
       | 'platform_path_mismatch' | 'legacy_ms_timeout';
  message?: string }
```

## 设计

### Serve 层契约模块

`packages/serve/src/support/runtime/hooks-key.ts` 实现 `hookKey`。
`packages/cli/src/serve/hooks-management-contract.ts` 重导出它并负责静态健康检查：

serve 的跨平台路径判定先运行（Windows 上的 POSIX 路径报
`platform_path_mismatch`，而不是 core 的 `missing_executable`）。随后 core 的
`inspectHookHealth` 是 TUI 渲染的权威口径：其 `broken` 判定原样返回（线上
脱敏后的 exec 形态以无 args 的方式交给 core），因此 core 认识的解释器旗标
（例如 `bash -e`）在这里得到相同的探测结果。当 core 没有 `broken` 判定时，
serve 追加 core 没有工作区上下文就无法做的探针（core 的遗留超时 `warning`
作为兜底保留），且 serve 自己的探针仍可把结果判为 `broken`：

- exec 形态：按 daemon 的 PATH/工作区展开项目目录占位符后可执行文件必须存在
  且可执行，否则 `broken / missing_executable`；
- shell 或解释器调用（shell 形态，或命令是解释器的 exec 形态）：首 token 或
  脚本参数中出现 Windows 风格路径（POSIX 上）或 POSIX 路径（Windows 上）→
  `broken / platform_path_mismatch`；按工作区 cwd 与 PATH 解析的相对或裸脚本名
  不存在 → `broken / missing_script`；
- 遗留毫秒超时即 core 的 `legacy_ms_timeout` 警告，serve 自身探针未发现 broken
  时把它作为结论返回；
- 其他类型：`ok`（无静态检查）。

检查只读（`fs` 存在性/可访问性探针），相对路径按工作区 cwd 解析，绝不执行
任何内容。

### GET 增强

`packages/cli/src/serve/workspace-hooks-status.ts` 对 facade 既有返回（活
ACP 子进程列表或 idle 占位）做增强：

- 仅在已有诊断依据时提供 `health`，不根据缺失或无法证明的数据伪造 `ok`。
  ACP 子进程在隐去 exec 参数前计算 `hookKey`，
  并向 daemon 内部标记已经完成的字面原文安全投影，此标记不进入管理响应。
  缺少该标记的旧 child payload 即使带 key，也一律保守降级为只读：可能展开的
  command/URL/prompt/文本、matcher、自由诊断文本与破坏性身份全部隐藏。
  协议必需的文本字段保留空占位，绝不由此还原管理键或推断出 `ok` 健康状态；
  事件、来源、启用状态与健康枚举仍可见，总开关仍可使用。`commandText`
  永远不足以还原管理键；
- 两种序列化都执行运行时白名单，不只依赖 TypeScript 声明：有限数字、真实布尔、
  已知 shell/event/source/health 枚举和纯字符串数组可以保留；复合或未知值被省略，
  不做字符串化。无效的必需 command/URL/prompt 文本变为空占位，不能生成管理键，
  也不能推断健康状态；
- primary 和 qualified 的 GET、DELETE 都用所选工作区的 `runtime.env.effectiveEnv` 解析
  settings 占位符，确保即使 primary 工作区的环境变量值不同，读和删也能识别
  同一条 hook；
- `hooks.disabled` 的原始键由 settings 各层读取，内部去重保序，用于精确归属。
  HTTP 不公开 `disabledHookKeys` 原始列表；普通行仍保留键与 owner scopes。
  matcher 发生展开的条目只读，不公开包含展开值的 v1 键前缀；
- 键在列表中而 runtime 仍报 enabled 的 entry 被覆盖为
  `enabled: false`、`disabledReason: 'disabled_by_key'`；PR 1 已合入的 core
  消费会立即强制执行这项持久禁用；
- `allHooksDisabled` / `allHooksDisabledScope` 报告生效的顶层开关及其来源
  作用域（system > 已信任 workspace > user > system defaults）。`disabled`
  仍表示运行时观测值，不预测重启后的状态；
- `disabledScopes` 指出每个禁用项（按键或按非空 `name` 寻址，含 system 与
  system-defaults 作用域解析出的 env 展开名称）的持有者。
  启用时分别写实际持有该键的可写
  作用域，不碰无关文件。系统持有的键只读。session hook 不参与此覆盖。同源
  键冲突标记为 `ambiguous`，界面禁用其开关；DELETE 匹配多条时以 409 拒绝；
- 健康合并保留 child 的 `broken`，不做降级；只有设置位置唯一匹配时，才以
  文件、脚本、跨平台路径与 legacy timeout 静态探测补全 `ok`。
  歧义键不会依据已脱敏数据被上调判定。child 与服务端推导的 health 自由文本，
  以及 circuit breaker 的 `muteMessage`，只要可能带展开值就不在 HTTP 输出
  （包括任何非空的 command `env` 或 HTTP `headers` map，其中可能含展开项）；
  仅在不涉及 exec 参数、matcher 展开、`$` 命令占位、resolver 原文元数据或
  env/headers map 时，才显示 literal shell-form spawn 错误；
- `brokenCount` 统计健康为 `broken` 的 entry。

facade 的 `getWorkspaceHooksStatus` 对 primary 与 qualified 两个 GET 都调用
增强，daemon status 摘要也把 primary runtime 环境传入同一 facade，因此各面
不会漂移。它在读取设置及任何 fallback 之前先投影 child 输入，
异常不会把未处理的 child payload 原样返回。session hooks GET 在响应前也应用
相同投影。被隐藏的值绝不用于推导破坏性身份。

### 写路由

`packages/cli/src/serve/routes/workspace-hooks.ts` 注册：

| 路由                                       | 允许作用域          |
| ------------------------------------------ | ------------------- |
| `PATCH /workspace/hooks/state`             | `user`、`workspace` |
| `DELETE /workspace/hooks`                  | `user`、`workspace` |
| `PATCH /workspaces/:workspace/hooks/state` | 仅 `workspace`      |
| `DELETE /workspaces/:workspace/hooks`      | 仅 `workspace`      |

四个路由都在 `mutate({ strict: true })` 之后。qualified 路由用
`resolveWorkspaceRuntimeFromParam` 解析 runtime，并以
`requireTrustedWorkspaceRuntime` + generation guard 把关；qualified 上的
`user` 作用域以 400（`invalid_scope`）明确拒绝，绝不静默回退 primary
runtime。未信任或 generation 已关闭的 runtime 遵循兄弟 qualified settings
路由的同一失败语义。

`PATCH …/hooks/state` 接受：

- `disableAllHooks: boolean` + `scope` —— 写顶层键，并在热重载时调用
  PR 1（`#19955`）提供的 `Config.setDisableAllHooks`。活 runtime 成功应用时
  返回 `reloaded: true`；冷 daemon 或被策略/安全模式锁定时返回
  `reloaded: false, requiresRestart: true`；
- primary 的 workspace 写入要求信任，否则返回 403。审批哈希只排除非执行类
  禁用元数据（`hooks.disabled` 与单条 `enabled`），不排除任何可执行定义；
- 当前 daemon 在允许写入时由两条 GET 显式返回 `writable: true`；写路由未
  挂载（如 `experimentalPairedEngines`）时返回 `writable: false`。旧 daemon
  缺失此字段时，对话框按只读处理。`user` 作用域写入区分冷兄弟
  （`SessionNotFoundError`）与真实重载失败，不被冷兄弟拉低为 `reloaded: false`；
- `disable: string[]` / `enable: string[]` + `scope` —— 在 `hooks.disabled`
  中增删 `hookKey`（去重保序；启用即移除键）。一键禁用全部失效项就是带全部
  失效键的同一次调用。primary 面上的 `scope: 'user'` 写入与删除还接受可选的
  `environmentWorkspace`（经 `workspaceRegistry` 校验，拒绝未知/非活跃/内部/
  SSH 工作区并返回 400），使非 primary 弹窗能按自身 runtime 环境解析变量并在
  各 runtime 间展开等价 user 键，同时保持 qualified 面绝不写全局文件。

`DELETE …/hooks` 接受 `hookKey` + `scope`（可选 `eventName` 收窄搜索）。精确
删除单条 hook config，而非其 matcher 组：

1. 在 settings 写锁内读取该作用域解析后的 hooks 块，逐条计算 `hookKey`；
2. 找到键匹配（给定 event 时亦匹配 event）的条目；
3. 从原始（`originalSettings`）块的克隆中 splice 掉这一条 config；定义的
   `hooks` 数组变空时清理该定义，事件的定义数组变空时清理该事件键；
4. 写回变更的事件子树（`hooks.<Event>`）：数组在合并时整体替换，空子树写为
   `undefined` 以从磁盘移除该键（整块写 `hooks` 会深合并而保留被删的键）。

读-改-写在与 settings 路由相同的锁内对原始块进行，同组其他 hook、无关配置
与未脱敏的 `env`/`headers` secrets 均被保留；绝不写入脱敏哨兵。未知键答 404
（`hook_not_found`）。

### 热重载与刷新

写盘成功后，路由 best-effort 在当前 runtime 的 bridge 上调用新控制扩展方法
`qwen/control/workspace/hooks/reload`，返回 `reloaded: boolean`（冷 daemon
或旧子进程为 false）。子进程处理器
（`packages/cli/src/acp-integration/hooks-reload.ts`，由 `acpAgent.ts` 以两行
case 委托）对绑定到该工作区根的每个活 config（bootstrap + 活跃会话，按准入
工作区根限定，与 `projectHooksApprove` 一致）镜像 TUI `/hooks` 重载：

1. 等待正在初始化的 hook config 落定；单个失败记录为该 config 的重载失败，
   不阻挡兄弟 config 应用当前设置写入；
2. 原子重载 user/workspace settings 作用域（system 作用域单独重载，管理员
   文件损坏不阻塞用户自己的编辑）；
3. `config.setHooksFromSettings(resolveHookSettingsForConfig(...))`；使用 core
   谓词切换或保留 disable-all hook 系统，策略锁定 runtime 拒绝活切换则返回失败；
4. 为新块重新推导项目 hooks 审批门（`applyProjectHooksApproval`），被编辑的
   项目块在重新审批前保持 pending —— fail-closed，绝不运行未经审批的块；
5. 重载已存在的 `hookSystem`。

路由随后发布 `settings_changed` 工作区事件；Web Shell 会话 provider 递增
`settingsVersion`，触发 hooks 弹窗与总览重新拉取。user 作用域写入还会重载并
通知每个非 primary runtime，各自重新推导生效的 hook 映射。任一 runtime 未能
重载，写盘结果仍保留，响应返回 `reloaded: false`，daemon 仍尝试所有剩余的
runtime。bridge 会把重载转发给存活的兄弟 ACP 分片，并要求每个分片明确确认。
事件发布异常会记日志。

### SDK 与 bridge 类型

- `@qwen-code/acp-bridge`：exec 形式仅用 `commandText` 展示，不传原始
  `args`、`env` 或 `headers`；`hasCustomPath` 只表明 PATH 是否被覆盖。
  `ServeWorkspaceHooksStatus` 增加增强字段；新增 `ServeHookHealthStatus`
  类型与 reload 扩展方法常量。名称、描述、状态消息、模型、条件、prompt
  与 URL 等文本及字符串数组发生展开时，列表展示使用可信 resolver 内部的
  原文元数据。调用方和未信任项目提供的这一元数据会被剥离，且不会进入
  wire。展开后的 matcher 同样展示原文占位符；由于 v1 键前缀包含 matcher，
  该项不公开 `hookKey`，UI 按只读处理（全局总开关仍可用），但内部键与精确
  删除身份不变。HTTP 不公开原始 `disabledHookKeys` 列表；普通行仍保留键及
  精确启用所需的 owner scopes。
- `@qwen-code/sdk/daemon`：对应 `Daemon*` 类型、两个写接口的请求/结果类型，
  以及 `DaemonClient`（primary）与 `WorkspaceDaemonClient`（qualified）上的
  类型化客户端方法。
- 棘轮卫生：SDK 客户端文件与 daemon 类型 barrel 已处体积上限，本 PR 把两块
  内聚内容抽到兄弟模块（客户端尾部的 abort/turn/prompt 自由函数；hooks 诊断
  类型组）并重新导出，把 pin 降到新尺寸；新的请求/结果类型独立成模块并从包面
  重新导出。抽取的辅助函数行为不变。
- SDK 兼容性：为避免列表重新泄露解析后的密钥，公开类型明确移除
  `DaemonCommandHookConfig.env` 和 `DaemonHttpHookConfig.headers`。读取这两个
  可选字段的 TypeScript 调用方需在升级前移除相关访问。

### Web Shell

`WorkspaceHooksDialog` 升级为管理面：

- 顶部控制区：`disableAllHooks` 总开关标明写入目标或系统锁定；存在失效 hook
  且总开关未禁用全部 hook 时显示警告横幅。批量禁用按钮按设置作用域各发一次
  `disable` 请求，仅针对已启用且可写的失效 hook，无符合条件的条目时隐藏；
- 筛选芯片：全部 / 异常 / 已禁用 / 用户 / 项目；
- 单 hook 卡片：健康徽章（`ok` / `warning` / `broken` 与原因文案）、写
  `hooks.disabled` 的启用/禁用 Switch（持久化在事件数组旁，外部重新注入也不会
  恢复启用）、对 `user` / `project` 条目的删除按钮，AlertDialog 二次确认说明将
  从对应作用域设置中永久移除该条目。自动静默（`autoMuted`）的 hook 没有
  `hooks.disabled` 条目，因此其 Switch 无需 `disabledScopes` 即可渲染；切换会
  向其写入作用域持久化 `disable`（与 CLI 开关一致），把熔断状态转为显式禁用；
- user 作用域写入走 primary 路由，workspace 作用域写入走该弹窗工作区的
  qualified 路由；禁用开关面向 settings 来源（user、project、system、
  extensions），session hooks 保持只读（持久列表不作用于临时条目）；删除仍
  仅限 user/project 条目；
- 可选 focus 提示在从统计弹窗打开时高亮匹配 hook 名/事件的卡片。

`HookStatistics` 在弹窗底部增加「管理 Hooks」入口，并在失败执行行提供操作；
两者都为会话所在工作区打开管理弹窗（失败行动作以 hook 名作为 focus 提示）。
执行遥测不携带 command/url，统计行无法在不猜测键的情况下直接一键禁用；
引导式入口是诚实的交互。

`workspaceOverviewModel` 汇总 `brokenCount`，为正时抬高 hooks 芯片的告警
色调，并配本地化 tooltip。

新增交互文案覆盖 EN、zh-CN、zh-TW、ru 和 ar。

## 约束

- 不改 `packages/core/src/hooks/*`；不改 TUI；与已合入的 PR 1 共享完全一致的
  `hookKey`、作用域隔离与健康诊断契约。
- qualified 路由绝不写 user 作用域，绝不回退 primary runtime。
- 写入保留无关配置与原始 secrets；删除在原始块上按位置进行，以管理键
  匹配。
- 文件体积棘轮：新逻辑放新模块；到顶的 SDK 客户端文件与类型 barrel 靠抽取
  缩量；`App.tsx`、`acpAgent.ts`、`workspace-status.ts`、
  `workspace-service/index.ts` 至多增加几行委托。合并 main 收紧了
  `acpAgent.ts` 与 `server.ts` 的上限后，hook wire 序列化器与 settings
  广播助手分别移入 `acp-integration/hooks-wire.ts` 与
  `serve/settings-broadcast.ts`，使两文件回到 pin 之内。
  文档导出渲染器预算与 main 一致：管理文案移入交互-only 文案包后，此前
  迫使重track 的增长已消失（对当时 merge-base `335559b6fc3` 的配对测量：base
  2,193,907 字节，head 2,193,788 字节）。

## 风险

- 管理键与原始块删除映射假设 env 解析保持条目结构（它按位置映射值）。
  registry 跳过的畸形条目不会匹配任何键，无法经此 API 删除（404），这是安全
  结果。
- 静态健康探针优先使用所选 runtime 的 `effectiveEnv` PATH（缺省时回退到
  daemon 进程环境），仍可能与 hook 运行时的自定义 shell 环境不同；结论是
  advisory 诊断，不构成对执行的保证。
- PR 1（`#19955`）现已合入 `main`，`hooks.disabled` 强制拦截与
  `disableAllHooks` 热切换在活会话上即时生效；仅冷 daemon 或策略锁定会话
  返回 `requiresRestart: true`。
- 应用启动时注册管理弹窗。抽取 Tab 焦点助手后，`App.tsx` 低于收紧后的体积上限。

## 验证计划

- 单测：契约向量（键格式、各类型 canonical JSON、健康码）、写构造器（去重
  保序、批量、按位置删除、空定义清理、secret 保留）、路由测试（primary 与
  qualified 边界、未信任/关闭 generation、404、冷 daemon `reloaded: false`）、
  reload 处理器限定、Web Shell 组件测试（开关、批量禁用、删除确认、筛选、
  总览告警）。
- 门禁：`npm run build && npm run typecheck`、受影响包单测、`npm run lint`、
  格式检查、`scripts/tests/ts-file-size-ratchet.test.js`、diff-scoped 测试
  文件体积 evaluator。
- E2E：隔离冷 daemon 探针（改前/改后），覆盖 GET 增强、PATCH state、DELETE
  未知键 404、qualified user 作用域拒绝。

## 验收标准

1. 两个 GET 面返回 `health`、`allHooksDisabled`、开关已设置时的来源作用域和
   `brokenCount`，不公开原始 `disabledHookKeys` 列表。具有安全原文键的条目
   仍可管理；matcher 发生展开，或未标记安全投影的旧 payload（即使携带 key）
   也保持只读。
2. primary 面的 PATCH/DELETE 写 user 或 workspace 作用域；qualified 面以 400
   拒绝 user 作用域，绝不触碰全局文件。
3. 外部写入器把原条目加回事件数组后，持久化的禁用列表依然保留（列表与事件
   数组并列存放），并由 core hook 注册表强制执行（其中 `workspace` 作用域的
   `hooks.disabled` 严格限定于 `project` hooks）。
4. 删除单条 hook 后同组兄弟、其他配置与原始 secrets 完好；空定义被清理。
5. 写入如实返回 `reloaded` 并发出 `settings_changed`；冷 daemon 返回
   `reloaded: false` 且仍持久化。
6. 弹窗渲染全部管理控件且 i18n 完整；统计弹窗可跳转；总览对失效 hooks 告警。
7. 上述门禁在本分支独立通过。

## 修订（评审第 2 轮）

针对 triage 评审与 `53b13ce7` 上的沙箱验证所做的改动：

- **跨 runtime 扇出。** user 作用域写入改动的是所有 runtime 都读的全局文件，
  因此两个写处理器都经同一个写入后助手（`reloadAndPublish`）重载并通知每个
  非 primary runtime，与兄弟 settings 路由的 `updateSiblingSessionWorkflows`
  一致。每个兄弟自行重新推导生效映射；正在排空或已死的兄弟只记日志，不让
  写入失败。workspace 作用域写入仍只有单 runtime 受众。
- **写盘后复查 generation。** `persistOrRespond` 在写入前后各断言一次
  generation，写入途中关闭的 generation 返回 503 而非 200，并跳过重载与广播。
- **managed-host 产物不含 daemon 代码。** managed-host 构建现在对
  `WorkspaceHooksDialog` 打 stub：Java 托管 agent 宿主没有 daemon workspace，
  管理入口在那里根本打不开。这复用转录构建对交互-only 界面已有的 stub 机制，
  使弹窗的 daemon-SDK 导入图不进入 managed-host 产物（零 daemon 运行时标记）。
  若改由会话 provider 注入弹窗，则凡是能到达 provider 的图都会把它拉进来，
  包括 integration typecheck 程序——其 `nodenext` 解析会拒绝共享 `ui/*`
  原语的无扩展名导入。
  _第 5 轮取代：_ 构建期 stub 只清理产物、不清理源码图，而
  `chat-core/boundary.test.ts` 走的正是源码图；改为直接去掉静态导入，
  stub 随之撤回。
- **交互-only 文案包。** `workspaceHooks.*` 与两个管理入口 `hooks.*` 键移入
  `client/components/dialogs/workspace-hooks-messages.ts` 并配转录 stub，
  沿用 daemon-status 文案包的范式。管理文案（含其中的 `settings.json`
  字面量）因此不再进入文档导出渲染器。
- **合并 main 后的棘轮余量。** main 收紧了 `acpAgent.ts` 与 `server.ts` 的
  上限，因此 hook wire 序列化器移入 `acp-integration/hooks-wire.ts`、
  settings 广播助手移入 `serve/settings-broadcast.ts`；两处均为逐字节等价
  搬运。文档导出渲染器预算的重track 撤回：管理文案进入交互-only 文案包后，
  对当时 merge-base `335559b6fc3` 的配对测量为 base 2,193,907 / head 2,193,788 字节，
  main 自己的 pin 即可通过且不触发警告。
- **如实的禁用文案。** 在 PR 1 的 registry 消费落地前，徽章为
  「已禁用（尚未生效）」，开关注释说明该列表只被记录、尚未强制执行；
  EN、zh-CN、zh-TW、ru 四语一致。
- **删除位置守卫。** splice 前要求原始块该位置仍是可键入的 hook。刻意不用
  键相等判定：`${VAR}` 命令在解析前后的哈希本就不同，重算键会误拒合法的
  env 形态删除。
- **覆盖。** provider 级断言统计 source 携带会话的 `workspaceCwd`；
  路由测试覆盖扇出、两个面的写盘后 generation 关闭、死兄弟；写构造器测试
  覆盖原始块位置漂移；文案 parity 与文案契约测试；build-artifact 断言管理
  文案只留在交互入口。

评审第 2/3/4 条（未信任目录、safe mode、合并映射复活）未被沙箱验证复现，
也不适用于本路径：`reloadHooks` 经活 ACP 子进程自己的 `LoadedSettings`
重读，而 `loadSettings` 以 `skipWorkspaceSettings: !workspaceTrusted` 构造
它，且始终传入分作用域；core 的执行访问器在 safe mode 下本就不交出项目
hooks。第 5 条（settings schema 条目）归 PR 1，它把
`DISABLED_HOOKS_SETTING` 加入 `hooks.properties`。

## 修订（评审第 3 轮）

- **保守的解释器旗标脚本探针。** 静态探针曾把解释器后的第一个 token 当作脚本
  路径，导致内联代码形态（`bash -c '…'`、`node -e '…'`）与带值旗标被报
  `missing_script`。现在探针跳过布尔短旗标（`python3 -u x.py`），遇到内联
  代码、stdin、长旗标或带值旗标即停止探测，这些形态报健康。新增 3 条契约
  用例；恢复首 token 捕获的变异体杀 3 条，把 stdin 旗标加回布尔集杀 stdin
  用例。第 4 轮又把 `-O`/`-E` 移出布尔集（bash `-O` 带 shopt 名、ruby `-E` 带
  编码）；新增 3 个形态钉住，加回任一字目即杀。
- **仅 settings 来源的禁用控件。** 临时 session hook 此前仍有禁用 Switch 且被
  计入批量禁用键，但持久 `hooks.disabled` 列表不作用于它们（hooks-core
  registry 豁免 agent 作用域条目）。现在 session 源隐藏 Switch、批量动作排除
  它们、没有可处置的 settings 来源失效 hook 时横幅按钮隐藏；按钮带本地化
  说明：session hook 不被批量动作处置；该说明为可见文本（兼悬浮 title），
  触屏用户可见。2 条组件用例加 1 条 E2E 断言钉住；移除开关门杀只读用例，
  移除批量排除门杀 2 条批量用例。
- **文档纠正。** 热重载段仍描述扇出前的单 runtime 限制，现改为跨 runtime
  扇出；探针旗标语义、session 只读范围、daemon 环境 PATH advisory 均已入文档。
- **307dae4fa08 上的验证。** 全量 build 与 typecheck exit 0；cli 六文件电池
  1687/1687；Web Shell 六套件电池 802/802；SDK hooks 客户端 4/4；生产文件
  体积棘轮 9/9；diff-scoped 测试体积门禁 15 文件限内；managed-host 产物
  0/8 daemon 标记且四个正例齐全；对 merge-base `335559b6fc3` 的配对导出渲染器
  测量 base 2,193,907 / head 2,193,788 字节（main 自己的 pin 通过且不告警）；
  Chromium E2E 3/3、容器 WebKit 移动端 1/1；隔离真实 daemon 探针 17/17
  （双活 ACP 子进程、user 作用域扇出 `reloaded: true`、各 runtime 按 shadow
  重推导、双 runtime 持久键覆盖、双会话流 `settings_changed`、冷 daemon
  `reloaded: false` 且持久化、精确删除保留兄弟/无关配置/secret、空事件清理、
  字面键 env hook 删除、未知键 404、qualified user 作用域 400、重注入覆盖）。
- **环境披露。** Node 26 内置 `localStorage` getter 在未设
  `--localstorage-file` 时遮蔽 jsdom 实现，使一条既有 provider 用例本地红；
  电池以该 flag + 单 worker 跑（802/802）。CI 的 Node 22/24 车道不受影响。
  一条 Chromium E2E 红出现在并发 build 抢满 CPU 期间，无负载复跑不复现
  （3/3，4.9s）。隔离 rig 中工作区目录保持 trust 门禁，project hooks 报
  `pendingApproval`；故持久键覆盖与重注入见证使用 user 源 hook，workspace
  作用域隔离另由路由用例覆盖。macOS 与 Windows 本地未测。

## 修订（评审第 4 轮）

- **exec 形态 secret 不再过 serve wire。** main 的脱敏契约不把原始 exec
  `args` 放进 hook 列表（显示文本优先 `argsForDisplay`）；第 1 轮给 wire 加
  `args` 泄漏了解析后的 secret 值，并使合并后的 `acpAgent` 列表用例红
  （Linux unit 分片及其 ubuntu 聚合门）。wire 现在只带 `commandText`；
  子进程用 registry config 计算 `hookKey`，exec 形态键与 core 契约天然一致；
  serve 增强优先用子进程带来的键，旧子进程回退 wire config（第 6 轮已取消
  该 wire 回退：旧子进程未提供键的 hook 改为只读）。bridge 与 SDK
  command-hook 类型上的死 `args` 字段移除。
- **带值短旗标 `-O`/`-E` 移出布尔集**（发现 1）：`bash -O extglob x.sh`、
  `ruby -E utf-8 x.rb` 报健康；新增 3 个契约形态，加回变异即杀。
- **批量范围说明为可见文本**（发现 3），不再仅悬浮 title，四语齐全；组件与
  E2E 断言钉住。
- **session 只读的 E2E 层真正落地**（发现 2）：第 3 轮 harness/spec 改动在
  提交前被配对测量的 checkout 还原丢失；本轮重新应用、跑通并提交。门禁杀
  数纠正：开关门杀 1 条、批量门杀 2 条。
- **7dac9082f01 上的验证。** 全量 build 与 typecheck exit 0；cli 六文件电池 1688/1688 且此前红的 hooks 列表用例转绿；Web Shell 六套件 803/803；SDK hooks 4/4；棘轮 9/9；diff-scoped 测试体积门禁 15 文件；全 diff lint 0、Prettier 干净；managed-host 0/8 标记且正例齐全；transcript 无 daemon 标记；对 merge-base a9a529b4a5c 的配对导出测量 base 2,194,876 / head 2,194,757（main 已把自己的 pin 重track 到 base；head 低 119 字节、不告警）；Chromium E2E 3/3、容器 WebKit 1/1；第 4 轮 6 个变异全杀且还原逐字节一致；真实 daemon 探针 16/16（dummy 凭据会话起双活 ACP 子进程、无模型调用：user 作用域扇出 reloaded true、各 runtime 按 shadow 重推导、双 runtime 持久键覆盖、双会话流 settings_changed、冷 daemon reloaded false 且持久化、精确删除保留兄弟/无关配置/secret、空事件与空容器 prune、字面键 env hook 删除、exec 形态 wire 脱敏与子进程键奇偶及删除、未知键 404、qualified user 作用域 400、重注入覆盖）。78 条 managed-parent acpAgent 失败在纯 main 对照臂复现（缺 getProjectMemoryOwner mock），属继承、本 PR 不夹带修复。第 4 轮「env 值可原样过 wire」的说法由下面第 5 轮修订取代（env 与 headers 现在完全不过 wire）。第 4/5 轮「78 条继承 managed-parent 失败」的归因撤回：它们只在 serve 会话的 QWEN_CODE_SERVE=1 泄漏进测试进程时出现（managed-parent 路径调用测试 mock 缺少的方法）；清除该变量后套件全绿，与第 5 轮容器 1030/1030 一致。4 条 acp-bridge shutdown 失败仍为 #16771 的真继承（与 env 无关；单文件对照臂）。

## 修订（评审第 5 轮）

- **解析后的 `env` 与 http `headers` 不再过 hooks 管理 wire。** settings 加载
  会在两者内部展开 `${VAR}`，因此列表此前把解析后的 secret 下发到浏览器。
  管理 UI 两个字段都不读，它们也不参与 `hookKey`、health 与删除；core 的
  settings 面本就对同类两字段脱敏（`redactHookSecrets`），而
  `GET /workspace/settings` 根本不服务 `hooks`。序列化器现在省略两者，两条
  workspace 列表期望同步更新，并新增 wire 边界套件以解析态 secret 夹具钉住
  该省略。
- **对第 4 轮披露的更正。** 其为「env 留在 wire 上」给出的理由——「settings
  面本就暴露」——方向相反，在此撤回。第 4 轮「78 条 acpAgent.test.ts 失败属
  继承」的披露在第 5 轮容器中也不再复现：该容器两臂均报 1030/1030。
- **serve 包边界（#19476）。** 第 4 轮把共享键契约放在
  `packages/cli/src/runtime/hooks-key.ts`，触发了 serve 边界门禁：serve 只能
  导入允许清单上的 CLI 模块，而清单只经 #19476 增长。契约现位于
  `packages/serve/src/support/runtime/hooks-key.ts`；serve 管理面与 ACP 子进程
  列表都经 `@qwen-code/serve/support/runtime/hooks-key.js` 导入，#8084 方向
  规则允许该包说明符。旧 CLI 路径直接删除而非留 shim，因为已无导入方。
  `check:serve-boundary` 通过：63 条导入对 63 条清单。
- **源码级 managed-host 边界。** lint 门转绿后，本 head 首次真正跑到单测分片，
  暴露两处 PR 自身的红。`chat-core/boundary.test.ts` 从 `managed-host.tsx`
  走**源码**导入图，仍看到
  `WorkspaceHooksDialog.tsx => @qwen-code/web-shell/daemon-react-sdk`——因为
  第 2 轮的 stub 只在构建期生效。因此 `HookStatistics` 彻底不再导入弹窗：
  由一个不含 daemon 依赖的注册表
  （`components/messages/hook-manage-dialog.ts`）持有组件，daemon app 入口
  （`App.tsx`，本就导入弹窗，且不在 managed-host 与 integration 两个图内）
  负责注册，管理入口仅在已注册时渲染。构建期 stub 及其 vite 接线作为冗余撤回。
  注册表镜像弹窗 props 而非派生——type-only 导入同样会重新进入 integration
  typecheck 程序——改由弹窗自己的套件里一条用例钉住可赋值性。
- **process.env 守卫。** 健康探针经宿主 `PATH` 解析裸可执行名；该访问按守卫
  要求登记进 `allowedProcessEnvAccesses` 并附理由。
- **验证。** cli hooks 电池六文件 70/70（含新增 wire 边界套件）；workspace
  hooks 列表期望通过；`process-env-guard` 3/3；managed-host 源码边界守卫加
  统计与弹窗套件 30/30；App、build-artifact 与整个 messages 目录 77 文件
  2498/2498；全仓 typecheck（含 integration 项目）0 错误；撤掉构建期 stub 后
  managed-host 产物仍 0/8 daemon 标记；棘轮与 Prettier/ESLint 干净。
  变异：重新加回 `env` 打红两条 wire 用例、加回 `headers` 打红一条、还原弹窗
  静态导入打红 managed-host 边界守卫、删掉 `PATH` 登记打红 env 守卫；每次源码
  均逐字节还原。本机 `acpAgent.test.ts` 为 952/1030，78 条失败全部带
  MCP/managed-parent 家族的继承签名 `getProjectMemoryOwner is not a function`
  ——即第 4 轮在纯 main 对照臂复现的同一签名，与本次两字段省略无关（该「继承」
  归因已由下一段修订撤回：这 78 条失败实为 `QWEN_CODE_SERVE=1` 泄漏进测试
  进程导致的本地假红，清除该变量后 1030/1030 全绿）。
  shard 2/2 其余红均属继承：#16771 带来的 4 条 acp-bridge shutdown 用例
  （对齐修复 #20065 未合）与 broker 首选端口用例（#20051 未合）；本 PR
  两个子系统都未触及。

## 修订（评审第 5 轮，接管 idle 并行 WIP）

- **带 secret 字段完全不过 hook wire。** command `env` 与 http `headers` 从
  serve 列表省略（它们携带解析后的 secret）；exec `args` 在第 4 轮已改为保留
  占位符的显示文本。acpAgent 面向 settings 的 hook 列表用 `redactHookSecrets`
  掩码同两字段并在写回时恢复；管理 UI 不读它们（key/health/delete 均不用），
  故无消费者失去数据。新增 `hooks-wire.test.ts` 钉住两处省略与 shell 形态/
  其他类型透传；acpAgent 列表期望同步更新；把 `env` 或 `headers` 加回序列化器
  即杀新用例。
- **并行 WIP 接管。** 一个 idle 并行会话把该硬化以未提交状态留在共享 worktree。
  已审计跨面（UI 不读两字段；公开 bridge/SDK 类型均已移除两字段）、纠正其
  「继承失败不再复现」的无证据声称（仍复现；单用例与单文件对照臂见下），
  并完成验证、提交与推送。
- **d78260ffb9a 的 CI（run 48841408771）。** `Lint & Static` 红 = runner 隔离
  lint HOME 内 `npm audit` ENOLOCK（hz10-11 缓存缺 lockfile）；`Test (ubuntu)`
  与 `Integration Tests (no-AK)` 为聚合门、日志 `SHARDS_RESULT: skipped`——
  级联、无测试信号。同 workflow 稍后跨 PR run 的 Lint 均 success → runner
  缓存瞬时问题。已发起全量重跑且不伴随 push。
- **继承红归因纠正。** 第 4-5 轮报告的 78 条 managed-parent `acpAgent` 失败是
  本地假红：serve 会话泄漏的 `QWEN_CODE_SERVE=1` 激活 managed-parent 路径，
  其 mock 缺 `getProjectMemoryOwner`；清除该变量后套件全绿（1030/1030，与
  第 5 轮容器一致）。4 条 `acp-bridge` shutdown 失败为 #16771 真继承（与 env
  无关；仅还原 `session-control-plane.ts` 到 `6ea8e197c3d^` 即转绿 1173/1173）。
- **228fc93f3ca 上的验证。** 全量 build 与 typecheck exit 0；cli 八文件电池 1694/1694（含 wire 边界与 process-env-guard）；Web Shell 七套件电池 811/811（含 chat-core 源图边界）；serve-boundary + acp-boundary + 棘轮门 45 过 / 1 跳过；SDK hooks 4/4；lint 0、Prettier 干净；managed-host 0/8 daemon 标记且正例齐全；transcript 无 daemon 标记；配对导出 base 2,194,876 / head 2,194,757（merge-base a9a529b4a5c）；Chromium E2E 3/3、容器 WebKit 1/1 于本 head 刷新；真实 daemon 探针 16/16 且整 body 无 secret 断言。第 5 轮增量：command env 与 http headers 完全不过 hook wire（wire 边界用例；加回任一即杀）；hooks 管理弹窗移入 daemon-free 能力注册表、仅 daemon app entry 注册（build-time stub 撤回；chat-core 边界用例钉住源图）；hook 键契约按 serve import 边界门置于 packages/serve/src/support/runtime。归因纠正：78 条 managed-parent 失败为本地 QWEN_CODE_SERVE=1 环境泄漏假红（清除后 1030/1030）；4 条 acp-bridge shutdown 失败仍为 #16771 真继承（单文件对照臂）。d78260ffb9a 的 CI：Lint ENOLOCK 隔离 HOME 缓存瞬时问题加两条聚合门级联；已发起全量重跑。

## 修订（2026-12-13，对抗隐私审计）

- **旧 payload 需要独立的准入边界。** 旧 child 序列化器会发送命令 `env`、
  HTTP `headers` 与已经解析的文本。daemon 原样展开 entry 时，即使新的序列化器
  已经脱敏，这些值仍可能泄漏；而 settings 读取异常时的 fallback 也可能直接返回
  未处理的 child 数据。现在 daemon 在该路径和 session-hook 响应之前统一投影输入。
- **投影证据不是授权输入。** 当前 child 仅在真实序列化器之后写入
  `HOOK_PUBLIC_PROJECTION`，不从 settings 读取，也不根据 `hookKey` 推断。
  未标记 payload 只保留类型明确的事件、来源、启用状态与健康状态，以及协议必需的
  空 command/URL/prompt 字段。文本、matcher、hookId/disabledReason 自由文本、
  mute 诊断和破坏性管理键全部隐藏。marker 在公开响应前剥离，总开关及原有写入、
  generation 守卫不变。旧 key 或被脱敏数据都不能让旧客户端恢复写权限。
- **circuit breaker 诊断同样可能带出 secret。** 真实失败可能把展开后的可执行
  路径写进 mute 原因。现在只要 hook 可能有展开值（包括非空的 command `env` 或
  HTTP `headers` map），或 matcher 已被展开，就不再公开 `muteMessage`。core
  内部仍保留原始错误；不涉及 exec 参数、matcher 展开、`$` 命令占位、resolver
  原文元数据或 env/headers map 的 literal shell-form spawn 错误仍可显示。
  当前投影中的普通 literal command、URL、prompt 仍可展示。
- **回归臂刻意区分信息保留与隐私。** 一臂让带 key 的展开 command/env/header/text
  故意缺少当前 marker；另一臂证明当前 literal 投影仍保留，同时 transport marker
  不泄漏。真实 `spawn` ENOENT 驱动真实 `HookCircuitBreaker`，先证明原始诊断确实
  存在，再检查两个公开状态形状都不再包含它。这些测试不修改原设置、命令身份或
  审批 hash。独立daemon与浏览器场景仍作为单独验收腿运行。

- **运行时校验，而非仅有类型声明。** 后续审计确认，弱校验嵌套设置可能在 timeout
  甚至 command 本身携带展开后的 secret。当前与 legacy 序列化现在都只保留有限数字、
  真实布尔、已知枚举值和对应位置所需的纯字符串数组。未知 event/source/health 枚举
  与复合值均隐藏；空占位不支持 key 或推断出 `ok`。正常 literal 字段仍然保留。

## 后续

- PR 1（`#19955`，已合入）：core 消费 `hooks.disabled`、core `hookKey`/health
  导出与 `disableAllHooks` 热切换；后续可视需要进一步收口 serve 侧静态健康
  助手到 core 实现。
- PR 3：CLI TUI 按同一契约对齐。
- 如需按 hook 聚合执行错误，需要由 hook-lifecycle 遥测喂入的 daemon 侧存储
  （不在本 PR 范围）。

## 修订（跨 runtime 弹窗与信任跟进）

- **保持 session 归属不变。** selected-runtime multiplex 订阅仍然要求在该
  runtime 内查找对应 session；不能借用活动会话 ID 订阅另一个 workspace 的
  事件流。只有连接处于 connected 且拥有活动 session id，并且弹窗展示的
  workspace 与当前 session 一致时，才使用 provider 现成的事件信号。会话尚未
  创建的 workspace、其它 workspace、standalone/Live 连接经由各自的 management
  read route 顺序执行每五秒一次的只读查询，上一轮结束后再排下一轮，绝不将 primary
  session 的订阅当作降级。standalone/Live 连接没有 product workspace cwd，
  不能拿 daemon primary cwd 将弹窗误判为事件驱动刷新场景；它们使用同样的
  串行只读轮询。这明确是轮询兼容行为，不宣称 workspace 级实时 SSE。
- **不可观察或不受支持的通道采用保守降级。** 不把 untrusted secondary
  提升为 primary 订阅，也不把未知旧 transport 当作 scoped observation
  的证据。只读轮询以所选 workspace 为权威；写入、generation、审批与
  runtime 生命周期约束不变。当前 workspace 内，既有信号仍触发立即刷新。
- **审批元数据是有限的可读投影。** untrusted secondary 可能在尚未加载
  hook 条目时报告 `initialized: false`，但仍报告待审批及其 hash 绑定的
  literal 清单。Sidebar 根据这份真实清单提供 Hooks 审批入口，不虚构已经
  初始化的 hook，也不暴露展开后的执行形式。workspace trust 与项目 hook
  的实际执行授权不变。
- **撤销信任也会收窄保留的展示。** untrusted secondary 仅允许读取 Hooks
  facet。信任撤销后，保留的 MCP、skill、extension、channel、context 摘要
  不再显示，包括 header actions 所使用的值；其他管理界面仍保持原有
  trusted-only 门。

## 修订（跨 runtime 身份与错误 envelope 加固）

- **展开 alias 必须能回指原 raw 位置。** Daemon 对每个 runtime 使用该 runtime
  自身环境重新解析用户 raw hooks，不把按请求选择的 snapshot 误当成另一个
  runtime 的 layer。新增 alias 的事件、raw definition index 与 raw hook index
  必须仍对应那个唯一来源；歧义、未命中或 sibling 位置都不展开。这样同一个动态
  hook 可以在各 runtime 的键下禁用，却不会连带禁用恰好解析到同一身份的 literal
  hook。command 删除仍按原 literal 身份处理。
- **除 hook 行外，错误 envelope 也要投影。** 当前和旧 child 的错误都可能包含展开
  后的命令、路径或其他值。公开错误仅保留已知的 `hooks` / `session_hooks` kind、
  `error` status、闭集校验通过的可选 `errorKind`，以及 daemon 自己生成的通用文本。原始错误消息、
  hint、畸形 cell 和未知类别均不外送。非数组的错误 envelope 总会被投影覆盖并
  丢弃，不能经 `...status` 保留。清洗仍在 enrich 之前，fallback 构造也不能
  重新放回原 envelope。runtime 内部诊断、审批 hash 与破坏性 hook 身份均不变。
