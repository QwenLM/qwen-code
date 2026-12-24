# S16：Web Shell 默认会话延迟检出

[English](lazy-worktree.md) | [简体中文](lazy-worktree.zh-CN.md)

## 问题和范围

首发时，在 ACP 知道是否需要工具之前，系统就创建或领取完整检出。默认和显式空请求无法区分。只有未手动选择的 Web Shell 默认隔离才发送 `worktree.lazy: true`。显式、stacked 和旧请求保持现状。不按提示词分类，也不临时使用主仓。

## 设计

- Web Shell 的 `App.tsx` 和 `worktree-create-request.ts` 传递意图。serve 的 `routes/session.ts` 只接纳可信、干净且受支持的默认根，跳过领取和补充预热池。独立预热池原有容量不计入节省。
- core 的 `gitWorktreeService.ts` 和 `lazy-worktree.ts` 在固定提交登记 detached linked worktree。填充索引并为延迟项设置 skip-worktree，保持 Git 状态干净。保留启动输入，否则走完整检出。登记、索引和归属元数据仍占空间。
- 保留初始 cwd 验证、设置、归属与恢复。依赖文件的启动集成运行前完成完整检出。目录上下文说明延迟检出，避免误报空项目。ACP 的 `Session.ts` 在工具批次、斜杠命令和文件引用前等待；桥接层 `session-control-plane.ts` 在准入后拦截直接 shell。沿用原审批。
- 在 linked Git 目录持久化待检出状态。串行物化，校验身份、HEAD 和索引，不强制覆盖已有文件，仅成功后清除待检出状态。冲突或中断后状态异常时拒绝执行，不回退主工作区。

## 准入和生命周期

S16.1 仍要求 `sourceType: default`、无来源 ID、本地 Linux 主检出及默认 `.qwen/worktrees` 根。脏仓、稀疏仓、非常规条目及探测不支持时走原创建流程。只扩展 `lazy-worktree.ts` 和相关 Git 测试，不改变请求或会话协议。S16 仅支持根目录启动文件，排除了含嵌套指令、普通 Git 属性或相对钩子目录的仓库。

- 检查来源仓中 Git 实际使用的钩子位置和目标跟踪文件。相对路径本身不是钩子：Git 可能执行来源仓钩子，cwd 却是新检出。保留原配置，遇到可执行的检出依赖或无法确认的配置则提前完整检出。仅启用按工作树配置扩展不代表开启稀疏检出。
- 由 Git 在各自目录原位检出指令、忽略规则、普通属性和支持的项目技能及代理输入。不把嵌套指令拼入根提示。同目录其他普通文件仍延迟检出。不支持的导入、过滤器或项目集成走完整检出。自定义上下文设置、启动依赖源码的钩子和 MCP、扩展或 LSP 会在会话初始化前触发完整物化。空扩展注册表不算扩展。Web Shell 意图是内部提示，旧服务可忽略。

指向隔离路径的可信文件请求、托管 Git 修改、创建分支和交接也会等待物化。读取 Git 状态不会触发。清理只豁免已验证且省略路径仍不存在的待检出索引。HEAD、索引、链接或启动文件变动及待检出路径冲突会阻止物化。只复用已知启动目录作为父目录。属性转换仍交给 Git，包括 CRLF 和二进制文件。分别验证根和模块 cwd 的作用域，用相同源码树对比检出目录及其 Git 管理目录实际分配的字节数。不支持外部修改 Git 私有元数据。

## S16.2：启动依赖

- core 的 `lazy-worktree.ts` 和 `gitWorktreeService.ts`：Husky 生成的分发器本身不等于业务钩子。只接纳本地相对路径、包装器及辅助脚本与已知版本精确匹配且不存在对应业务脚本的情形。保留一次调用，使用来源钩子路径、目标 cwd、全零旧对象、固定新对象、分支标记及 Git 环境。未知、链接、外部或业务钩子走普通 Git 检出。不改钩子配置。
- serve 的 `support/config/config.ts`：按实际 hook 作用域判断，不看命令名。空配置和持久禁用项无需检出。三类工具事件位于现有 ACP 工具屏障之后。启动、提示提交及其他活跃钩子仍保守处理。只有明确的 HTTP/SSE MCP 连接可在检出前启动；stdio 和未知依赖仍需文件。不改变注册、信任和审批。
- Git 准入及会话启动使用固定决策码，不含路径、命令、钩子或服务器标识、URL。用同一源码树对比隔离的打包浏览器会话，包括实装 Husky、工具钩子、远程 MCP、组合和提前检出对照。不改 UI，不部署。

新会话按会话 ID 在 `<runtime>/debug/daemon/daemon.log` 查 `lazy-worktree: git=`。`deferred:idle-husky` 要求 Husky 9.1.7 两个文件精确匹配且无 `.husky/post-checkout`；未知可执行钩子为 `eager:git-hook`。设置 `QWEN_DEBUG_LOG_FILE=1` 后，在 `<runtime>/debug/<sessionId>.txt` 查第二阶段的 `lazy-worktree: startup=`。`eager:startup-hook` 或 `eager:mcp-local-or-unknown` 会覆盖最初的延迟决定。工具事件不会豁免独立的 `SessionStart` 命令。Git 已完整检出时不再判断启动依赖。

## 验证和限制

使用私有 Git 和独立 daemon。比较纯问答前后文件数、字节数，再验证首次读取、复用、主仓干净及主仓前进后仍读到固定内容。测试冲突、并发需求、重启及提前检出。范围是会话操作，不为外部程序提供虚拟文件系统。检出中崩溃可能需要人工恢复。不增加 UI 控件。
