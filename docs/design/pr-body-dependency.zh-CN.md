# A3：PR 正文依赖候选

[English](pr-body-dependency.md) | [简体中文](pr-body-dependency.zh-CN.md)

## 问题与范围

`session-stack.ts` 跳过主干基线。Fork PR 全部指向 `main` 时，无法从分支判断依赖。A3 仅在 `packages/web-shell/client/components/sidebar/` 增加独立的 `pr-body-dependency.ts` 和同目录测试。不改变栈推断，不渲染正文、不执行其中指令，也不持久化正文；现有 PR 面板提供已获取的讨论内容供人工确认。

## 决策

复用 remark 解析，只检查顶层段落和一级列表项中的纯文本行，排除引用、代码、仅 HTML 的块和嵌套示例；空行分隔的 HTML 包裹标签之间的普通 Markdown 段落仍属于顶层段落，可参与解析。仅匹配 `Depends on` 或 `Stacked on`（忽略大小写，冒号可选）后接单个字面引用 `#N`、`owner/repo#N` 或 `https://github.com/owner/repo/pull/N`。允许行首 Markdown 强调声明（`*`、`**`、`_` 或 `__`）、可选的 `Draft,` 和英文句号后的说明。不解释指令，不从普通提及推断。明确标注 `Merge order:` 或 `Stacked — merge order:` 的箭头链（`→` 或 `->`）必须由不重复的同仓引用组成，且以当前编号、`this PR` 或带 `(this PR)` 的标签结尾。裸 `Order:` 子句或声明之后的 `Merge order:` 句子仅用于校验已有候选的一致性；裸 `Order:` 不单独产生候选。只取直接前驱，格式错误或声明冲突时不给候选。

以传入的 GitHub 目标仓库为准，不能用 Fork 来源仓库。仅返回安全正整数 PR 编号或无候选。重复引用去重；冲突、格式错误、跨仓或自引用声明均不按顺序猜选。每个子 PR 独立解析，两个子 PR 可以同指一个上游，不串成链。

## 验收与后续

用定向 Vitest 验证合法写法、排除项、歧义、分叉和原有主干行为。编号可能指向 issue，也可能对应多个会话。PR 面板仅对完整讨论正文、当前可信工作区及当前会话唯一交付匹配的情况展示候选。排除托管模式、内置命令不可用、摘要及过期响应。明确人工确认后刷新讨论，核验上游 PR，并在发送前再次检查上下文。绝不发送正文或降级到普通手动命令。

`/pr depends <delivery-url> <upstream-url> --if-empty` 复用 A2 的 sidecar 锁和归档解析。在锁内复核身份、交付角色、唯一性与数据完整性。已有相同依赖成功但不写入；冲突时要求刷新。拒绝带守卫的清除以及未知参数。手动替换和清除保持原样。验证并发确认、期间手动写入、旧 CLI 拒绝、桌面和手机以及 managed-host 隔离。删除互斥归 A8，仍是独立合入前置。
