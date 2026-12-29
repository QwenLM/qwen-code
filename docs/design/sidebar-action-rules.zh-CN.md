# 当前 Daemon 左栏行动规则（S1 + S4）

[English](sidebar-action-rules.md) | [简体中文](sidebar-action-rules.zh-CN.md)

## 问题与范围

会话徽标或收件箱最高优先级事件无法列全工作：一个会话可能负责多个 PR，多个工作区也可能提到同一个 PR。规则层在 Web Shell 新增 `client/components/sidebar/session-action-queue.ts` 及其测试；同目录的[目录](sidebar-action-catalog.zh-CN.md)与[视图](sidebar-action-view.zh-CN.md)设计文档说明随本 PR 一并交付的其余层。调用方提供同一 Daemon 已合并状态的会话摘要，包括子会话。分页、存储、订阅、派发和渲染均在层外。

## 接口与决策

`buildSessionActionQueue(sessions, context)` 返回扁平列表。会话自身事项和每个独立 PR 事项各自保留 `state` 与 `reasons`。筛选后按 `getSessionIdentity(session)` 去重统计会话数，不按事项数统计。归档会话不参与。

- 按 `normalizePrUrlKey` 分组并索引上下文。修复或需人工介入时优先匹配监视会话及工作区。否则优先修复绑定，其次交付绑定、旧绑定，最后才是纯评审引用；同级保留输入顺序。活动判定与归属分开。合入或关闭记录压过陈旧的开放副本；重新打开需要刷新这些副本。
- 传入 `headByPr` 时可覆盖最近观测的活动 head。失败不跨 head 继承。CI 没有独立 SHA，必须有有效活动 head。复用 PR 关注和建议规则判断冲突、检查失败、验证失败或发现、实质修改要求、新鲜未解决线程与新评论。排除噪声、已知 `viewerLogin` 本人及渲染后的验证报告评论。未处理新评论优先通过 `isNewComment(sessionId, pr)` 判定，缺失时回退到 `newCommentIds.get(prKey) === comment.id`；仅当两者都缺失时才视为无新评论。侧栏视图按视图约定复用 `derivePrAttention` 接入 `isNewComment`，不发额外 GitHub 请求获取 `viewerLogin` 或 `headByPr`。这里不写基线，也不按本地时钟过期。
- 只从已加载且正常的上下文传入 `watchIndex`。使用 `sessionWatchStatus` 的同一逐 PR 摘要规则。只有匹配 head 的修复证据才能进入正在处理 `processing`；提示运行中、持有修复绑定或监视中都不足以证明。人工介入和未覆盖工作仍待我处理 `actionable`。没有待办时，检查待定、等待评审或验证运行中进入等待外部 `waiting`。安静的 PR 不展示。
- 权限和提问是实时请求。回合失败复用收件箱错误指纹和可选 `inboxAcks`；确认事件不代表解决 PR 阻塞。结果受输入覆盖度和新鲜度限制，不从消息文本或工具报错推断。

## 验收

在 `packages/web-shell` 运行 `npm test -- session-action-queue.test.ts`。检查重复 URL、独立的归属与 head、多原因和多 PR、过期或已确认信号、噪声，以及运行与修复的区别。集成时另验数据覆盖与导航。
