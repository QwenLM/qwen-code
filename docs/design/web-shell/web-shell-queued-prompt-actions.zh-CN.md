# Web Shell 排队提问操作

[English](web-shell-queued-prompt-actions.md) | [简体中文](web-shell-queued-prompt-actions.zh-CN.md)

## 布局

将插队、删除和编辑并排放在行内，每项操作都只需点击一次。缩小按钮间距，为长提问留出更多空间。显示队列时，`ComposerStatusStack` 的共享外框相对输入框左右各内收 12px。在 `App.module.css` 中，使用 14px 字号和 22px 行高，相邻两行的中心间距为 34px。长文本截断为单行预览。

## 交互与验证

保留现有操作的可用条件、禁用原因、附件处理、回合中投递和排队顺序的规则。验证点击铅笔图标后，只有选中的提问回到输入框，输入框获得焦点。检查窄屏下的按钮是否仍可操作，以及队列下方的目标栏是否与队列共用外框。
