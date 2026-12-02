# 持久化 Code Mode

[English](persistent-code-mode.md) | [简体中文](persistent-code-mode.zh-CN.md)

## 范围

用 `tools.mode` 选择一种工具调用模式。默认值 `direct` 让模型直接调用工具。`code_mode` 为每次 `exec` 创建新的 JavaScript 沙箱。`repl` 让主会话跨调用保留 JavaScript 对象、函数和词法绑定。在两种 JavaScript 模式下，子代理都使用各自经过筛选的工具，每次调用使用新的沙箱。

每份配置先解析自己的模式，再按原有的作用域优先级合并。同一文件显式设置的 `tools.mode` 优先。旧配置 `tools.codeModeOnly: true` 对应 `code_mode`，同一文件还设置了 `tools.codeModePersistent: true` 时对应 `repl`。`tools.codeModeOnly: false` 对应 `direct`。

## 运行时与归属

Prime Agent 在同一个 Python 命名空间里运行多个单元，由宿主处理内核请求。Fibona 的 Node 实验复用同一个求值上下文，每次接受一个外部单元。Qwen Code 将这两点用于现有的 QuickJS 宿主。[Prime Agent 内核](https://github.com/PrimeIntellect-ai/prime-agent/blob/e955fba0803be8450ade01644e3d8082052ae763/prime-agent-runtime/src/rlm/repl.py) · [Fibona 求值器](https://github.com/FibonaAI/fibona-agent/blob/f3a007fb6316572fafeca3bbc8bb27b68ad0f55a/experiments/repl_agent/node/repl.js)

会话 Config 按需启动并持有一个子进程。各单元在同一个 QuickJS 全局作用域中顺序执行，支持顶层 await。使用 `text()` 或现有媒体函数输出，用 `exit()` 提前结束。通过赋值更新已有的 `let` 绑定。JavaScript 报错时，已完成的修改可能保留。单独提交 `.reset` 单元会清除绑定并保留聊天记录。加载或关闭会话、取消正在执行的单元或宿主退出也会清除内存状态。从磁盘恢复会话时会重新创建求值器。

## 工具调用与验证

主会话的默认 REPL 系统提示给出两次调用的示例。第一次读取 JSON 文件，将解析结果保存在 `rows` 中并输出总数。第二次直接筛选保留的记录，输出错误条数。

恢复会话后，主会话的首个新模型请求会说明历史记录里的绑定已清空。提示跟随新建的求值器，重新加载同一个会话 ID 也会触发。首次启动和上下文压缩不会触发。持久化模式的 `exec` 描述给出同名顶层 `var` 的用法，便于异步初始化失败后重试。

主会话成功压缩后（包括快速压缩），模型仍可复用当前 JavaScript 运行时的绑定。请求会提示变量名，清单最多 200 个标识符、4,096 个 UTF-8 字节，超出时注明省略数量。求值器提供全局名字和已初始化的顶层词法声明，支持解构。单元报错时，如果词法声明与已有全局属性同名，检查它是否初始化可能触发 getter，此时清单会保守地省略该名字。重置或替换求值器会清除提示，全新或空的运行时不提供清单。[Prime Agent 的压缩提示](https://github.com/PrimeIntellect-ai/prime-agent/blob/e955fba0803be8450ade01644e3d8082052ae763/crates/pa-core/src/session_engine/ipython_state.rs#L116-L226)

工具注册表向模型说明当前求值器的行为。每次调用都传入当前可用的工具和经过权限检查的调度器。单元结束时取消未完成的工具调用并清理定时器。源码、CPU、内存、媒体和输出限制继续生效。文件和网络操作仍通过已注册工具进行。

验证异步结果和闭包能跨调用使用，报错后可继续访问已建立的绑定，并发调用按序执行，保留的引用不能调用已撤销的工具，第二个会话从空状态开始。同时检查原有 Code Mode、会话清理、取消、媒体和打包后的 CLI 入口。
