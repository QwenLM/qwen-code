# Web Shell 追问列表（S2）

[English](2026-12-15-web-shell-followup-list.md) | [简体中文](2026-12-15-web-shell-followup-list.zh-CN.md)

## 问题与范围

会话记录中点按两行建议就会发送，触屏用户难以事先核对隐藏文字。只改 `FollowupSuggestions.tsx`、局部文案与测试；保持 `useFollowupTranscriptTail` 以及 daemon、输入框、宿主和单条建议的契约。

## 决策

- 正文填入空编辑器并聚焦。已有文字则提示保留草稿，因为即使追加模式也可能替换选区。仅成功填入后消费建议。
- 独立发送控件保留 `data-web-shell-followup-chip`，用原文和接受回调调用 `selectFollowupChip`。不发送草稿附件。防止重复激活但不永久锁定重试，因为发起提交不代表已受理。
- 忽略调用 `onCommitFollowup`。收起与显示全文是可逆的整组本地操作，新内容重置状态。整组全文开关避免在重新布局和缩放时测量溢出。使用原生按钮、语义色与五种语言的局部文案。

## 验收与开放问题

组件测试检查禁用、焦点、重试和草稿保护。浏览器测试覆盖模拟实时轮次、窄屏布局、44px 热区、全文、填入、忽略与精确发送载荷。没有待定的协议问题。
