# 交付 PR 的显式依赖

[English](pr-dependency-a2.md) | [简体中文](pr-dependency-a2.zh-CN.md)

## 问题与范围

同会话有多条 PR 时，`dependsOnSessionIds` 无法指明两端 PR。保留原会话边与分支推断，二者独立。不做正文发现、生命周期决策、状态聚合、Compare UI 或新增 Daemon 端点。

## 契约与流程

`SessionPr`、`SessionPrInfo` 和 `DaemonSessionPrInfo` 在下游绑定上携带 `dependsOnPrs?: readonly { number: number; url: string }[]`。采用规范 HTTPS pull URL（主机、所有者、仓库及正整数编号），身份不区分大小写，禁止凭据与查询参数。A2 为每条交付写一个上游，不设置会话默认值。

`/pr depends <delivery-url> (<upstream-url> [--if-empty] | clear)` 在 core sidecar 锁内仅更新已有 create/worktree 绑定，先规范化命令输入的 token，并按规范 PR 身份匹配已存绑定。受保护的 `--if-empty` 模式见 [A3：PR 正文依赖候选](pr-body-dependency.zh-CN.md)；手动设置和清除语义保持不变。拒绝非 HTTPS 或非 pull request 路径（如 GitLab/Aone）、review/verify、自依赖、归属歧义、交付缺失及存储不可读。绝不创建或替换绑定。`/pr` 列出依赖。忽略畸形依赖元数据，不丢失其他绑定。同 PR 重绑在拼写有效时保留其已存 URL 与依赖边；切换仓库不继承二者。写入依赖会刷新独立的依赖更新时间而不改变绑定时间，因此较新的设置或清除在拆分 sidecar 合并中胜出；时间戳相同时保留已有依赖边。ACP 对账及目录摘要以磁盘依赖为准，包括清除，不取决于 GitHub 快照新旧。

归档和恢复时采用与编辑依赖相同的 PR 地址匹配规则，兼容已存的 `/files` 和 `.diff` 变体。即使上游从未设置过依赖，目录也会返回优先级更高的来源。若任一副本带有 review 或 verify 角色，该绑定不参与归属判定。

Web Shell 主聊天和分栏将 `depends` 交给内置 CLI，不尝试元数据重绑。Web Shell `session-stack.ts` 在同工作区索引符合条件的 PR 归属。唯一匹配才产生 Stack 边，绝不按裸编号回退。由于关系图使用会话 ID，统计全部归属后，若任一端的 ID 有歧义，则跳过该边。沿用现有防环机制。目录不完整可能缺边。

本片不扩展托管 Managed 的 Java `WebShellSessionPr` 记录。其容忍并丢弃该可选字段，因此托管会话在后续同步该镜像记录前不展示显式依赖边。

## 验收与开放问题

验证隔离 CLI 设置、列出及清除，拆分 sidecar 的归档与恢复、桥接合并、多 PR、排除评审、跨仓同号、重复归属、跨工作区复用会话 ID 及旧依赖边。本片无待决问题。
