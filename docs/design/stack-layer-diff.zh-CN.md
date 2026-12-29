# PR 详情中的 Stack 当前层 Diff（A6）

[English](stack-layer-diff.md) | [简体中文](stack-layer-diff.zh-CN.md)

## 缺口与范围

PR 详情列出改动文件，有时会截断。仅凭 Stack 位置或非默认基线不能确定上一层 PR。在 `GitHubPrDetailViewContent` 内增加链接，保留文件列表，不增加请求，不改 Daemon、Managed 适配器或 A2 协议。

## 决策

- 通过 `GitHubPrsDialog` 及其内容组件复用 `github-prs-session-links-daemon` 已读取的工作区会话页。Managed 不接收 Daemon 数据。不能因缺少会话（包括分页）判定 PR 独立。
- `PrDiffLinks` 用校验后的 HTTPS PR 身份构造完整 `/files` 链接。比较要求现有 Stack 图中有唯一直接上游，且同工作区同仓库的开放交付 PR 匹配，不依赖评审、兄弟顺序或猜测分支。接受 PR base/head 匹配，或两者目标相同时下游检出分支明确从该上游切出的关系。歧义或已换目标时不提供比较。
- 三点比较方向为上游到选中下游。完整 40 位 head SHA 固定观测快照；PR head 引用跟随推送，也覆盖 fork。head 观测冲突或记录的创建基线不同只提示可能过期，不证明祖先关系。证据缺失不代表最新。两种比较都展示从共同祖先（merge base）到下游 head 的变更。即使两端 SHA 完整也不能证明祖先关系。界面标明这是上下游对比，可能包含其他变更，不进行网络探测，也不据此建议 rebase。

## 验收与后续

覆盖身份、歧义、SHA 缺失和冲突、手机换行、键盘链接、Managed 隔离及文件列表回归。使用隔离数据验证桌面和手机视图。A2 稳定关系契约待定；交接后仅适配证据选择，不改链接策略。
