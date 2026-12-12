# Hooks 核心：持久化禁用、执行期容错与静态健康诊断

[English](hooks-core-disable-and-resilience.md) | [简体中文](hooks-core-disable-and-resilience.zh-CN.md)

状态：已实现（Hooks 管理改进的 PR 1，2026-12-11）。
范围：`packages/core` hooks 子系统，外加 CLI config/schema 接线。Web Shell
管理界面（PR 2）与 CLI TUI 管理界面（PR 3）消费本文定义的契约；本文档是它们的
共享参考。

## 问题陈述

在 Linux daemon 主机上，`~/.qwen/settings.json` 会混入外部工具注入或从 macOS
机器同步来的 hooks。这些条目大多没有 `name` 字段，引用 `/Users/...` 或
`*.app/Contents/...` 这类 macOS 专属路径，并且外部客户端每次重启都会把它们重写
进 `hooks.<Event>` 数组。三个缺口让这件事很痛苦：

1. 唯一的关闭开关是顶层 `disableAllHooks: true`，一刀切关掉所有 hook，且历史上
   需要重启进程。`hooks` 里的 `disabled` 字段虽列在 `HOOKS_CONFIG_FIELDS` 中却
   从未被消费；`HookRegistry.setHookEnabled` 纯内存且要求 `name`，因此无名的注入
   hook 根本无法被寻址。
2. 异步 command hook 非零退出且没有任何输出时（bash 对缺失脚本退出 127），
   `executeCommandHookInBackground` 没有错误对象可报，退化成 `Unknown error`。
   每次发生都经 `<qwen:async-hook-context>` 灌入模型上下文且不去重，于是每次工具
   调用都重复同样的噪音。
3. 没有静态诊断在 hook 运行前告诉用户它已损坏，也没有会话级保护来应对持续失败
   的 hook。

## 现状（改动前）

- `HookRegistry` 把每个合法定义都以 `enabled: true` 加载；`hooks.disabled` 作为
  非事件键被跳过。
- `disableAllHooks` 是只读的 `Config` 字段，仅在启动时消费；schema 标记
  `requiresRestart: true`。
- `AsyncHookRegistry.fail()` 每次失败推一条错误消息，无上限。
- `HooksListingRow` 没有稳定身份、没有健康信息、没有自动静音状态。

## 目标

- 按条持久化禁用单个 hook——包括无名的——跨重启与外部重写生效，凭稳定键或名字。
- 不重启进程实时切换 `disableAllHooks`，在所有受限模式下 fail-closed。
- 让异步 hook 失败可诊断（退出码加 stderr 首行），并阻止相同失败通知刷屏模型
  上下文。
- 对持续失败的非阻塞 hook 在会话内自动静音，绝不触碰阻塞型安全 hook。
- 在每个 listing 行上暴露只读静态健康诊断。

## 范围边界

- 范围内：core hooks 模块、`Config`、CLI `settingsSchema.ts`、
  `hook-settings.ts` 透传验证、CLI 设置监视器热重载接线，以及 openTUI hooks
  对话框中编译强制的 exhaustive-switch 分支与其 i18n 键。
- 范围外：Web Shell UI（PR 2）、CLI `/hooks` TUI 功能（PR 3）、阻塞 hook 执行
  语义的任何变更、任何网络探测。健康诊断是本地的、只读的。

## 共享契约（PR 2 / PR 3 必须对齐）

### 稳定 hook 键

`packages/core/src/hooks/hook-key.ts` 导出 `computeHookKey`：

```
v1:<eventName>:<matcher || '*'>:<sha256(canonicalJson).slice(0, 16)>
```

`canonicalJson` 只覆盖与执行相关的字段：

- `command`：`Array.isArray(args)` 时为
  `JSON.stringify({ type: 'command', command, args })`，否则
  `JSON.stringify({ type: 'command', command })`。
- `http`：`JSON.stringify({ type: 'http', url })`。
- `prompt`：`JSON.stringify({ type: 'prompt', prompt })`。
- `function`：`JSON.stringify({ type: 'function', id: id ?? name ?? 'unknown' })`。

外观字段（description、statusMessage、timeout、name）不改变键。exec 与 shell
两种 command hook 都优先采用配置原文（`commandForDisplay` /
`argsForDisplay`，旧配置回退到 `command` / `args`），因此换一台主目录不同的
机器不会让持久禁用键失效。`isHookDisabledByList` 用 `hooks.disabled` 条目
匹配稳定键或 hook 的非空 `name`。

### 持久化禁用字段

- `hooks.disabled?: string[]`，在 `settingsSchema.ts` 正式声明，
  `MergeStrategy.UNION`（低作用域不能重新启用高作用域禁用的 hook）。
  `HOOKS_CONFIG_FIELDS` 已包含 `disabled`。
- 单条 `enabled?: boolean`，位于 `CommandHookConfig`、`HttpHookConfig`、
  `PromptHookConfig`（默认 `true`）。`false` 让 hook 保持配置但永不执行。
- 注册表在加载时消费两者；设置驱动的持久禁用条目 `enabled = false`，listing
  用 `disabledReason: 'settingsDisabled'`；内存临时禁用则用
  `'registryDisabled'`。
- `HooksListingRow` 新增 `hookKey: string`、`health?: HookHealthStatus`、
  `muteMessage?: string`；`HooksListingDisabledReason` 新增
  `'settingsDisabled'` 与 `'autoMuted'`。

### 静态健康诊断

`packages/core/src/hooks/hook-health.ts` 导出 `inspectHookHealth` 与：

```ts
interface HookHealthStatus {
  status: 'ok' | 'warning' | 'broken';
  code?:
    | 'missing_executable'
    | 'missing_script'
    | 'platform_path_mismatch'
    | 'legacy_ms_timeout';
  message?: string;
}
```

探测只做文件存在性检查与文本检查——绝不执行任何 hook。对 command hook（exec
形式或 shell 形式）：

- `platform_path_mismatch`（broken）：非 darwin 平台上，可执行文件或解释器脚本
  位置中引用 `/Users/` 或 `.app/Contents/`（排除 URL、Windows 盘符路径、无关
  命令参数与注释）。最先检查，因为它是缺失文件症状的根因；即使脚本路径含 glob
  （如 `bash /Users/alice/*.sh`）也会在不展开、不探测文件系统的前提下报告。
- `missing_executable`（broken）：绝对路径可执行文件不存在（exec 形式的
  `command`，或 shell 命令段首个非环境变量赋值的词）。exec 形式绝不套用 shell
  语法过滤，因此带 glob 参数（`--include=*.ts`）的缺失绝对路径仍能被诊断。
- `missing_script`（broken）：`bash/sh/zsh/node/python/python3` 引用的绝对路径
  脚本不存在，包括带空格的引号路径、明确无参/固定元数解释器标志
  （`bash -eu /abs/script.sh`、`bash -o errexit`、`bash --noprofile --norc`、
  `python3 -u`）、`env` / `env -S` 包装、命令中段引用
  （`cd x && bash /abs/script.sh`）以及 exec 形式参数。对任何未识别的解释器或
  `env` 标志（如 `bash --init-file`）、未闭合引号、悬挂或跨行重定向、heredoc、
  命令/进程替换以及未展开 shell 变量（`$VAR`、`${VAR}`），探针一律 fail-closed
  不报错，避免误伤健康命令。
- `legacy_ms_timeout`（warning）：统一走 `describeHookTimeout`，包括数字字符串
  形式的遗留毫秒 timeout，而不只接受数值型 `timeout`。
- shell glob 与花括号在完成纯文本平台路径检查后按被探测的路径 token 跳过
  `existsSync`（因此 `/missing-bin *.txt` 仍可检出 `missing_executable`，而
  `bash /opt/*.sh` 跳过存在性探测）；heredoc 与命令/进程替换则直接跳过静态探测，
  避免在只读诊断里误判运行时展开或执行替换。

非 command hook 报告 `{ status: 'ok' }`。

## 方案（已实现）

### 注册表消费与 reload 语义

`HookRegistry` 通过共享的 `collectDisabledHookEntries` 只对受信任的
system/user 作用域做 UNION。project 的禁用列表单独保存且只作用于 project 自身的
hook，绝不跨作用域关掉用户或系统 hook；扩展也不能提供禁用条目。审批哈希只包含可执行的事件定义——同时剥离顶层 `hooks.disabled` 与嵌套单条
`enabled`（安全前提是 `summarizeProjectHooks` 无论 `enabled` 取值都会展示每条
可执行 hook），因此切换已审核 hook 的启停既不创造审批主体，也不会让已审核的
命令列表失效。加载时，条目在 `enabled === false` 或相应列表命中它时
被禁用（agent 作用域的临时条目忽略该列表，但尊重自身的 `enabled`）；非布尔
`enabled` 会发出校验警告。reload 保持三条不变量：

- 内存启用快照绝不能重新启用被持久禁用的条目（设置优先于快照）。持久禁用归属
  按条目对象（`WeakSet`）追踪，因此同名或无名兄弟条目在 reload 时不会互相串扰。
- 来自设置的禁用不会被当作内存切换记入快照，因此移除列表条目后下次 reload
  会重新启用该 hook。后续 UI（PR 2 / PR 3）需写设置（`hooks.disabled` 或
  单条 `enabled`）再 reload 以跨重启生效。
- reload 抛错时，条目列表、禁用列表与持久禁用追踪三者一并回滚。所有条目的
  内存 reload 快照都使用完整调用身份（`getHookKey`），因此 `if` 变体和同名兄弟
  不会混淆，尽管它们按共享契约仍共用持久 v1 key。唯一同名条目在磁盘内容编辑后
  可按 name 回退继承状态；一旦存在同名兄弟就禁用该回退。

对于 session hook，`SessionHooksManager.getAllSessionHooks(sessionId)` 保持
不过滤，listing 与技能 hook 去重仍能看到 `enabled: false` 条目；执行期访问器与
子代理容器执行门控（`hasEnabledHostHooks`）均检查可执行状态（过滤自身的
`enabled: false` 与持久列表命中项，`trustGated` 决定匹配 project 作用域）。
listing/session status 同样通过 `isSessionHookDisabledBySettings` 判定，
HookSystem 在初始化与每次 reload 时同步这些列表。
`HookSystem.setHookEnabled(nameOrKey, true)` 也能按 name 或稳定 key 清除
session hook 的静音（并拒绝清除被设置持久禁用的条目）；`Config.startNewSession`
仅在真实会话切换时清零熔断、去重签名、缺失命令告警与 HTTP `once` 记录（同 id
resume 不会误清除）。ACP Session 也会把 transport 作用域的可信调用上下文重新绑定
到 `/clear` 后的 Config id，后续 daemon prompt 不会因旧 id 校验而失败；属于其他
session 的上下文仍被拒绝。

### 执行期容错

- `executeCommandHookInBackground` 采用净化后的单行失败明细（`systemMessage`、
  stderr、stdout 或 `Hook exited with code <N>`），不再退化为 `Unknown error`；
  即使重复缺失命令通知被去重抑制，仍向熔断器记入失败结果。
- `AsyncHookRegistry` 按 会话 + 单条 hook 的执行身份（`dedupKey`，未提供时
  回退 name）+ 消息 去重失败通知：首次出现进入模型上下文，相同重复只留在 debug
  日志。超时警告走同一路径。`clearSession` 遗忘该会话的签名，`HookSystem.reload()`
  清空全部签名，确保用户 reload 后若仍失败能收到新鲜通知。
- `HookCircuitBreaker`（新模块）在会话内静音非阻塞 command/http hook：遇到
  确定性缺失错误（spawn `ENOENT`，或 shell 形式退出 127 且 hook 自身的首个
  可执行文件无法解析）立即静音，或连续失败 3 次后静音（阈值可配）。若 shell
  hook 自身的可执行文件存在（例如 `bash audit.sh` 内部调用的命令退出 127），
  则按普通失败计入 3 次阈值，并在静音文案中指明「hook 调用的命令未找到」而非
  误导用户修改正常的 hook 路径。成功清零连击但绝不解开已生效的静音。取消与
  同步退出码 2 阻塞结果不算运维失败（异步退出码 2 不能阻塞，仍计入失败）。
  `HookEventHandler` 在进度/遥测事件与 `if` 求值前跳过已静音 hook，
  `HookRunner.executeHook` 也做防御性跳过并返回无 `output` 的成功结果，避免
  虚增 `stopHookCount` 或产出合成输出；异步结果在后台执行完成时记录，而非启动时。
- Fail-closed 守卫：任何 `onFailure: 'block'` 的 hook 在任何事件上、无论失败
  多少次都绝不自动静音。所有可阻塞事件上的同步 command/HTTP hook——由
  `onFailureNoEffectReason` 判定的全部 8 个事件（`PreToolUse`、`PostToolUse`、
  `PostToolBatch`、`UserPromptSubmit`、`UserPromptExpansion`、`PreCompact`、
  `PermissionRequest`、`TodoCreated`）以及 `Stop`、`SubagentStop`、
  `PostToolUseFailure`、`TodoCompleted`——即使未设 `onFailure: 'block'` 也先验
  豁免自动静音，确保瞬时失败绝不会提前屏蔽随后的 `exit 2` 或 deny 拒绝决策。
  异步 command hook 不能阻塞，在全部 23 个事件上均保持可静音；纯观测事件
  （`Notification`、`SessionStart`、`SessionEnd`、`FileChanged` 等）上的同步
  hook 也保持可静音。其他可静音事件上曾返回明确同步阻塞决定的 key 在显式
  reset/reload 前也受保护，阻塞结果同时清零普通失败连击。function 与 prompt
  hook 同样不合格。每次查询（`isMuted` / `getMuteState`）都会复核
  `isEligible(config, eventName)` 与该阻塞历史做纵深防御。
- 恢复路径：在当前 CLI 中，面向用户的恢复方式是重载 hooks（如运行 `/hooks`），
  会触发 `HookSystem.reload()` 重置熔断器与异步去重签名；`autoMuted` 文案直接
  指向重载 hooks，不承诺 PR 2 / PR 3 才落地的交互按钮。编程接口方面，
  `HookSystem.setHookEnabled(nameOrKey, true)` 同时接受 `name` 与稳定
  `hookKey`，更新内存启用态并清除匹配条目的静音与去重签名。对于设置里
  持久禁用的 hook，启用会被拒绝并告警：必须移除设置项再 reload，不再经内存
  路径暂时越过设置、与 reload 的权威关系相矛盾。

### disableAllHooks 实时切换

- `Config.setDisableAllHooks(disabled)` 实时翻转字段并串行化并发调用。已有
  hook system 时，`HookEventHandler.executeHooks` 与 `hasHooks*` 快路径在每
  个事件上消费 `getDisableAllHooks()`，因此禁用立即停止执行、重新启用即恢复；
  FileChanged 监视路径按新状态刷新。
- 懒启用（尚未构建 HookSystem，且没有正在构造的实例）之前，交互 CLI 的
  SettingsWatcher 与 daemon 的 `workspaceReload` 都先把 Config 捕获的 hook 定义替换为当前 settings，再从同一
  块重建 approval subject 并复用已存的哈希绑定审批决定
  （`Config.setProjectHooksApproval()`）。批准新块绝不会让启动时的旧块获得执行权。
  已有或正在构造的注册表保留已审核定义，直到经过审批门的 `/hooks` reload；
  全局开关绝不能把新块的审批错配给旧注册表。`/hooks` 在 YOLO 下也记录当前
  subject，因此退出 YOLO 不会把旧审批套到替换后的块。未批准/待批准块在启用后
  仍然 withheld。daemon 对 bootstrap Config、每个在建会话 Config 与已发布会话
  都执行这一流程，并读取各会话自己的 workspace 设置，避免主工作区开关串到
  其他工作区；发布前重新读取该 workspace 并再应用一次，覆盖创建时的旧快照。
  审批路由也会 join 正在构造的 HookSystem 后再 reload。`runAcpAgent` 也为
  bootstrap settings 持有 `SettingsWatcher`（在托管关闭、信号退出与连接关闭时释放），
  文件变化时从磁盘重读最新设置并调用共享 `applyHooksReloadToKnownConfigs`，
  因此 daemon/ACP 子进程无需显式 `workspaceReload` 即可热切换 `disableAllHooks`。
- 初始化尚未完成时，setter 记住最新请求值：它立即参与执行门控，并在启动成功后
  收敛到该值，因此 watcher 已启动而 Config 尚在初始化时的编辑不会丢失。
- 启动时跳过了 hook system（`disableAllHooks: true`）的情况下，启用会通过与
  启动完全相同的接线构建它，保留启动时的 `skipFileWatching` 选项，并在初始化
  失败或中途 shutdown 时干净回滚。MessageBus 的 `HOOK_EXECUTION_REQUEST` 订阅
  被抽取到 `packages/core/src/config/hook-execution-bus.ts`，两条路径逐字共享
  （这也让 `config.ts` 缩到行数棘轮之下）。
- Fail-closed：setter 在 shell 执行沙箱、bare 模式、safe 模式、新的
  `disableAllHooksLocked` 策略标志（CLI 为只读 agent 主机与 SSH 工作区设置）、
  托管分发器、跳过 hook 的重放助手、以及 shutdown 期间/之后忽略切换请求。
  初始化完成前则按上一条保留最新请求，绝不直接构建未初始化的 hook system。
- schema 将 `disableAllHooks` 标记为 `requiresRestart: false`；
  `registerDisableAllHooksHotReload`（CLI `hot-reload.ts`，在 `llm.tsx` 中与
  MCP/modelProviders 监听器并列接线）在设置变更时转发合并值。单条
  `hooks.disabled` 编辑在下次 `/hooks` reload 或会话启动时生效——监视器刻意
  不重新注册 project hooks，那必须经过审批门。

### Listing 表面

`buildHooksListing` 为每行计算 `hookKey`，仅当 `includeHealth(config)` 显式返回
true 时才生成只读 `health` 诊断；未提供谓词就跳过探测，因此只读对话框不会
仅为显示列表而访问文件系统。ACP/daemon 状态请求在全部三个路由（`GET /workspace/hooks`、
`GET /workspaces/:workspace/hooks`、`GET /session/:id/hooks`）与 TypeScript SDK
客户端（`DaemonClient` / `WorkspaceDaemonClient`）上均支持 `includeHealth: true`
显式获取并序列化诊断，普通状态调用不探测，避免在未展开、未请求的路径上执行
同步 existsSync（在网络文件系统上尤其重要）。在纯设置路径上消费持久
列表与单条 `enabled`，对 session 行读取不过滤的
`getAllSessionHooks(sessionId)` 使 `enabled: false` 条目保持以
`settingsDisabled` 可见，并把被熔断器静音的条目标记为
`enabled: false, disabledReason: 'autoMuted'` 附带熔断器消息。原因优先级保持
最外层优先：bare > safe > disableAllHooks > 信任 > 审批 > 设置禁用 > 内存开关

> 自动静音。openTUI 对话框的 exhaustive switch 新增 `'settingsDisabled'` 与
> `'autoMuted'` 分支（编译强制），其只读详情页展示 `Key:`（并在存在静音或按需
> 单行健康异常时展示 `Mute:` / `Health:`，列表页仍不触发探测），非交互
> `/hooks list` 也会打印每条 hook 的稳定 `hookKey`；
> i18n 键已加 en、zh、zh-TW、ar、ru（后两者有键对齐测试），其余语言回退英文。

## 设计决策与理由

- **设置驱动的持久禁用用 `'settingsDisabled'`，内存切换仍用
  `'registryDisabled'。** 设置会跨重启存活，故不能把持久禁用描述为「只是本
  会话关闭」；新原因保留了内存临时禁用的原意，并在双语文档与 locale key 中
  指明正确恢复途径。`'autoMuted'` 则专指会话级熔断，恢复靠 reload 而不是改设置。
- **持久键（`computeHookKey`）与会话熔断键（`getCircuitBreakerKey`）分离。**
  `computeHookKey` 按 PR 1/2/3 共享契约刻意省略 `if` 与 `onFailure`；
  `getCircuitBreakerKey` 在 `getHookKey`（含 `if` 与 `onFailure`）前加
  `eventName` 前缀，按事件隔离静音状态并把阻塞变体彻底分开。两种身份严格分离。
- **按消息精确去重，而非限频。** 退出码修复后，相同的运维失败携带相同消息；
  每个签名只发一次比时间窗更简单，且不会静默丢掉变化了的错误。
- **监视器只转发 `disableAllHooks`。** 从监视器做通用 hooks reload 会绕过
  project hooks 审批门；单条禁用条目改由既有 reload 路径消费。
- **健康探测绝不执行。** 存在性检查与文本检查无副作用，listing 可自由渲染。

## 约束

- TypeScript 行数棘轮：`config.ts` 缩小（订阅抽取），其 pin 相应下调。新模块
  远低于阈值。
- 阻塞 hook、托管分发器、受限模式的行为不变。
- 测试绝不触碰真实 `~/.qwen`；夹具使用 `os.tmpdir()` 与
  `Storage.runWithRuntimeBaseDir`。

## 风险

- 健康诊断采用保守 fail-closed 策略：含未识别解释器/`env` 标志、heredoc、
  命令/进程替换或 glob 的 hook 会保守返回 `ok` 而不冒误报风险，因此藏在这些
  结构之后的坏路径不会被静态标出。
- 消息精确去重会压制字节相同的重复，即使底层原因不同；首条通知仍点名失败。
  去重键包含按条执行身份（`dedupKey` / `getCircuitBreakerKey`），因此共享同
  一可执行文件但 `args` 不同的两条 hook（例如两条不同的 `node` 脚本）会各自
  独立报告首次失败。
- 仅 `if` 条件不同的两条 hook 共享同一个 `v1` `computeHookKey`（按上文
  canonical JSON 契约），按键禁用会同时禁用两行。后续 UI（PR 2 / PR 3）如需
  对仅 `if` 不同的变体逐行独立开关，应记录此行为或引入 `v2` 键。内存 reload
  快照键采用无名条目的完整调用身份（`getHookKey`），因此这些变体在 reload
  时不会相互覆盖或丢失内存启用态。
- 静音按设计是会话级的；重启后的会话会重试该 hook。
- 在 `sequential: true` 组内禁用某条 hook 会跳过它对下游 hook 的输入改写；这
  与遵从用户显式关闭开关一致，且 `onFailure: 'block'` 的安全 hook 绝不会被
  自动静音。

## 验证计划

- 新增单测套件（在 PR head 全部通过）：
  - `hook-key.test.ts`：格式、各类型 canonical JSON、matcher/event 区分、外观
    稳定性、列表匹配。
  - `hook-health.test.ts`：每个 code、引号/命令中段/exec 形式路径、平台臂
    （linux/win32/darwin）、warning 优先级、tmpdir 隔离。
  - `hook-circuit-breaker.test.ts`：阈值边界（3 静音、2 不静音）、ENOENT/127
    立即性、连击重置、fail-closed 阻塞 hook 负面见证、不合格类型、reset 语义。
  - `hook-registry-disabled.test.ts`：名字/键/单条禁用、跨作用域 UNION、
    extension 列表、reload 不变量、agent hook 豁免。
  - `hook-runner-resilience.test.ts`：真实 spawn 进程——退出码消息、stderr
    首行、去重、ENOENT 静音并跳过、3 次失败静音、阻塞 hook 负面见证、标记文件
    驱动的连击重置。
  - `hook-system-resilience.test.ts`：reload 重置、手动恢复、以 hook 会创建的
    标记文件见证的实时切换。
  - `hooks-listing-resilience.test.ts`：行上 hookKey/health、autoMuted 原因与
    消息、原因优先级、session enabled:false、纯设置路径。
  - `config-disable-all-hooks.test.ts`：双向实时切换、懒构建、幂等、以及每个
    fail-closed 臂（bare、safe、沙箱、策略锁、skipHooks、初始化前）。
  - CLI：`hot-reload-hooks.test.ts`（转发、默认值、错误 surfaced、审批前替换为
    当前块）、`hook-settings.test.ts`（disabled 透传）。
- 既有套件复跑：整个 `packages/core/src/hooks` 目录、`hookSystem.test.ts`
  （runner double 为新访问器更新）。
- 门禁：`npm run build`、`npm run typecheck`、`npm run lint`、格式检查、
  `scripts/tests/ts-file-size-ratchet.test.js`、以及 diff-scoped 测试文件体积
  门禁。

## 验收标准

- 无名注入 hook 可凭稳定键持久禁用，跨 reload 与重启保持禁用；移除条目即重新
  启用。
- `disableAllHooks` 编辑在运行中的会话生效；受限模式绝不能被 setter 解锁。
- 缺失脚本的异步 hook 报告退出码、在模型上下文中只出现一次、并在会话内自动
  静音；同样失败的阻塞 hook 继续运行并继续阻塞。
- 每个 listing 行携带 `hookKey`；被探测的行携带可选 `health`，UI 可在展开
  行时按需启用。损坏的 macOS 路径 hook 无需执行即被诊断。

## 开放问题 / 后续

- PR 2（Web Shell）与 PR 3（CLI TUI）在本契约上构建管理界面：写
  `hooks.disabled` 的按条开关、健康展示、静音恢复。
- 监视器是否也应为 `hooks.disabled` 编辑触发审批感知的 hooks reload，留给那些
  PR；本 PR 保持审批门完整。
