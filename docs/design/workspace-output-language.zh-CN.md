# 工作区模型输出语言

[English](workspace-output-language.md) | [简体中文](workspace-output-language.zh-CN.md)

## 问题

Web Shell 的用户命令无法指定工作区。仅修改设置会让会话继续使用旧的语言指令。

## 方案

在 Web Shell 设置页使用工作区设置接口。守护进程为所选可信项目同步 `.qwen/output-language.md`，并通知该运行时的 ACP 会话重新加载指令。清空输入表示 `auto`，重置则恢复继承。用户设置和 CLI 启动不得将项目偏好写入全局文件。显示翻译保持用户级限制。

## 验收

在两个项目中分别验证保存、重启、重置和当前会话刷新。检查全局文件和另一项目保持不变，拒绝覆盖手写规则。无待定问题。
