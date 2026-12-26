# 在命令行列出已归档会话

[English](sessions-list-archived.md) | [简体中文](sessions-list-archived.zh-CN.md)

## 使用场景

用户归档对话后，有时仍需要查找会话 ID 或标题。增大 `qwen sessions list --limit` 的值也找不到这些会话，因为该命令只读取未归档会话。

## 行为与范围

指定 `--archived` 时，命令行通过 `SessionService.listSessions` 查询归档目录。省略该参数时，仍只列出未归档会话。分页前选定单个目录可以保留原有排序和 `--limit` 的含义。两种模式都隐藏内部代理会话，使用相同的表格和 JSON Lines 格式。查询不会恢复、移动或删除会话文件。

## 验证

在命令行会话列表测试中覆盖该参数，并更新命令参考。验证未归档和已归档会话共存、归档为空以及使用 `--archived --json --limit 1` 的场景。最后一种场景应只向标准输出写入最新的一条符合条件的归档记录。分页提示应写入标准错误。
