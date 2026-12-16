# Hooks 命令行与 TUI 管理

[English](hooks-cli-tui-management.md) | [简体中文](hooks-cli-tui-management.zh-CN.md)

状态：已随 #19965 合入 main（squash `f6aeb5b4db6e`，2026-12-13）；Hooks 管理拆分的 PR 3。
日期：2026-12-11。

## 问题陈述

从另一台机器复制过来的 hooks 配置块，在早已失效之后仍会持续报错。已报告的案例是
Linux daemon 的用户 `settings.json` 里混入了只在 macOS 上成立的 command hooks：
解释器路径不存在、hook 没有 `name`、外部客户端在删除后重新注入该配置块，而
`async` hook 退化成每次 shell 调用都出现的一行 `Unknown error`。

当前存在三个界面，但没有一个能让用户就此采取行动：

- `qwen hooks` 是一个空壳。它写一行 debug 日志后以状态 0 退出，终端用户既得不到
  列表，也得不到诊断，更无法关闭某条 hook。
- 对话内的 `/hooks` 命令在交互模式打开弹窗，其余模式打印分组列表。它没有
  `doctor`、`disable`、`enable` 子命令。
- 两个 hooks 弹窗（Ink 与 OpenTUI）都是只读浏览器。它们在自己的底部提示里明说
  这一点，并让用户手工编辑 `settings.json`。

因此缺口不是可见性而是操作能力：用户看得见失效的 hook，却仍要手改 JSON、在若干
外观相同的条目里猜哪一条在报错，并且不能惊动配置块的其余部分。

## 现状

- `packages/cli/src/commands/hooks.tsx` 注册 `commandMetadata.hooks`，其 handler
  立即退出。
- `packages/cli/src/ui/commands/hooksCommand.ts` 承载交互模式的弹窗返回、非交互
  模式的列表，以及 `reloadHooksFromSettings`：它原子地重读 user 与 workspace
  作用域、按与启动完全一致的规则重新解析 hook 字段，并重载 hook 系统。
- `packages/cli/src/ui/components/hooks/HooksManagementDialog.tsx` 从 user 与
  workspace 的 settings 配置块、扩展 hooks 与会话 hooks 构造行。
  `HandlerListBody.tsx` 每条 hook 渲染一行；`HookConfigDetailStep.tsx` 渲染单条
  hook 的字段。
- `packages/cli/src/ui/opentui/dialogs-hooks.tsx` 从 core 的 `buildHooksListing`
  构造行，因此已经带有注册表真实的启用状态。
- core 暴露 `isLegacyMillisecondHookTimeout` 用于超时单位告警，暴露
  `describeHookConfig` 用于单行 hook 标识。

### PR 1（#19955）合入后的生效边界

PR 1（`packages/core/src/hooks/**`）现已合入 `main`。core 已消费
`hooks.disabled`（并执行作用域隔离：workspace 层的 `hooks.disabled` 仅作用于
project hooks，绝不跨作用域影响 user、system、extension 或普通 session hook）、
支持单条 `"enabled": false`、导出 `computeHookKey` 与 `inspectHookHealth`，并
通过 `Config.setDisableAllHooks` 支持 `disableAllHooks` 热切换（bare/safe 模式与
策略锁会话 fail-closed）。

因此本 PR 的 `hook-health.ts` 直接再导出 core 的 `inspectHookHealth`，
`hook-key.ts` 将 `computeHookKey` 委托给 core，消除跨包双轨分裂。独立 `qwen hooks`
CLI 负责编辑磁盘 `settings.json`（不声称改变另一个已运行中的独立进程），而
`/hooks` 与两个弹窗在写盘后就地重载当前会话并在允许时热应用 `disableAllHooks`。
单条 `"enabled": false` 在 CLI 与 TUI 均如实展示为已禁用，不会因清理
`hooks.disabled` 而误报“已启用”。

## 目标

- 终端用户无需打开编辑器即可列出、诊断、禁用、重新启用并精确删除 hooks。
- 对话用户通过 `/hooks` 子命令完成同样的事，并就地带起 hook 系统重载。
- 两个弹窗都标记不健康的 hook，并让用户不离开弹窗即可切换单条 hook。
- 每次写入都保留当前 schema 版本 settings 文件的其余部分：同组 hook、无关键、被修改
  事件块之外的注释与格式，以及外部工具注入的条目。仍需 schema 迁移的手写文件会先被
  settings 加载器整体重写，其注释无法保留。

## 范围边界

范围内：独立的 `qwen hooks` 命令及其子命令、`/hooks` 斜杠命令、Ink 与 OpenTUI
hooks 弹窗、CLI 侧共享契约模块、locales 与测试。

范围外，由姊妹改动承载：

- `packages/core/src/hooks/**`（PR 1）：`hooks.disabled` 的运行时生效、单条
  `enabled: false` 形式、async hook 错误容错。
- `packages/cli/src/serve/**` 与 `packages/web-shell/**`（PR 2）：daemon 管理
  路由与 Web Shell 弹窗。

独立 CLI 同样不覆盖：扩展 hooks 与会话 hooks。两者都不在 `settings.json` 里，
CLI 没有可写的文件。弹窗仍会展示它们的健康状态，因为弹窗本来就枚举了它们。

## 共享契约

PR 1 现已合入 `main`：`packages/cli/src/config/hook-health.ts` 直接再导出 core 的
`inspectHookHealth`，`packages/cli/src/config/hook-key.ts` 将 `computeHookKey`
委托给 core 实现，使 CLI、TUI 与 core 共享单一事实源。

### 稳定 hook key

```
v1:<eventName>:<matcher || '*'>:<sha256(canonicalJson).slice(0, 16)>
```

`canonicalJson` 只取决于 hook 类型，绝不取决于展示字段：

| 类型       | 规范化 JSON                                                         |
| ---------- | ------------------------------------------------------------------- |
| `command`  | `{"type":"command","command":…}`，当 `args` 是数组时追加 `"args":…` |
| `http`     | `{"type":"http","url":…}`                                           |
| `prompt`   | `{"type":"prompt","prompt":…}`                                      |
| `function` | `{"type":"function","id": id ?? name ?? "unknown"}`                 |

对 settings 中的 command，摘要按定义位置优先使用原始命令拼写和原始参数。
settings/core 边界显式提供的原始 `argsForDisplay`、`commandForDisplay` 字段仍保持兼容；
已解析值只作为其他调用路径的回退。这样，环境值改变或写入后重载不会改变持久化 key，
而健康检查与 registry identity 仍依据实际解析出的调用。既定 v1 不因为
`if`、`onFailure`、`env`、`shell`、`timeout` 等字段另换摘要，本文档也不把 key
相同当作原始物理定义相同。registry identity 用于折叠运行时重复项，并把展示行
关联到原始来源项，但可能不含 `timeout` 等字段。删除消歧与共享别名检查在
registry 折叠展示行之外保留全部有效原始定义，并比较所选原始 hook 及其定义元数据
的规范化 JSON，因此同组或跨作用域中只改了 timeout 的 sibling 不会被隐藏或默认
选中。两个弹窗与 CLI 通过同一份 raw-aware 关联取得 settings 身份；当运行行不再
匹配当前 settings 条目时，关联返回空而不借用另一条现存 hook 的 key。

### 持久化开关

- `hooks.disabled?: string[]` 存放被禁用的 hook key 或非空 hook name。条目去重并
  保留首次出现顺序。有效作用域列表按 core 的作用域隔离规则取并集：
  `System`/`SystemDefaults`/`User` 条目作用于全部 hook，而 `Workspace` 条目仅
  作用于 `Project` hook 与 `trustGated` 项目技能 hook。
- 单条定义上的 `enabled?: false` 直接禁用该条定义。
- `disableAllHooks?: boolean` 是顶层总开关（在非 bare/safe 且非策略锁会话中经
  `Config.setDisableAllHooks` 支持热切换）。

### 只读健康状态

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

探测是静态且本地的：只检查路径存在性与文本，不要求执行权限，绝不
spawn 进程，也绝不发请求。

## 提议的改动

### CLI 侧契约模块

`packages/cli/src/config/` 下三个新模块：

- `hook-key.ts` 承载稳定身份、目标解析与别名策略。
- `hook-health.ts` 承载 `HookHealthStatus` 与 `inspectHookHealth`。
- `hook-management.ts` 承载 settings 枚举、重复项折叠、删除消歧与 settings
  变更。

小型的 `hook-key.ts` 拆分让身份逻辑独立于 I/O 和删除行为。

#### 健康探测

`packages/cli/src/config/hook-health.ts` 直接从
`@qwen-code/qwen-code-core/hooks/hook-health.js` 再导出 core 的
`inspectHookHealth` 及结果类型，确保 CLI `list`/`doctor`、`/hooks doctor`、Ink
与 OpenTUI 共享同一份只读静态诊断实现，不再与 core 分叉。

对 command hook，core 检查命令文本，并在 exec 形式下检查参数：

1. 非 darwin 平台上，处于**被探测位置**——命令头、`env` 解包后的可执行文件、
   或已识别解释器的脚本参数——的 macOS 风格路径（`/Users/…` 或
   `*.app/Contents/…`）：`broken` / `platform_path_mismatch`，无论该路径是否存在。
   匹配锚定在命令/参数边界，不把 Windows `C:/Users/...` 或 WSL
   `/mnt/c/Users/...` 误判为 macOS。仅作为非解释器参数携带的 macOS 路径
   （如 `cat /Users/alice/notes.txt`）不被探测，保持 `ok`。这一步优先检查，
   因为后续存在性探测只会看到该错误的症状。
2. exec 形式（`args` 是数组）：绝对路径的 `command` 不存在为
   `broken` / `missing_executable`。对解释器，跳过识别出的选项及其操作数后，
   首个非选项参数若为缺失的绝对路径，判为 `broken` / `missing_script`；
   行内代码形式不再探测后续 token。
3. shell 形式：首个 token 若为绝对路径且缺失，为
   `broken` / `missing_executable`。也扫描解释器 token（`bash`、`sh`、`zsh`、
   `node`、`python`、`python3`），包括 shell 命令边界后的位置，并尊重选项与行内
   代码参数。
4. core 的 `describeHookTimeout` 报告为遗留毫秒来源的 command `timeout`：
   `warning` / `legacy_ms_timeout`。也包括数字字符串，使诊断与执行在参数形式上
   保持一致。
5. 其余为 `ok`。

切词尊重单引号、双引号、反斜杠转义和 shell 操作符边界，因此被引号包住、带空格的
绝对脚本路径仍是一个路径，不是伪造的碎片。只探测绝对路径：裸名字在运行时经 PATH
解析，静态读取无法判定。探测检查存在性，不检查可执行位。

超时检查只作用于 command hook，与该 helper 自身声明的适用范围一致；对 `http`
与 `prompt` 而言，大数值是秒，不是遗留毫秒读数。

#### 枚举

`collectManagedHooks(settings)` 遍历三个 settings 作用域，每条 hook 返回一行，
并附带合并后的 `disableAllHooks` 值：

| 作用域      | 来源配置块                    | 可删除 |
| ----------- | ----------------------------- | ------ |
| `System`    | `settings.getSystemHooks()`   | 否     |
| `User`      | `settings.getUserHooks()`     | 是     |
| `Workspace` | workspace 作用域的 `hooks` 块 | 是     |

每行携带 key、事件、matcher、来源、作用域、已解析配置、展示文本、健康状态、
禁用状态，以及它在该作用域事件列表中的位置（定义下标、hook 下标）。

command 的 key 优先原始拼写，健康检查与 registry identity 则使用解析后的视图。
记录的位置将两种视图对应到同一条定义，让变更操作在原始配置块的相应位置 splice，
而不是拿展开后的 key 去匹配文件里的未展开文本。

畸形定义按注册表的方式跳过展示：非事件键、非数组的定义列表、没有 `hooks` 数组
的定义，以及缺少该类型必需字面量字段的 hook。

#### 目标解析

`resolveHookTarget` 按顺序接受：

1. 精确 hook key；
2. 唯一的 hook key 前缀；
3. 唯一的 hook `name`。

精确 key 寻址的是与它匹配的持久化别名。前缀或 name 必须只有一个候选，否则报告
歧义并列出候选；没有候选即为未找到错误。精确 key 优先于前缀，因此恰好是另一条
hook key 前缀的 name 不会遮蔽用户粘贴的那个 key。作用域限制只影响同次删除匹配。

删除还要求完整 key 能寻址可写作用域内的一条定义。不同作用域中共用该 key 的不同
定义，必须指定 scope 或唯一 name；开关语义不允许默认删除其中一份。System 与
SystemDefaults 绝不编辑；如果有相同的可写副本，可以选中那份副本。

#### 变更操作

- 禁用列表编辑读取该作用域原始的 `hooks.disabled`，增删条目，再通过
  `settings.setValue` 写回；它只把该路径合并进当前 schema 版本的文件，保留被修改
  事件子树之外的注释与格式。被编辑的事件数组本身可能按常规格式重新序列化。结果为空时
  删除该键，而不是写 `[]`。仍需 schema 迁移的文件会先被加载器重写，其注释会丢失。
- 行的持久化状态严格按 core 的 `isHookDisabledByList` 读取：只看该行自身的 key 与
  自身非空 name。同 key 兄弟行的 name 既不会让本行读作已禁用，也不会代本行被清除。
- 启用只移除能够安全寻址该 hook 的自身 key 与 name 别名。另一个 key 也共用此 name
  时保留它，避免静默重新启用另一份定义。运行中的 extension/session 候选也参与共享
  name 防护，但它们不会作为 settings 定义被删除。独立的 `qwen hooks enable` 与
  `qwen hooks remove` 无法枚举这些运行时 hook，因此只清理 key 形式条目，并如实提示
  仍保留的 name 条目，而不是删除它。仍在禁用它的作用域会如实报告，不虚报完成启用。
- `remove` 在记录的位置从原始定义中 splice 掉一条 hook，当其 `hooks` 数组变空
  时删除该定义，当某事件的定义列表变空时删除该事件键。同组 hook、同组定义、
  无关事件键与其他所有 settings 键都不受影响。System 作用域的 hook 会被拒绝并
  给出解释，因为那个文件属于管理员。
- `disableAllHooks` 在所选作用域写成显式的 `true` 或 `false`。
- 未受信任工作区的 `hooks.disabled` 不参与有效禁用并集，也不会在自动切换或孤儿
  别名清理时被修改。
- 因为 `hook-approvals` 已从项目 hook 审批哈希中排除非可执行元数据
  `hooks.disabled`，在受信任工作区中编辑 `hooks.disabled` 天然保持已有的
  `approved` 状态且无需改写 `hookApprovals.json`；磁盘上的外部 hook / `env`
  变更以及 `pending` 与 `rejected` 仍受审批门禁保护，绝不被自动批准。
- 删除建议仅在 `name` 非空、不以 `-` 开头、且经 `resolveHookTarget` 确实命中当前
  定义（不被精确 key 或前缀遮蔽）时才回退使用 `name`。

所有写入都走原始的 `originalSettings` 配置块，绝不走已解析的那份，因此展开后的
secret 绝不会被写回磁盘。状态匹配仍使用已解析条目；启用时逐项配对原始占位符与
其解析值，因此当前解析为该 hook key 或 name 的占位符会被删除，无关占位符则保留
原始文本。每次作用域写入后，都通过原子重读恢复内存中的解析视图，再参与下一次
切换或剩余作用域检查。读回失败不会隐去成功写入，也不会隐式反转这次写入。交互式
变更在这种失败后仍调用 reload 回调；“保存成功”“读回失败”“随后 reload 失败”是
三个不同的结果。

### `qwen hooks` 子命令

`packages/cli/src/commands/hooks.tsx` 变成一个要求子命令的 yargs 父命令，沿用
`sessions` 与 `mcp` 父命令的形态。子命令位于
`packages/cli/src/commands/hooks/`：

| 命令                                                            | 行为                                                                                                                 |
| --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `list [--broken] [--json]`                                      | 列出所有 settings 作用域的 hook，含 key、来源、事件、matcher、启用状态与健康状态。`--broken` 只保留 broken/warning。 |
| `doctor [--json]`                                               | 跨作用域健康摘要，每条发现一行，并为每条 broken hook 给出可直接复制执行的禁用命令。                                  |
| `disable <target> [--scope user\|workspace] [--broken] [--all]` | 加入稳定的 v1 key、加入所有 broken key，或设 `disableAllHooks: true`。                                               |
| `enable <target> [--scope user\|workspace] [--all]`             | 移除 key 与 name 条目，或设 `disableAllHooks: false`。                                                               |
| `remove <target> [--scope user\|workspace]`                     | 从定义该 hook 的 settings 文件中删除一条 hook。                                                                      |

开关类命令的 `--scope` 默认 `user`，因为无论文件夹是否受信任，用户文件都可写，
且禁用列表取并集。`remove` 仅在能无歧义寻址可写定义时可省略 scope；显式指定
scope 同时限定查找与删除。不同作用域中共用 key 的不同定义，必须先指定
`--scope` 或唯一 name。

`--json` 向 stdout 每行写一个 JSON 对象，提示走 stderr，因此管道绝不会收到散文。
人类可读输出在到达终端前对 hook 派生文本做净化，沿用 `sessions list` 的先例。

JSON 文本会转义 DEL、C1、U+2028/U+2029 行分隔符与 bidi 控制符。解码后的 key、matcher 与
其他字符串均保持不变，而原始控制字符不会进入终端或破坏 JSONL 的按行边界。每行还带有
`trusted`：未受信任 workspace 的 hook 会为管理目的列出，但其状态是
`enabled: false`、`disabledReason: "untrusted-workspace"` 和 `trusted: false`；
其健康字段仍只是只读诊断。standalone 的 `enabled` 只是 settings 投影，不声称
pending approval 项目 hook 会执行；workspace 行明确携带
`approvalState: "not-evaluated"`。活动会话应由交互 listing 与注册表给出更精细的
运行时审批状态。单条 `hooks.disabled` 的保存不在 CLI 增加执行过滤；调用过滤属于
PR 1。

禁用建议在普通 shell 语法上使用 `escapeShellArg`。Bash 的 key 若含 C0、DEL 或 C1
终端控制字符，则改用带字节或 Unicode 转义的 ANSI-C `$'…'` 形式，使命令求值后还原原始
key，同时不往终端输出控制字符。PowerShell 用反引号转义反引号、双引号和变量插值，
并用固定的 `[char]` 表达式表示控制字符，既不输出原始控制字符，也不依赖 pwsh 专属
转义语法。cmd 参数无法安全粘贴这些控制字符，而 NUL 在任何 shell 下
都不能成为原生进程 argv，因此这两类 key 由 `doctor` 明确要求手工编辑 settings，不再
输出无效命令；其 JSON `disableCommand` 为 `null`。歧义候选提示共用同一套命令参数
生成逻辑，无法表示的 key 会标明不可粘贴，而不会拿净化后的展示文本冒充参数。同理，若 cmd key 含有 `%` 或 `!`，也拒绝给出禁用建议，因为 cmd 即使在双引号内
也可能展开变量，最终把不同的 key 传给程序。

退出码：成功为 0；目标未找到、歧义、被拒绝以及写入失败为 1。`doctor` 即使报告了
broken hook 也退出 0；报告本身就是产物，非零状态会破坏 `doctor --json | jq`。

### `/hooks` 子命令

`hooksCommand.ts` 对裸 `/hooks` 保持当前行为：交互模式弹窗，其余模式列表。它新增
`doctor`、`disable`、`enable`、`remove`，目标语法与 CLI 相同。`remove` 接受
`--scope=user|workspace` 或 `--scope user|workspace`，拒绝歧义的完整 key 删除；scope
读回失败后仍会调用重载回调。每次变更先写 settings，再调用既有的
`reloadHooksFromSettings`，并以消息回报结果。当运行中的 `Config` 允许热切换
`disableAllHooks` 时，`reloadHooksFromSettings` 就地调用 `setDisableAllHooks`
（包括从 `true` 切回 `false` 时延迟拉起 `HookSystem`）。在 bare 模式、safe 模式、
策略锁会话或仍无活动 `HookSystem` 的会话中，变更绝不篡改项目 hook 审批态、绝不
发射审批弹窗事件，并明确回报需要重启会话而不虚报重载完成。更高优先级作用域的
`disableAllHooks: false` 会另作说明；写入成功后的重载失败也会原样回报。

`/hooks doctor` 将完整目标输出为 JSON 字符串，命令解析器解码该带引号参数，而不是
按空白拆分。连续空格、内嵌引号与转义控制字符因此可逆保留，在 slash 命令内部不改变
身份，也不额外引入 shell 引号规则。送入 Inline Markdown 的建议会选择目标中不存在的
codefence，避免反引号或强调符吞掉可复制身份。Config 缺失时会说明设置已保存但
无法重载，不再声称定义已重载。

未知子命令返回用法行，而不是落回弹窗，使拼写错误可见。

重载逻辑从命令移入一个共享的 config 模块，使命令与两个弹窗都经由同一份实现
重载。

### 弹窗升级

两个弹窗对它们已经列出的每条 hook 新增：

- 健康标记（`[broken]` / `[warning]`），详情视图给出原因；
- 持久化的启用/禁用状态，并标注其成因；
- 对选中 hook 的切换，绑定 `d` 与 Space，底部提示点名该按键与它写入的文件。

Ink 弹窗在 handler 列表与 hook 详情视图切换。OpenTUI 弹窗在其 handlers 步与
detail 步切换。导航、Enter 与 Escape 行为不变。

从 TUI 禁用时写入 user 作用域：用户文件在不受信任的文件夹里也可写，且 user 层的
`hooks.disabled` 对项目、用户、系统与扩展 hook 均生效（而 workspace 层的
`hooks.disabled` 仅作用于项目 hook，与 core 的作用域隔离保持一致）。启用时仅从
对该 hook 来源生效的可写作用域移除安全可删的 key 与 name 别名（项目 hook 为 user
与受信任 workspace；用户、系统与扩展 hook 仅为 user），保留另一个不同 key 共用的
name。`/hooks enable` 子命令清理同一组生效可写作用域，并在会话禁止写 workspace
设置时保持该作用域不动、点名它仍在禁用。在定义中直接设置 `"enabled": false` 的 hook 会如实标示，不会因清理
`hooks.disabled` 而误报已启用。绝不修改管理员拥有的作用域；若仍有其他作用域在禁用
它，提示会点名剩余作用域，而不是谎报已启用。会话 hook 不可切换：它们由技能或 SDK
在内存中注册，没有可持久化的 settings 条目。

切换后弹窗从它刚写入的 settings 重新计算行，因此标记无需关闭弹窗即反映新状态。
两个弹窗调用同一个共享切换 helper，因此写入同一作用域、以同一方式重载并回报
同一结果。

OpenTUI 详情视图本来就带有注册表自身的状态字段，因此持久化开关以其配置键作为
标签，而不是再加一个状态行。健康判定与禁用列表命中按 listing 缓存，不在每次选择
按键时重复同步探测。在 handler 行内，注册表的禁用原因优先；持久化开关只对注册表
仍会运行的行展示。切换键只在当前步骤确有可操作的 hook 行时才被消费。

Ink 在每次按键时读取同步 cursor ref，保存该次请求自己的目标，并通过单飞闸门依次
排空队列。这样同批次的多组「移动＋切换」不会在最后一个目标上重复执行。导航离开
选择视图时增加序号；若随后同一批次又收到普通 `d`，不会启动对隐藏 hook 的写入。

OpenTUI 在方向键连发后读取实时游标，而不是旧 render 捕获的索引；同时像 Enter 一样
复核该游标是否仍属于当前已绘制的选择窗口，不能提交用户尚未看见的 hook。两个弹窗宿主都为
每次切换分配序号。每次持久化完成都会递增列表刷新令牌，让行重新读取 settings；只有通知受
序号守卫，较早的异步完成不能覆盖最新通知。若持久化完成后重载失败，通知会明确说明已保存，
而不是把完整切换误报成写入失败。

## 设计决策与理由

- **与 core 共享单一事实源。** PR 1（#19955）已合入 `main`，`hook-health.ts` 直接
  再导出 core 的 `inspectHookHealth`，`hook-key.ts` 将 `computeHookKey` 委托给
  core，消除跨包漂移，同时保持 CLI 侧 settings 写入逻辑独立模块化。
- **如实交代进程与生效边界。** 独立 `qwen hooks` CLI 写盘不声称改变另一个已运行
  的独立会话；交互式 `/hooks` 与两个弹窗就地重载当前 `HookSystem` 并在允许时热
  应用 `Config.setDisableAllHooks`。
- **基于位置删除，而非 key 匹配。** command 身份优先原始拼写，健康检查与执行使用
  已解析的值。定义位置把两种读数连到同一个原始文件条目；共用 key 的不同可写定义
  必须先消歧，不能默认删除其中一个。
- **带作用域隔离的 `hooks.disabled` 并集。** user 作用域条目可禁用 system、
  extension、user 或 project hook；workspace 作用域条目仅作用于 project hook 与
  `trustGated` 项目技能 hook，与 core 的安全边界一致。
- **在异平台上 `platform_path_mismatch` 一律判 broken。** 已报告的痛点是 Linux
  上的 macOS hooks。把它们判为 warning 会让它们对 `disable --broken` 不可见，而
  那正是修复已报告案例的唯一命令；而路径在本机恰好存在，也不使该 hook 变得可移植。
- **按来源区分可写作用域。** 从 TUI 禁用一律写入 user 作用域；启用时仅清除对该
  hook 来源生效的可写作用域（project hook 为 user 与受信任 workspace；user、
  system、extension hook 仅为 user）。管理员条目或单条 `"enabled": false` 若仍在
  生效，就如实展示，不修改也不掩盖。
- **`doctor` 有发现也退出 0。** 报告就是交付物；非零退出会让 JSON 形式在管道里
  不可用。

## 约束

- 不改动 `packages/core/src/hooks/**`、`packages/cli/src/serve/**` 与
  `packages/web-shell/**`。
- CLI 生产代码按子路径导入 core，绝不从包根导入。
- 新模块为 `kebab-case.ts`；既有大文件不膨胀。
- 健康探测不执行任何命令，也不访问网络。
- 每个测试把 settings 文件隔离在临时目录，绝不读写真实的 `~/.qwen`。
- 新测试文件保持在 diff-scoped 体积门禁的建议上限之下。

## 风险

- **与 core 出现两个生效点。** 不存在：本次改动不新增 CLI 侧执行过滤逻辑，因此
  core 仍是决定某条 hook 是否运行的唯一位置。
- **独立 CLI 编辑与另一运行中会话的不同步。** 通过 `doctor` 与 CLI 帮助文案明确
  说明独立命令只持久化设置，待活动会话重载或重启后生效。
- **基于位置的删除面对并发编辑的文件。** 枚举与写入发生在同一次命令调用中，
  针对同一个已加载的 settings 对象。并发外部写入者与 CLI 既有的每次 settings
  写入所面对的暴露面相同。
- **探测不充当 shell 求值器。** 它尊重引号、反斜杠转义与命令/操作符边界，理解
  解释器选项与行内代码形式，但不展开变量、glob、命令替换或 heredoc。无法安全探测的
  形式保持未诊断；它只检查合适绝对路径的存在性，绝不执行。macOS 路径在异平台的
  错误仍是只读文本诊断，即使该路径在本机恰好存在。

## 验证计划

- key 算法的单测（四种类型、exec 形式、matcher 默认值）、健康探测的单测（每个
  code、exec 与 shell 形式、命令行后段的解释器对、严重度优先级）、枚举、目标解析
  （精确、前缀、name、两种歧义形式），以及每个变更操作（去重与顺序、外部条目
  保留、同组 hook 与 secrets 不受影响、空定义清理、system 作用域拒绝）。
- 每个 CLI 子命令的单测，含 `--broken`、`--all`、`--json`、歧义拒绝与退出码。
- `/hooks` 新子命令的单测，含重载调用，以及写入成功但重载失败的路径。
- 两个弹窗的交互测试：标记渲染、切换写入 user 作用域、会话 hook 被拒绝，以及
  Escape/Enter 导航不变。
- `npm run build`、`npm run typecheck`、`npm run lint`、Prettier 检查、受影响
  的 CLI 单测，以及 `scripts/tests/ts-file-size-ratchet.test.js`。
- 用构建后的 CLI 对一个临时 `QWEN_HOME` 做端到端运行，其中含一条 macOS 路径
  hook、一条缺失脚本 hook 与一条遗留超时 hook。

## 验收标准

- `qwen hooks list`、`doctor`、`disable`、`enable`、`remove` 都能在终端工作，
  JSON 形式可被解析。
- `qwen hooks doctor` 点名每条 broken hook，并打印一条粘贴即可用的禁用命令。
- `qwen hooks disable --broken` 一次调用禁用所有 broken hook，且不触碰健康 hook
  与无关 settings 键。
- `qwen hooks remove` 恰好删除一条 hook，保留同组其余项，并在定义变空时删除该
  定义。
- 歧义前缀或 name 被拒绝并给出候选列表。
- `/hooks doctor|disable|enable|remove` 回报清晰结果并重载 hook 系统。不同作用域中的
  同 key 不同定义不会在没有显式 scope 或唯一 name 时被静默选中删除。
- 两个弹窗都展示健康标记，并能用 `d` 或 Space 切换 hook，Escape 与 Enter 行为
  不变。
- 没有测试触碰真实的 `~/.qwen`。

## 待决问题

- 独立 CLI 的 `doctor` 是否也应报告扩展与会话 hooks。它们在那里不可写，因此本次
  改动把它们留给弹窗与会话内的 `/hooks`。
- 既然 core 现已在运行时对项目 hook 生效 workspace 层的 `hooks.disabled`，TUI
  切换后续是否应提供作用域选择。
