# Web Shell 终端预览（T7）

[English](ws-terminal-links.md) | [简体中文](ws-terminal-links.zh-CN.md)

## 问题与范围

daemon 终端输出不可信。手工复制网址或诊断容易丢失上下文，远程 localhost 也可能指向错误机器。不改工具栏、PTY 或资源生命周期。

## 决策

- `TerminalPanel` 和 `TerminalAi` 在现有选区浮层中承载独立的 `TerminalLinks` 操作。选中一个完整目标后按按钮。既不扫描回滚区、拦截拖选，也不因选中发请求或启动外部浏览器。文本区、其浮层及托管终端均不参与抽屉拖动关闭。在共享终端表面上覆盖 xterm 默认的 OSC 8 导航，不信任隐藏目标。
- `App` 绑定已解析的工作区归属和可用预览回调。`ArtifactPanel` 仅向根目录匹配的终端传递，仅活动终端显示操作。会话工作树根目录不一致时禁用文件入口。复用 `parseWebPreviewUrl` 和 Web Preview 本地性检查。远程回环及别名不提供入口，不猜测隧道。
- 绝对和相对文件均经 `workspaceRelativeChangePath` 按解析后的文件根解析（工作区归属根；SSH 工作区使用远端 `ssh.directory`，但预览仍绑定本地工作区身份）。Windows 盘符或 UNC 根下支持相对路径，但拒绝绝对 UNC 目标。操作前显示解析后的工作区目标：启动根目录不是 `cd` 后的实时 Shell 目录。归属缺失不猜测。把可选的、从 1 开始的 `:line[:column]` 单独交给只读 CodeMirror 预览，忽略不存在的行，列最多到行尾。位置会把 Markdown/HTML/表格等富文本预览切到源码模式，但保留图片与文档预览，且只是一次性提示，恢复的标签页不会保留。无文本位置的富预览维持原行为。

## 验收与开放问题

定向测试验证显式操作、选择与复制共存、归属及网址边界、源码定位和仅链接浮层。PR 中的隔离 Chromium 验证覆盖真实浮层、窄屏布局和键盘激活。无需新协议。实时目录跟踪不在范围内。
