# PR 详情中的 Stack 当前层 Diff（A6）

[English](stack-layer-diff.md) | [简体中文](stack-layer-diff.zh-CN.md)

## 缺口与范围

PR 详情列出改动文件，有时会截断。仅凭 Stack 位置或非默认基线不能确定上一层 PR。在 `GitHubPrDetailViewContent` 内增加链接，保留文件列表，不增加外部 GitHub 网络探测。实现复用已有工作区会话与 PR 链接接口（会话页有界分页、在现有 PR-links 响应上增加 `bindingsPartial` 字段，以及 bind/unbind 变更中复用本地已存储 URL）；不增加 A2 依赖协议字段，并保持 Managed 宿主无 Daemon 依赖。

## 决策

- 通过 `GitHubPrsDialog` 及其内容组件复用 `github-prs-session-links-daemon` 已读取的工作区会话页，有界跟随游标并区分 binding 扫描完整性与 verify 链接完整性。Managed 不接收 Daemon 数据。不能因缺少会话（包括分页）判定 PR 独立。
- `PrDiffLinks` 用校验后的 HTTPS PR 身份构造完整 `/files` 链接。要求同工作区同仓库的开放交付 PR 归属唯一（`create` 或 `worktree`，排除 review/verify）。按选中 PR 的 A2 `dependsOnPrs` 中的规范 HTTPS URL 和编号确定唯一上游，即使两者在同一会话或均以 main 为目标。显式关系失效时不借用其他交付、会话创建基线或猜测分支。仅在没有显式元数据时保留原有唯一分支/工作树路径。歧义或已换目标时不提供比较。GitHub 绑定身份只把精确的 `www.github.com` 折叠为 `github.com`；企业主机保留原主机。
- 三点比较方向为上游到选中下游。完整 40 位 head SHA 固定观测快照；PR head 引用跟随推送，也覆盖 fork。head 观测冲突或记录的创建基线不同只提示可能过期，不证明祖先关系。证据缺失不代表最新。两种比较都展示从共同祖先（merge base）到下游 head 的变更。即使两端 SHA 完整也不能证明祖先关系。界面标明这是上下游对比，可能包含其他变更，不进行网络探测，也不据此建议 rebase。

## 验收与后续

覆盖身份、歧义、SHA 缺失和冲突、手机换行、键盘链接、Managed 隔离及文件列表回归。使用隔离数据验证桌面和手机视图。针对 A2 #23009（`33f3ed33fa7d5`）验证多 PR、两端均面向 main、失效引用及仅角色标记的排除逻辑。只有 `dependsOnPrsUpdatedAt` 时间戳而无依赖时，表示显式清除，不根据分支匹配恢复对比。
