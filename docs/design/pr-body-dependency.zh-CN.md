# A3：PR 正文依赖候选

[English](pr-body-dependency.md) | [简体中文](pr-body-dependency.zh-CN.md)

## 问题与范围

`session-stack.ts` 跳过主干基线。Fork PR 全部指向 `main` 时，无法从分支判断依赖。A3 仅在 `packages/web-shell/client/components/sidebar/` 增加独立的 `pr-body-dependency.ts` 和同目录测试。不改变栈推断，不获取、渲染、执行或持久化正文。

## 决策

复用 remark 解析，只检查顶层段落和一级列表项中的纯文本行，排除引用、代码、HTML 块和嵌套示例。仅匹配 `Depends on` 或 `Stacked on`（忽略大小写，冒号可选）后接单个字面引用 `#N`、`owner/repo#N` 或 `https://github.com/owner/repo/pull/N`。允许行首粗体声明、可选的 `Draft,` 和英文句号后的说明。不解释指令，不从普通提及推断。明确标注 `Merge order:` 或 `Stacked — merge order:` 的箭头链（`→` 或 `->`）必须由不重复的同仓引用组成，且以当前编号、`this PR` 或带 `(this PR)` 的标签结尾。只取直接前驱，声明冲突时不给候选。

以传入的 GitHub 目标仓库为准，不能用 Fork 来源仓库。仅返回安全正整数 PR 编号或无候选。重复引用去重；冲突、格式错误、跨仓或自引用声明均不按顺序猜选。每个子 PR 独立解析，两个子 PR 可以同指一个上游，不串成链。

## 验收与后续

用定向 Vitest 验证合法写法、排除项、歧义、分叉和原有主干行为。编号可能指向 issue，也可能对应多个会话。PR 核验、精确选择会话、确认和绑定待 A2，本片无协议或运行时调用方。
