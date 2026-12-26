# Managed Agent 扩展包中的 workflow

[English](2026-12-25-managed-extension-workflows.md) | [简体中文](2026-12-25-managed-extension-workflows.zh-CN.md)

状态：第一步已实现；第二、三步是提案，尚未排期。
日期：2026-12-25。Issue：#22290。

## 问题

扩展可以携带 workflow 脚本，放在 `workflows/` 目录，或放在 manifest 的 `workflows`
字段所声明的路径。普通 CLI 和 `qwen serve` 会把它们注册为 `<extension>:<workflow>`。
Managed 包编译器则直接拒绝整个包，包里的 Skills、MCP server 和 Hooks 也因此无法使用。

## 现状

- `compileManagedExtensionPackage` 在所有支持的 manifest 格式中都拒绝非空的
  `workflows` 字段，并拒绝 `workflows/` 下的任何文件。
- 对于 Session 无法完整使用的包，已有上报途径：`degradedComponents` 列出 Runtime
  没有启用的组件（见[内容降级](2026-11-20-managed-extension-content-degradation.zh-CN.md)）。
- Hosted Session 已有 workflow 子 Runtime
  （见[workflow 子 Runtime](2026-10-10-managed-workflow-child-runtime.zh-CN.md)）。
  它只运行内联脚本，脚本里的 agent 没有工具，并且只在没有公开子会话的 Session 中可用。
  它不能运行扩展包里的脚本。

## 目标与范围

第一步，本次实现：

1. 带 workflow 的包可以导入，其他组件照常工作。
2. 明确告知用户 workflow 不会运行：安装前告知一次，Session 应用后再告知一次。
3. 不带 workflow 的包，产物字节与之前完全一致。

不在范围内：运行扩展 workflow，以及 `channels`、`lspServers`、`executor` 和
`outputStyles`。后四项仍然拒绝。

## 方案

### 识别 workflow

manifest 声明了 `workflows`，或者没有该字段但 `workflows/` 目录下直接存在 `.js`
文件，就认为这个包带有 workflow。这与普通 CLI 读取的位置一致。不解析也不执行脚本。

编译器随后在 manifest 的 `components` 中加入 `workflows`，并在 contributions 中写入
`workflows: true`。其他包两处都不出现。脚本与其他文件一样保留在 archive 中。

### 上报

- **安装前：**检查结果会返回 manifest，其 `components` 包含 `workflows`。Web Shell 在组件
  列表下方显示一句话，说明这个包里的 workflow 不会运行。
- **应用后：**Runtime 在该包的 `degradedComponents` 中加入 `workflows`，并由管理快照返回。
  规范顺序为 `agents`、`mcp`、`hooks`、`workflows`。

只接收某个包的 MCP server 的子 Session 不上报 workflow，这与它不上报其他被省略的组件一致。

## 设计决策

- **D1：接受这个包，而不是拒绝。**拒绝会让用户失去包里的所有其他组件。上报则让缺口保持可见。
- **D2：用一个标记，而不是 workflow 列表。**只要 workflow 不运行，就没有代码读取名称或描述。
  解析脚本还会带来新问题：一个有错误的脚本可能阻塞或遮蔽包里的其他内容。检查结果已经列出文件。
- **D3：由 Runtime 上报。**组件是否启用取决于 Runtime，因此它仍是 `degradedComponents`
  的唯一来源。
- **D4：不适用时省略标记。**Runtime 重启后会逐字节比较编译出的 contributions 与已保存的回执。
  新增一个空键会让所有已有 Session 以 `Prepared extension package drifted.` 失败。

## 兼容性与发布

- `schemaVersion` 和 `compilerVersion` 保持为 1。此前发布的所有包，编译出的 manifest 和
  contributions 不变。
- 旧版控制面会拒绝发布含未知组件的 manifest。旧版 Worker 会拒绝编译这样的包，因此应用到
  Session 时会失败。导入带 workflow 的包之前，需要先升级控制面、Harness 和所有 Worker，
  包括 External Worker。
- 回滚后，已应用这类包的 Session 无法加载它。
- 生效的 bundle 必须不超过 64 KiB。支持进程的 Runtime 最多上报 `agents` 和 `workflows`，
  比现有最坏情况 `agents`、`mcp`、`hooks` 更短。不支持进程的 Runtime 可能四项都上报，
  但此时没有生效的 MCP server，仍低于上限。

## 后续步骤

### 第二步：按名称运行 workflow

- 调用方只给出 `<extension>:<workflow>`；脚本来自已固定版本的包，绝不来自请求。
- 脚本必须先放到独立进程中运行。目前它运行在 Harness 进程里，如果脚本在第一个 `await`
  之后进入死循环，整个进程都会停住：沙箱的总时长上限和同步执行上限都不会触发。
- agent 没有工具，与现有 workflow 子 Runtime 一致。
- contributions 需要包含脚本标识。这会改变本步骤写入的标记，因此回执比较必须接受只带标记时
  准备的 Session。

### 第三步：给 workflow 的 agent 提供工具

这需要单独设计权限、审批和恢复。是否需要，取决于用户想运行什么样的 workflow。

## 验证

- 编译器：声明路径的包、使用默认目录的包，以及每种支持的 manifest 格式；`workflows/`
  中只有非脚本文件的包；不带 workflow 的包结果不变；其他不支持的字段仍被拒绝。
- 准备好的 archive：再次编译得到相同结果。
- Runtime：支持与不支持进程时的上报，精确重新准备结果一致，只接收 MCP 的子 Session 不上报。
- bundle 解析器和 Java 快照：接受新值、保持顺序、拒绝未知值。
- API 契约：含 `workflows` 的包 manifest 和快照。
- Web Shell：这句话出现在导入预览和包详情中，并且只对带 workflow 的包显示。

## 验收标准

1. 同时带有 Skills、MCP server、Hooks 和 workflow 的包可以导入并应用，除 workflow 外的
   所有组件都能工作。
2. 检查结果列出 `workflows`，Session 的快照把它上报为已降级。
3. 不带 workflow 的包，编译结果不变。
4. 声明了 `channels`、`lspServers`、`executor` 或 `outputStyles` 的包仍被拒绝。
