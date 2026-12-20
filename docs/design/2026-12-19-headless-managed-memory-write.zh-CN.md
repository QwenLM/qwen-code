# 一次性运行中的托管记忆写入

[English](2026-12-19-headless-managed-memory-write.md) | [简体中文](2026-12-19-headless-managed-memory-write.zh-CN.md)

状态：已实现，2026-12-19。修复 #15597。

## 问题

开启托管自动记忆后，以 `default`、`plan` 或 `auto` 审批模式运行的一次性运行（`qwen -p "…"`）仍会在回答之后启动记忆代理，为它们的模型调用付费，却什么也保存不下来。它们发出的每一个 `write_file` 和 `edit` 都被拒绝，于是这次对话的记忆丢失，依赖它的 dream 也会失败，并在下一次运行时重来。

`auto-edit` 和 `yolo` 模式不受影响：同样的运行在这两种模式下能保存记忆。

## 原因

两个机制碰到了一起。

1. `loadCliConfig`（`packages/serve/src/support/config/config.ts`）会拒绝那些需要提示、而此时没人能回答提示的工具：非交互、非 bare、非 ACP、文本输入的运行，在 `default`、`plan` 或 `auto` 模式下会把 `shell`、`monitor`、`edit` 和 `write_file` 放进拒绝列表（`auto-edit` 只有 `shell` 和 `monitor`），除非调用方显式允许了该工具。这些名字与用户自己的规则放在同一张列表上，并作为 `excludeTools` 交给核心的 `Config`。
2. 记忆代理（提取器、两个 dreamer 和 `remember` 工具）在 `createMemoryScopedAgentConfig`（`packages/core/src/memory/memory-scoped-agent-config.ts`）之下运行。它的权限管理器允许在记忆根目录内写入，然后把这个结果与会话的裁决合并，而会话的 deny 高于这个作用域内的 allow。

从第一张列表到第二处检查的整条路径上，没有任何信息说明哪个 deny 来自用户、哪个来自一次性运行规则，所以这个作用域内的管理器无法区分“用户禁止写入”和“这里没人能批准写入”。对主对话而言第二句成立，对记忆代理则不然：在记忆根目录内写入是被直接允许的，从不触发提示。

## 目标

- `default`、`plan` 或 `auto` 模式下的一次性运行，能像 `auto-edit` 的运行一样保存托管记忆。
- 用户配置的任何东西都不失效：deny 规则、`--exclude-tools`、`tools.exclude`、要求询问的规则，以及 hook 添加的会话规则，对记忆代理仍然有效。
- 这次豁免只改变“谁可以被拒绝”。记忆代理可以在哪里写入，仍完全按原来的方式判定。

## 非目标

- 一次性运行的主对话保留它的 deny。`edit`、`write_file`、`shell` 和 `monitor` 在那里照旧被排除，与文档一致。
- 不为任何代理解除 shell 的 deny。项目 dreamer 以 `allowShell` 运行，它的只读命令会被检查，而这些命令在一次性运行中照旧被拒绝。
- 一次性运行究竟该不该启动记忆代理，还是干脆跳过并说明，是本变更不做决定的产品决策。

## 设计

### 宿主记录自己添加的内容

`loadCliConfig` 为一次性运行规则追加名字的同时，也把它们追加到第二张列表 `implicitExcludeTools`。已经出现在拒绝列表里的名字是用户放进去的（`permissions.deny`、`tools.exclude`、`--exclude-tools`），不会被记录。

这条记录绑定在规则上，而不是模式上：传入 `--allowed-tools write_file` 的调用方对 `write_file` 没有隐式 deny，也就不会为它记录任何东西。

### 配置携带它

`ConfigParameters.implicitExcludeTools` 和 `Config.getImplicitExcludeTools()` 把这张列表从 CLI 带到核心。默认为空，其他宿主拿到的就是空：交互会话、ACP、stream-JSON 输入（审批可以通过消息发送），以及任何处于 `auto-edit` 或 `yolo` 的运行。

### 只来自宿主的 deny 视为不存在

在作用域管理器的 `evaluate` 中，得到会话裁决之后，对 `edit` 或 `write_file` 的一个 `deny` 在下列条件全部成立时算作宿主自己的：

- 宿主记录过东西（`implicitExcludeTools` 非空）；
- 匹配到的 deny 规则是记录在案的名字之一。规则按顺序匹配，用户的排在前面，所以当用户拒绝了该工具——用这个名字、用别名（如 `WriteFile`）或用类别（如 `Write`）——被匹配到的是用户的规则；
- 没有文本相同的会话级 deny 规则。`PermissionRequest` hook 可以为会话拒绝某个工具，它的规则先于宿主的被匹配，且不是宿主的。

然后在不计这一个 deny 的前提下重新得出会话裁决：用户的要求询问的规则仍然得到 `ask`，否则为 `default`。作用域内的裁决照旧与这个结果合并。其余所有情形，合并时使用的会话裁决保持不变。

### 什么仍然有效

| 情形                                                                                | 记忆代理得到的裁决 |
| ----------------------------------------------------------------------------------- | ------------------ |
| 一次性 `default` / `plan` / `auto`，写入记忆根目录之内                              | allow（原为 deny） |
| 同样的运行，根目录之外的路径（`src/a.ts`、被排除的另一个根、`pinned/`）             | deny               |
| 同样的运行，设置、`tools.exclude` 或 `--exclude-tools` 拒绝了 `edit` / `write_file` | deny               |
| 同样的运行，用户有要求询问该工具的规则                                              | ask                |
| 同样的运行，hook 为会话拒绝了该工具                                                 | deny               |
| 同样的运行，其他任何工具（`shell`、`monitor`）                                      | 不变               |
| `auto-edit`、`yolo`、交互、ACP、stream-JSON                                         | 不变               |

## 考虑过的替代方案

- **在一次性运行中跳过记忆代理。** 省下了模型调用，却丢掉了记忆，而且与报告者的诉求相反。它还需要一条规则来界定哪些模式算作“无人值守”。
- **让用户传 `--allowed-tools write_file,edit`。** 这连主对话的写入也放开了，比修复本身更宽。
- **让作用域管理器忽略所有会话 deny。** 这会丢掉用户的 deny 规则和 hook。
- **把 deny 改成 `ask`，因为一次性运行本来就会拒绝提示。** 这会改变主对话：这些工具对模型仍然可见，每次调用都失败，而不是根本不存在。

## 约束

- 记录依据的是规则文本。两条文本相同的规则只能靠作用域（是否为会话级）区分，所以 hook 的情形被显式检查。
- `getImplicitExcludeTools` 只在构建作用域配置时读取一次。一次性运行规则在会话开始之前就已确定，所以这张列表在运行期间不会变化。
- 没有这个取值方法的 `Config`（较老的宿主、测试替身）被视为什么都没记录，与相邻的可选取值方法的读法一致。

## 风险

- **比以前更宽：** 记忆代理现在可以在一次性 `default`、`plan` 或 `auto` 运行中写入记忆根目录。这正是交互模式的行为，也是 `auto-edit` 的行为；目标路径检查、对 `pinned/`、归档目录和索引文件的保护，以及 `permissions.deny` 规则，全部照旧生效。
- **符号链接逃逸：** 没有变化。根目录照旧做规范化，离开根目录的路径仍然被拒绝；现有的符号链接测试继续覆盖这一点。

## 验证

- 作用域配置的单元测试覆盖上表的每一行：只来自宿主的 deny 不再阻止根目录内的写入；用户的 deny、空记录、用户要求询问的规则、hook 的会话 deny、根目录之外的路径都保持各自的裁决；豁免不会波及 `shell`。
- 一个 CLI 配置测试固定了宿主在 `-p` 下记录的内容：`default`、`auto-edit`、带 `--allowed-tools write_file`，以及用户拒绝了 `edit` 的情形。
- 一个集成测试用假的模型服务运行真实的 CLI，覆盖四种审批模式：`default`、`plan`、`auto` 和 `auto-edit` 保存了项目记忆文件。当用户设置拒绝 `write_file`（按这个名字或按别名 `WriteFile`）时，`default` 的运行没有。这个测试属于无密钥集成测试通道，因此每个 pull request 都会运行。
- 每个单元用例都对照过一种去掉其所固定行为的修复变体；每一个在对应的变体下都失败。
- 在 `main` 上，这个集成测试在 `default`、`plan` 和 `auto` 下失败，在 `auto-edit` 对照用例和拒绝 `write_file` 的对照用例下通过。
