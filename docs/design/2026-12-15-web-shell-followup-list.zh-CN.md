# Web Shell 追问列表（S2）

[English](2026-12-15-web-shell-followup-list.md) | [简体中文](2026-12-15-web-shell-followup-list.zh-CN.md)

## 问题与范围

会话记录中点按两行建议就会发送，触屏用户难以事先核对隐藏文字。本次改动覆盖 `FollowupSuggestions.tsx`、局部文案、各建议入口共用的输入框填入资格辅助函数、换行安全的输入框插入、收起输入框的展开接线以及组件/浏览器测试；保持 `useFollowupTranscriptTail` 以及 daemon、输入框、宿主和单条建议的契约。

## 决策

- 正文填入空编辑器并聚焦。已有文字则提示保留草稿，因为即使追加模式也可能替换选区。仅成功填入后消费建议。共享的 `fillComposerSuggestion` 辅助函数负责 shell 模式与草稿守卫，并在写入前展开已收起的输入框，各入口保留自己的流程与文案。
- 输入框插入在派发到 CodeMirror 前将 CRLF/CR 归一为 LF，使插入与光标长度和 `Text.of` 一致，内部换行不会抛异常。
- 独立发送控件保留 `data-web-shell-followup-chip`，用原文和接受回调调用 `selectFollowupChip`。不发送草稿附件。防止重复激活但不永久锁定重试，因为发起提交不代表已受理。
- 忽略（Dismiss all）时会调用 `onCommitFollowup`。收起与显示全文是可逆的整组本地操作，新内容重置状态。整组全文开关切换动作标签且不叠加冲突的 `aria-pressed`；`aria-controls` 将折叠开关关联到始终挂载的列表区域。指针焦点守卫保持输入框焦点，只有焦点原本位于整组内时才归还到编辑器。
- 使用原生按钮、语义色与五种语言的局部文案。

## 验收与开放问题

组件测试检查禁用、焦点归还、重试、五种语言的已渲染文案、草稿保护、展开与共享填入辅助函数。浏览器测试覆盖桌面 CodeMirror 与触屏 textarea 后端的模拟实时轮次、窄屏布局、44px 热区、全文、填入、草稿保留、忽略与精确发送载荷。没有待定的协议问题。
