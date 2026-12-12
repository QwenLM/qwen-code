# Hooks 命令行与 TUI 管理

[English](hooks-cli-tui-management.md) | [简体中文](hooks-cli-tui-management.zh-CN.md)

状态：本次改动已实现（Hooks 管理拆分的 PR 3）。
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

### 当前基线上的生效边界

基线版本没有任何地方读取 `hooks.disabled`。core 把 `disabled` 列在
`HOOKS_CONFIG_FIELDS` 里，只是让注册表把它当作非事件键跳过；core 今天唯一认的
开关是顶层 `disableAllHooks`。单条 hook 的生效由 PR 1 对
`packages/core/src/hooks/**` 的改动承载。

因此本次改动持久化单条开关并回报持久化状态，不声称某条 hook 已停止运行。新启动的
进程会读取 `disableAllHooks`；在运行中的会话保存该值时，会明确提示需要重启。
`remove` 则从 settings 文件中删除定义，并重载已经活动的 hook 注册表。

## 目标

- 终端用户无需打开编辑器即可列出、诊断、禁用、重新启用并精确删除 hooks。
- 对话用户通过 `/hooks` 子命令完成同样的事，并就地带起 hook 系统重载。
- 两个弹窗都标记不健康的 hook，并让用户不离开弹窗即可切换单条 hook。
- 每次写入都保留 settings 文件的其余部分：同组 hook、无关键、被修改事件块之外的
  注释与格式，以及外部工具注入的条目。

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

PR 1、PR 2、PR 3 实现同样的三件套，使每条 PR 都能在基线版本上独立构建并过 CI。
PR 1 合入后，本次改动的本地 helper 换成从 core 再导出即可；下面的契约正是让这次
替换成为机械操作的东西。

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

key 从已解析的配置计算，也就是注册表实际运行的那个对象，因此经过环境变量展开的
command 在三条改动里得到同一个 key。

### 持久化开关

- `hooks.disabled?: string[]` 存放被禁用的 hook key 或 hook name。条目去重并
  保留首次出现顺序。所有作用域的列表取并集：任一作用域里存在该条目即禁用该 hook。
- `disableAllHooks?: boolean` 是既有的顶层开关。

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

探测是静态且本地的：它 stat 路径，绝不 spawn 进程，也绝不发请求。

## 提议的改动

### CLI 侧契约模块

`packages/cli/src/config/` 下两个新模块：

- `hook-health.ts` 承载 `HookHealthStatus` 与 `inspectHookHealth`。
- `hook-management.ts` 承载 `computeHookKey`、settings 枚举、禁用列表并集、
  目标解析与 settings 变更。

两者都是新文件，因此没有任何既有大文件膨胀。

#### 健康探测

探测是 core 改动那份实现的逐字本地副本，使三个界面对同一条 hook 给出同一判定；
该改动合入后，本模块换成其 core 导出的再导出即可。

对 command hook，它检查命令文本，并在 exec 形式下检查与命令拼接后的参数：

1. 非 darwin 平台上，该文本中任何位置出现 macOS 风格路径（`/Users/…` 或
   `*.app/Contents/…`）：`broken` / `platform_path_mismatch`，无论该路径是否存在。
   这正是已报告的故障，且优先检查，因为存在性探测只会看到它的症状。判为 broken
   而非 warning，才使 `disable --broken` 能抓到它。
2. exec 形式（`args` 是数组）：绝对路径的 `command` 不存在为
   `broken` / `missing_executable`；当 `command` 是解释器时，其第一个不存在的
   绝对路径参数为 `broken` / `missing_script`。
3. shell 形式：第一个 token 若为绝对路径且缺失，为
   `broken` / `missing_executable`。随后，每个解释器 token（`bash`、`sh`、
   `zsh`、`node`、`python`、`python3`，按 basename 匹配）后跟一个不存在的绝对
   路径 token，为 `broken` / `missing_script`——扫描整行，因此
   `cd x && bash /abs/script.sh` 也被覆盖。
4. core 的 `isLegacyMillisecondHookTimeout` 认可的 command `timeout`：
   `warning` / `legacy_ms_timeout`，复用 core 的阈值而不是重述它。
5. 其余为 `ok`。

切词尊重单引号与双引号，因此带空格的被引号绝对脚本路径按一个路径探测。只探测
绝对路径：裸名字在运行时经 PATH 解析，静态读取无法判定。探测检查存在性，不检查
可执行位。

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

位置正是让删除得以精确的东西。key 从已解析的值计算，而写入必须编辑原始文件，
只要展开过 `${VAR}` 占位符两者就不同。在枚举时记录位置，让变更操作在同一位置
splice 原始配置块，而不是拿 key 去匹配未展开的文本。

畸形定义按注册表的方式跳过展示：非事件键、非数组的定义列表、没有 `hooks` 数组
的定义，以及缺少该类型必需字面量字段的 hook。

#### 目标解析

`resolveHookTarget` 按顺序接受：

1. 精确 hook key；
2. 唯一的 hook key 前缀；
3. 唯一的 hook `name`。

在首个命中的层级上出现多个候选即为歧义错误，列出候选，绝不静默挑选。没有候选
即为未找到错误。精确 key 优先于前缀，因此恰好是另一条 hook key 前缀的 name
不会遮蔽用户粘贴的那个 key。

#### 变更操作

- 禁用列表编辑读取该作用域原始的 `hooks.disabled`，增删条目，再通过
  `settings.setValue` 写回；它只把该路径合并进文件，保留被修改事件子树之外的
  注释与格式。被编辑的事件数组本身可能按常规格式重新序列化。结果为空时
  删除该键，而不是写 `[]`。
- 启用同时移除该 hook 的 key 条目与 name 条目，因为两种形式都会禁用它。随后
  回报任何其他作用域里仍在禁用该 hook 的列表，使一次编辑后依然成立的并集不会
  被报成成功。
- `remove` 在记录的位置从原始定义中 splice 掉一条 hook，当其 `hooks` 数组变空
  时删除该定义，当某事件的定义列表变空时删除该事件键。同组 hook、同组定义、
  无关事件键与其他所有 settings 键都不受影响。System 作用域的 hook 会被拒绝并
  给出解释，因为那个文件属于管理员。
- `disableAllHooks` 在所选作用域写成显式的 `true` 或 `false`。

所有写入都走原始的 `originalSettings` 配置块，绝不走已解析的那份，因此展开后的
secret 绝不会被写回磁盘。状态匹配仍使用已解析条目；启用时逐项配对原始占位符与
其解析值，因此当前解析为该 hook key 或 name 的占位符会被删除，无关占位符则保留
原始文本。每次作用域写入后，都通过原子重读恢复内存中的解析视图，再参与下一次
切换或剩余作用域检查。若重读失败，会按“已成功写入、随后读取失败”报告错误，
不能让后续切换反转，也不能抹去已经保存设置的事实。

### `qwen hooks` 子命令

`packages/cli/src/commands/hooks.tsx` 变成一个要求子命令的 yargs 父命令，沿用
`sessions` 与 `mcp` 父命令的形态。子命令位于
`packages/cli/src/commands/hooks/`：

| 命令                                                            | 行为                                                                                                                 |
| --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `list [--broken] [--json]`                                      | 列出所有 settings 作用域的 hook，含 key、来源、事件、matcher、启用状态与健康状态。`--broken` 只保留 broken/warning。 |
| `doctor [--json]`                                               | 跨作用域健康摘要，每条发现一行，并为每条 broken hook 给出可直接复制执行的禁用命令。                                  |
| `disable <target> [--scope user\|workspace] [--broken] [--all]` | 加入解析出的 key、加入所有 broken key，或设 `disableAllHooks: true`。                                                |
| `enable <target> [--scope user\|workspace] [--all]`             | 移除 key 与 name 条目，或设 `disableAllHooks: false`。                                                               |
| `remove <target> [--scope user\|workspace]`                     | 从定义该 hook 的 settings 文件中删除一条 hook。                                                                      |

开关类命令的 `--scope` 默认 `user`，因为无论文件夹是否受信任，用户文件都可写，
且禁用列表取并集。`remove` 的 scope 可选，默认取定义该 hook 的作用域，按 user
再 workspace 搜索；显式指定 scope 则限定搜索范围。

`--json` 向 stdout 每行写一个 JSON 对象，提示走 stderr，因此管道绝不会收到散文。
人类可读输出在到达终端前对 hook 派生文本做净化，沿用 `sessions list` 的先例。

JSON 文本会转义 DEL、C1 与 U+2028/U+2029 行分隔符。解码后的 key、matcher 与
其他字符串均保持不变，而原始控制字符不会进入终端或破坏 JSONL 的按行边界。每行还带有
`trusted`：未受信任 workspace 的 hook 会为管理目的列出，但其状态是
`enabled: false`、`disabledReason: "untrusted-workspace"` 和 `trusted: false`；
其健康字段仍只是只读诊断。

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
`doctor`、`disable`、`enable`，目标语法与 CLI 相同。每次变更先写 settings，再调用
既有的 `reloadHooksFromSettings`，并以消息回报结果。只有已经存在活动的 HookSystem
时，hook 定义才会在当前进程内重载。在本基线上，Config 初始化之后只保留只读的总
`disableAllHooks` 值，因此保存该值不会更新运行中的开关。无活动 HookSystem，或运行值
与保存值不一致时，会明确报出需要重启会话，不虚报重载完成。更高优先级作用域的
`disableAllHooks: false` 会另作说明；写入成功后的重载失败也会原样回报。

`/hooks doctor` 将完整目标输出为 JSON 字符串，命令解析器解码该带引号参数，而不是
按空白拆分。连续空格、内嵌引号与转义控制字符因此可逆保留，在 slash 命令内部不改变
身份，也不额外引入 shell 引号规则。Config 缺失时会说明设置已保存但无法重载，不再
声称定义已重载。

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

从 TUI 禁用时写入 user 作用域：用户文件在不受信任的文件夹里也可写，而并集意味着
该条目同样能禁用项目或系统 hook。启用时从 user 与 workspace 列表中同时移除 key
与 name 两种形式，绝不修改管理员拥有的作用域；若仍有其他作用域在禁用它，提示会
点名剩余作用域，而不是谎报已启用。会话 hook 不可切换：它们由技能或 SDK 在内存中
注册，没有可持久化的 settings 条目。

切换后弹窗从它刚写入的 settings 重新计算行，因此标记无需关闭弹窗即反映新状态。
两个弹窗调用同一个共享切换 helper，因此写入同一作用域、以同一方式重载并回报
同一结果。

OpenTUI 详情视图本来就带有注册表自身的状态字段，因此持久化开关以其配置键作为
标签，而不是再加一个状态行。健康判定与禁用列表命中按 listing 缓存，不在每次选择
按键时重复同步探测。在 handler 行内，注册表的禁用原因优先；持久化开关只对注册表
仍会运行的行展示。切换键只在当前步骤确有可操作的 hook 行时才被消费。

Ink 先登记切换意图，再让包含最新选择的 commit 执行它们，而不是拿旧 render 捕获的目标
直接持久化。一个批次保留每个请求并依次执行；较早的异步完成不能覆盖最新通知和行
状态。若随后导航离开有效 hook 目标，就不再对隐藏行执行已登记的切换。

OpenTUI 在方向键连发后读取实时游标，而不是旧 render 捕获的索引；同时像 Enter 一样
复核该游标是否仍属于当前已绘制的选择窗口，不能提交用户尚未看见的 hook。两个弹窗宿主都为
每次切换分配序号，较早的异步完成不能覆盖最新通知，也不能用旧结果刷新行。若持久化
完成后重载失败，通知会明确说明已保存，而不是把完整切换误报成写入失败。

## 设计决策与理由

- **本地契约 helper，而不是等 core。** 三条改动都必须能在基线版本上构建。为一个
  版本重复约一百行 key 与健康逻辑，比把三条 PR 串行化更便宜，而 PR 1 合入后换成
  core 导出只是一次再导出。
- **持久化状态，而非运行时声称。** 由于 core 在本基线上不读 `hooks.disabled`，
  消息与标记描述的是持久化开关。声称某条 hook 已停止运行，在 PR 1 合入前是假的。
- **基于位置删除，而非 key 匹配。** key 派生自已解析的值，文件里是原始值。位置
  是唯一在两种读数下都成立的身份。
- **禁用列表取并集。** 它让用户能从自己的文件禁用系统或扩展 hook，而那是用户
  唯一能写的文件。
- **在异平台上 `platform_path_mismatch` 一律判 broken。** 已报告的痛点是 Linux
  上的 macOS hooks。把它们判为 warning 会让它们对 `disable --broken` 不可见，而
  那正是修复已报告案例的唯一命令；而路径在本机恰好存在，也不使该 hook 变得可移植。
- **对称处理可写作用域。** 禁用一律写入 user 作用域；启用会清除 user 与
  workspace 的禁用条目，避免在 hook 仅被 workspace 禁用时反而再写入一条矛盾的
  user 条目。管理员条目若仍在，就如实展示，不修改也不掩盖。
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

- **单条禁用在 PR 1 合入前不生效。** 以描述持久化开关的措辞缓解，并在 PR 正文
  与推荐合入顺序中说明该依赖。
- **PR 1 之后出现两个生效点。** 不存在：本次改动不新增任何生效逻辑，因此 core
  仍是决定某条 hook 是否运行的唯一位置。
- **基于位置的删除面对并发编辑的文件。** 枚举与写入发生在同一次命令调用中，
  针对同一个已加载的 settings 对象。并发外部写入者与 CLI 既有的每次 settings
  写入所面对的暴露面相同。
- **尊重引号但不解释 shell 的切词。** 探测按空白切分并尊重引号，不解释变量展开
  或子 shell 等 shell 语法。它只 stat 自己找到的绝对路径，因此未展开的路径可能
  被漏掉；macOS 路径规则刻意按文本判定，即使该路径在本机存在也报 broken。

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
- `/hooks doctor|disable|enable` 回报清晰结果并重载 hook 系统。
- 两个弹窗都展示健康标记，并能用 `d` 或 Space 切换 hook，Escape 与 Enter 行为
  不变。
- 没有测试触碰真实的 `~/.qwen`。

## 待决问题

- 独立 CLI 的 `doctor` 是否也应报告扩展与会话 hooks。它们在那里不可写，因此本次
  改动把它们留给弹窗与会话内的 `/hooks`。
- 一旦 PR 1 的 core 生效逻辑让 workspace 列表在运行时可观测，TUI 切换是否应提供
  作用域选择。
