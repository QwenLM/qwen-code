# 让失败的 Mod hook 可见

[English](2026-12-29-mod-hook-failures.md) | [简体中文](2026-12-29-mod-hook-failures.zh-CN.md)

状态：已实现。由 #13749 跟踪。

## 问题

Mod 的 hook 如果抛错、超时或返回了错误的形状，会被跳过，链上其余部分继续运行。这样恢复是对的，但只有调试日志会说明。用户看不出一个 Mod 的哪一半没在运行；作者试用自己的 Mod 时，只看到什么都没发生，也不知道原因。为更大的 API 编写的 Mod 经常遇到这种情况：hook 调用了 Qwen Code 没有的 `$` 方法，每次运行都会失败。

## 目标与非目标

目标：

- 用户能按扩展查到：它的 Mod 是否在运行、哪些 hook 在这里永远不会运行、hook 有没有失败。
- 正在开发 Mod 的作者能在失败发生时看到每一种失败。
- headless 运行没有地方可查，所以在输出里报告失败。

非目标：

- 在 Web Shell 的扩展页面显示同样的状态。
- 关掉 hook 一直失败的 Mod，或重启已停止的 worker。
- 改变失败的 hook 的恢复方式。

## 设计

### 什么算失败

失败是指 hook 因为抛错、超时或返回了错误的形状而被跳过，并且它的 `.catch` 没有代为作答。因用户取消而结束的 hook 不算失败。worker 给这类 hook 原本就会写的日志加上标记。加载时，worker 单独发送每个 Mod 中永远不会运行的注册项，其中包括匹配不到当前宿主提供的任何渲染位置的 hook。

`ui.render` hook 每秒会运行很多次。同一种原因在每个会话里计一次，执行 `/clear` 或 `/resume` 后沿用原 worker 时也一样。

### 在哪里显示

终端保持安静：失败不会往对话里写任何东西。扩展的详情页最多增加三行，Ink 和 OpenTUI 都有：

| 行          | 何时出现                    | 内容                                                        |
| ----------- | --------------------------- | ----------------------------------------------------------- |
| `Mod:`      | 扩展带有 Mod，且 Mod 已开启 | `running`，或 `not running: <原因>`                         |
| `Skipped:`  | 有 hook 永远不会运行        | `hooks for ui.key (unknown name), ui.scroll`                |
| `Failures:` | 本会话有 hook 失败          | `3 in this session, last: tool.call hook skipped: Error: …` |

`not running` 涵盖 Mod 未加载、worker 已停止、会话关闭了 hooks，以及同一条链上的 Mod 被禁用或移除。此时详情页只显示运行状态和原因。

有两类读者会被直接告知，走 transcript 日志的同一条路径：

- 链接扩展（`qwen extensions link`）的作者，在任何类型的会话中；
- headless 运行，针对所有 Mod，文本模式写到 stderr，JSON 模式输出 `system/ui_log`。

每种不同的失败只告知一次，每个 Mod 最多十次，因为内容里带有变化部分的消息否则会一直重复。计数和这十次额度在新会话（`/clear`、`/resume`）开始时重新计算。传统 `SessionStart` hook 提供初始消息时，headless 的两轮处理共用这十次额度。批量 JSON 会同时输出首轮的 Mod 日志和最后一轮的回答。调试日志也记录这些失败。

## 风险

- 原本对失败的 hook 不出声的 headless 运行，现在会往 stderr 写一行。stdout 上的回答和退出码不变。
- 这里的状态是当前终端会话所知道的状态。另一个 Qwen Code 进程有它自己的状态。

## 验收

- 在终端里，hook 抛错的已安装 Mod 不会改变对话内容，它的详情页在两种渲染器中都显示次数和最近一次失败。
- 同一个 Mod 从目录链接后，会报告这个失败一次，`/clear` 之后再报告一次。
- `qwen -p` 报告一次，回答 prompt，并以 0 退出。
- 详情页列出被跳过的事件，并给出没有加载的 Mod 的原因。
