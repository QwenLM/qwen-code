# Web Shell PR 最新评论摘要与 HEAD 对齐的沙箱验证信号

[English](2026-12-13-web-shell-pr-verification-signals.md) | [简体中文](2026-12-13-web-shell-pr-verification-signals.zh-CN.md)

**状态：** 已实现  
**日期：** 2026-12-13

## 问题背景

当前 Daemon 持久化的 PR 活动快照（`SessionPrActivity`）对 `latestComment` 仅保存 `{ id, createdAt, author? }`，不抓取评论正文，也不解析 `qwen-triage:verify` 评论中的结构化沙箱验证结论（`Sandboxed verification: ...`）。这在桌面与手机 Web Shell 中造成两处决策盲区：

1. **看不到评论内容，且已读后评论行彻底消失**：一旦评论在首次可见时被基线化，或用户点击徽章完成确认，`hasNewComment` 即变为 `false`，详情浮层与手机 ActionSheet 中的评论行会整条消失，用户仍需跳去 GitHub 才能知道最新一条评论说了什么。
2. **沙箱验证未通过无法在 PR 关注信号中暴露**：即便机器人发布的评论写明 `Sandboxed verification: ❌ not passed — ...`（抖动测试、发现项、阻塞或构建失败），GitHub 上的 `Qwen Triage / verify` 与 `publish-verify` CheckRun 仍为 `SUCCESS`。用户在 Web Shell 中看到的 PR 仍可能表现为绿色，或被「检查待完成」「待评审」等低优先级状态遮蔽。

## 目标

- **零额外 GitHub API 请求**：复用现有的 `GH_PR_COMMENT_ACTIVITY_FIELDS` GraphQL 查询，不增加任何额外接口调用。
- **层 1（最新评论摘要）**：为选中的最新可见评论提取经过清洗的单行纯文本摘要（`latestComment.excerpt`，上限 160 个 UTF-16 码元）。在未读时高亮展示摘要；**已读或已建基线后仅清除未读角标，仍在详情浮层与手机 ActionSheet 中保留 muted 的最新评论行与摘要**。
- **层 2（当前 HEAD 沙箱验证结论信号）**：在同一 GraphQL 查询内将 `comments(last: 1)` 扩展为 `comments(last: 15)`，从最新的 `<!-- qwen-triage:verify -->` 评论中解析封闭枚举结构 `activity.verification`，并在 Web Shell 中按 `activity.headSha` 对齐展示：
  - **左边栏紧凑徽章（`SessionPrBadge`）**：仅当 `verification` 匹配当前 `headSha` 且 `status === 'failed'` 时显示独立告警图标（`data-pr-signal="verification_failed"`）；`passed` 等其他状态只在详情中展示，不在紧凑行增加视觉负担。
  - **主结论槽优先级（`PRIMARY_ATTENTION_PRIORITY`）**：将匹配当前 HEAD 的 `verification_failed` 排在 `changes_requested` 之后、`unresolved_threads` / `behind` / `merge_blocked` / `ci_pending` / `review_required` 之前。
  - **旧 HEAD 自动降级**：当双方 `headSha` 互不为前缀（忽略大小写——wire 契约两侧均允许 7-64 位 hex）时降级为 muted 详情行并标注旧提交短 SHA，不亮紧凑告警图标，也不抢占主结论槽。
  - **保持 advisory 语义**：不将沙箱验证并入 `checks`，也不修改 `isMergeReady` 合并门禁判定。

## 范围边界

- **本 PR 不修改 workflow 文件**：`.github/workflows/qwen-triage.yml` 中追加 `<!-- qwen-triage:verify-verdict=<status>:<reason> -->` 标记由独立并行小 PR 交付。本 PR 同时兼容解析新机器标记，并在缺少标记时回退解析 `qwen-triage.yml` 固化的英文标题行（`**Sandboxed verification: ...**`）。
- **本 PR 不新增完整讨论接口与面板**：`GET /workspaces/:workspace/github/prs/:number/discussion` 与 `PrDiscussionSheet` 由独立并行 PR 交付。本 PR 不改动 `workspace-github-prs.ts` 与 `DaemonClient.ts`。

## 方案设计

### 1. 共享封闭枚举契约

Core、CLI watch store/refresh、ACP Bridge、TypeScript SDK、OpenAPI 与 Web Shell 统一使用同一套封闭枚举定义：

```ts
export type SessionPrVerificationStatus =
  | 'running'
  | 'passed'
  | 'passed_with_findings'
  | 'failed'
  | 'inconclusive'
  | 'incomplete';

export type SessionPrVerificationReason =
  | 'merge_ready'
  | 'findings'
  | 'blocked'
  | 'flaky'
  | 'build_failed'
  | 'cancelled'
  | 'timeout'
  | 'infra_error'
  | 'skipped'
  | 'unavailable'
  | 'inconclusive';

export interface SessionPrVerification {
  status: SessionPrVerificationStatus;
  reason?: SessionPrVerificationReason;
  headSha?: string;
  assertionsPassed?: number;
  assertionsFailed?: number;
  assertionsTotal?: number;
  updatedAt: string;
  commentId?: string;
}
```

`SessionPrCommentActivity` 新增可选字段 `excerpt?: string`（长度 1..160 UTF-16 码元，非纯空白，拒绝 C0/C1 控制字符、bidi 控制/隔离字符、零宽字符与孤立代理项）；`SessionPrActivity` 新增可选字段 `verification?: SessionPrVerification`。

### 2. Core 提取与解析模块（`packages/core/src/utils/pr-comment-insights.ts`）

- **`extractCommentExcerpt(rawBody)`**：
  - 先以线性扫描跳过前导 HTML 注释（`<!-- ... -->`）、仅分隔线行与前导折叠 `<details>` 块，再截取有界前缀（`4,096` UTF-16 码元）交由 `marked` 的 CommonMark `Lexer` 解析，确保行内代码中提及 `<details>` 或 `<!--` 时原样保留。恶意 65,536 码元载荷（括号、反引号与 `<`-dense 正文）避免二次扫描：depth 标签尾扫描对非标签 `<` 以 O(1) 跳过，并在后续已无 `>` 时立即终止。
  - 在三个层面隔离折叠 `<details>` 正文——前导源码预扫描、块级 HTML token 与行内 HTML token——深度统计统一跑在长度保持的掩码（`maskNonContent`）上：空白化 HTML 注释、raw-text 元素体（`script`/`style`/`textarea`/`title`/`template` 等）、CommonMark HTML 块 3–5 类声明段（`<?…?>`、`<!DOCTYPE…>` 与大小写不敏感的 `<![CDATA[…]]>`，如 `<![cdata[`/`<![Cdata[`，仅在 HTML 块上下文按终止符或输入末尾空白化，并保留终止符同行的后续可见文本）与带引号的属性值；反引号代码段与围栏代码（按 CommonMark 容许 0-3 空格缩进）**只在 Markdown 上下文**掩蔽，CommonMark HTML 块（1–7 类，按行由 `computeMarkdownContext` 分类）内绝不掩蔽——那里反引号与波浪号是字面文本，反引号包裹的 `<details>`/`</details>`/`<summary>` 是真实标签。前导预扫描使用同一块级上下文，因此真实 Markdown 围栏仍被掩蔽，而 HTML 块内的反引号仍是字面文本。行谓词在空行、围栏闭合、非段落块、type-7 HTML 块与代码段边界判定中接受末尾 `\r`，因此 CRLF 正文与 LF 一样终止 HTML 块与空行。反引号代码段配对限定在单个 Markdown 块内（空行、HTML 块行、标题、列表、引用、围栏或分隔线为界）且要求等长反引号串，因此未配对的孤立反引号不会掩蔽后续 `</details>`。波浪号只用于围栏或删除线，绝不构成代码段，因此被 `~~…~~` 包裹的 `</details>` 仍是真实闭合标签；未闭合的围栏或 raw-text 元素与 CommonMark/HTML 解析器一致地吞掉剩余正文。布尔 `open` 属性按属性**名**精确匹配（`data-open`、任何 `*-open` 或带引号的值都保持折叠）。完整开标签栈（展开标志）与开放区域内部原文**跨 token 持久化**，因此被空行隔开的嵌套展开开标签仍保留其标志、与闭合标签隔开的 `<summary>` 仍能被收集。`<summary>` 体在深度统计中另行掩蔽（`maskSummaryBodies`），嵌套 `<summary>` 按深度配对；未显式闭合的 summary 在其外层 `</details>` 之前隐式闭合（空行后的孤立 `</summary>` 不会把它抢配走），而 summary 内的字面 `</details>` 仍让位于该 summary 的显式 `</summary>`。summary 文本从长度保持掩码中按深度配对的直接子级匹配提取（含隐式/未闭合 summary）；折叠区域内非 HTML 的 token 会递归遍历块容器（列表、引用块、表格、代码、标题/段落）与行内容器（strong/em/del/link/image）：叶子原文累积进 region 原文与 Markdown 上下文掩码，嵌套 HTML token 按文档顺序处理，使列表内嵌或格式包裹的 `<details>` 闭合能结束折叠区域并保留闭合后的可见文本，同时跨 token 持久化逐字符来源上下文；前导预扫描在其闭合标签位于 Markdown 上下文（例如链接文本 `[</details>](…)`）时把前导 `<details>` 留给 token 遍历器，避免切碎原始 Markdown 语法。在 `</summary>` 之前打开、紧接其后闭合的格式定界符会作为标记从 Markdown summary 正文中剔除，而在原始 HTML 块 summary 中这些尾随定界符是字面可见文本、必须保留（`<summary>a**</summary>**b` → `a**`）。非前导折叠区域若在受限扫描结束时仍未闭合（未闭合、闭合标签被注释或 raw-text 元素掩蔽、在表格单元格中被忽略，或闭合标签位于 4,096 码元窗口之外），会将其直接子级 summary 作为回退刷出；前导的不可见 HTML 块（如 `<div></div>`）会连同其 details 闭合一起被跳过，从而仍能到达长折叠块之后的可见行（`…<details>…4200 码元…</details>…PUBLIC` → `PUBLIC`）。折叠 summary 内累积的多个块之间带块分隔符，因此多项列表或标题加段落只取首个渲染块行（`item`、`Title`）。展开的 `<details>` 在开标签与闭合标签处产生行边界，避免拼接两侧散文；未配对的多余 `</summary>` 与 HTML 解析器一致地被忽略，不当作块边界；被移除的注释/raw-text 元素段在标签/行扫描期替换为 NUL 哨兵（避免跨度前的字面 `<` 与跨度后的 `br>` 拼接成伪造的 `<br>` 边界），收尾净化时剥除哨兵，使相邻文本节点按渲染结果连接（`Visible<script>…</script>Tail` → `VisibleTail`）。直接子级回退由 HTML 元素栈门控：被 `strong`/`span`/`div`/`blockquote`/`section`/`table` 包裹的 `<summary>` 被拒绝，而被隐式闭合的 `<p>` 被接受；只认首个直接 summary（即使为空）；可见展开 summary 内嵌的折叠 details 被移除且不拼接文本（`<summary>A<details>…</details>D` → `AD`）。行内展开 `<details open>` 在 Markdown 段落内产生行边界；HTML 文本空白（包括跳过前导 details 后的原始 HTML 块续段与 summary 软换行）折叠为空格，未匹配的闭合块标签与 HTML 解析器一致地被忽略（`Hello <details open>Body</details> World` → `Hello`、`<details>…```</summary>…</details>…``` VISIBLEMARK` → ` ``` VISIBLEMARK`）。 `<pre>`/`<listing>`/`<plaintext>` 内文本保留换行而不折叠；跨多行的行内 HTML 起始标签不产生行边界，而 Markdown 段落内的块级 HTML 标签（含 `<br ...>`）保留其行边界；未配对跟踪开标签的游离块级闭合标签被忽略（`</p>` 与 `</br>` 除外）；注释/属性值在空白标签跟踪与 `<br>` 换行检测前先掩蔽；`<listing>`/`<plaintext>` 属于块级标签名；实体编码的换行与 CR 在 `<pre>` 外折叠为 HTML 空白，`<pre>` 内保留解码后原文；表格 foster-parenting 使 `table`/`tbody`/`thead`/`tfoot`/`tr`/`colgroup` 下的 `<summary>` 计作直接子级，而 `td` 内嵌的仍隐藏；摘要文本里 `h1`–`h6` 标题标签是块边界；续段标签栈改用以摊还线性位置索引。原始 HTML 块摘要按字面 HTML 渲染——嵌套折叠 `<details>` 替换为其直接 summary 行（无 summary 时替换为行边界），块级标签成为行边界，注释/raw-text 体/标签被剥离，反引号与强调标记保持字面（``<details><summary>Use `npm test` now</summary>…``、``View **2 findings** for `session_pr_service` ``、``<details><summary>Fix `<details>` and `<!-- foo -->`</summary>…`` → ``Fix ` ``、`<details><summary><details>X</details>Visible</summary>…` → `Visible`）。Markdown 上下文的摘要优先用块级词法器解析，使无序列表、有序列表、表格与围栏代码输出纯文本（`item` / `a` / `run`，不再输出 `- item` 或表格行），块级解析失败时再回退行内词法器；普通摘要代码段仍保持行内 Markdown 语义（``Use `<details>` tag`` 得到 `Use <details> tag`）。折叠区域被移除，但与其同属一个 HTML block token 的可见文本会被保留；块级标签剥离时带行边界，使相邻块不会拼成一行（`<div>Fix A</div><details>…</details><div>Fix B</div>` → `Fix A`），行内标签剥离不带边界。Markdown 段落内打开折叠 `<details>` 会开始新的渲染行，因此 `Fix this <details>…</details> please` 的摘录是 `Fix this`。所有 HTML 标签一律剥离（不再限定固定名单），token 中残留的声明块也由同一 HTML-only 掩码按终止符空白化，表格首行可见文本取首个非空单元格（不再输出 `a | b` 行语法），实体用**完整 HTML5 命名表**加规范 **windows-1252 重映射**解码数字 C1 引用（`&#150;` → `–`，而非被清洗器删除的控制字符）。折叠区域扫描限制在 `4,096` 码元、每条 summary 回退在 `1,024` 码元内词法分析；summary 检测跑在 HTML 块感知掩码上（HTML 块内反引号中的 `<summary>` 是真实 summary），并按**直接子级**门控。若块外无正文，**仅**回退提取直接子级 `<summary>` 文本（含被外层 `</details>` 隐式闭合的 summary；无 `<summary>` 时返回 `undefined`，绝不泄漏作者折叠的隐藏内容）。
  - 剔除 raw-text 元素内容（`script`/`style`/`textarea`/`title` 等）：先移除闭合块，再把剩余未闭合的开标签丢弃至该 HTML 块末尾，确保 `<div><script>var x=1` 这类内嵌标记不会进入摘录；行内 raw-text 元素按 token 跳过，其正文不会以文本形式泄漏。
  - 剥离 Markdown 链接、图片、标题、引用块（含引用块内的围栏代码）、列表与强调格式噪声；在 `sanitizeBoundedText(line, 160)` **之前**执行单趟命名与数字 HTML 实体解码，确保 `&#7;`、`&#x202e;` 等数字实体被清洗剔除而不会绕过 sidecar 校验。
- **`parseSandboxedVerificationFromComments(comments)`**：
  - 逆序扫描窗口内 PR 顶层评论（`comments(last: 15)`，最新优先）。
  - 严格校验评论发布者白名单（`qwen-code-review-bot`、`qwen-code-review-bot[bot]`、`github-actions`、`github-actions[bot]`，忽略大小写），对 `author: null` 或任意非可信用户 fail-closed，杜绝普通 PR 评论者伪造或覆盖验证结论。带标记但发布者不可信时，经可选的 `onUntrustedPublisher(login)` 回调上报净化后的 login；PR watch 观察层把该回调接到自身 `log` 接缝（daemon `daemonLog.warn`），并按 (watch 目录, login) 跨轮去重（有界 seen 集合），使单条攻击者可控评论无法刷爆日志轮转，同时「发布身份轮换」与「从未发布验证」在 `daemon.log` 中可区分。
  - **仅读取正文第 0 行开始的连续单行 `<!-- ... -->` 注释头**，遇到首个非注释行即终止，从结构上免疫正文引用、代码块和展开验证报告中的伪造标记。
  - 判定优先级：
    1. `<!-- qwen-triage:verify-state=running -->` -> `status: 'running'`。
    2. `<!-- qwen-triage:verify-flaky -->` -> `failed:flaky`（保持抖动门单向降级权威）。
    3. `<!-- qwen-triage:verify-verdict=<status>:<reason> -->`（严格校验 5 种非运行状态与 11 种原因，越界标记直接忽略并回退到标题解析）。
    4. 回退解析注释头后的首行固定英文标题（`**Sandboxed verification: ...**`）。
  - **实质结论优先于 `incomplete` 通知轮次**：取消、超时、基础设施故障、跳过或结果不可用等 `incomplete` 通知仅作为回退——当同一 HEAD 已有较早的实质结论时，保留该实质结论；未归属 HEAD 的更新 `incomplete` 通知同样不覆盖较早的实质结论；若 `incomplete` 通知明确属于**更新的 HEAD**，则采用新 HEAD 的 `incomplete` 状态。`incomplete` 通知之后滞留的旧 `running` 标记被忽略而非返回。
  - 读取 `<!-- qwen-triage:verify-head=<40hex> -->`（转小写），并仅在 `<details>`、`---` 与代码围栏之前的受控 CI 头部区域解析 `Scripted assertions: X passed · Y failed · Z total`。严格校验三项计数均为 `0..100_000` 的非负整数且 `passed + failed === total`。
  - `updatedAt` 优先取评论 `updatedAt`（无则回退 `createdAt`），确保 `publish-verify` 原地编辑 running 评论后能推进时间戳。

### 3. GraphQL 查询、持久化与刷新投影

- **`packages/core/src/utils/github-prs.ts`**：将 `GH_PR_COMMENT_ACTIVITY_FIELDS` 扩展为 `comments(last: 15) { nodes { id createdAt updatedAt body author { login } } }`，并在 `reviews.comments(last: 10)` 中补充 `body`。原始正文仅在内存中消费，仅对选中的 `latestComment` 生成 `excerpt`。
- **`packages/core/src/services/session-pr-service.ts`**：补齐 `excerpt`（1..160 长度、非空白、拒绝控制/bidi/零宽/孤立代理项）与 `verification`（封闭枚举、hex `headSha`、三联断言计数全有或全无且加和一致、合法 `updatedAt`、安全 `commentId`）校验器；更新 `sameSessionPrActivity`，使仅 `excerpt` 或 `verification` 变化也判为不等并触发 sidecar 写入与目录缓存失效。
- **`packages/cli/src/serve/server/pr-watch-store.ts`**、**`pr-watch-observation.ts`**、**`session-pr-refresh.ts`**：
  - 复用 core 校验器持久化并读取 `verification` 与 `latestComment.excerpt`。
  - 区分「评论查询成功但无验证评论」（`verification: null`，权威清除旧 `verification`）与「评论查询失败或未执行」（`verification: undefined`，保留上一份快照）。
  - 在 `watchProjectionForBinding` 实施双向新鲜度守卫：当 watch 快照的 `commentsObservedAt` 缺失或严格早于 sidecar 时，整体保留 sidecar 由评论派生的切片（`commentsObservedAt`、`latestComment`、`verification`、`approvedBy`/`approvedByTotal`、`unresolvedReviewThreads`），防止旧快照覆盖更新鲜的结论、防止连续失败轮次用回退后的时间戳自证新鲜度而误删结论，也防止沿用的批准人列表挂在 sidecar 更新鲜的时间戳下发布；仅在严格更新的 `commentsObservedAt` 下才允许清除。时间戳相等时，丢失 `verification` 的快照恢复 sidecar 的结论，且 `verification.updatedAt` 更新鲜者胜出。
- **Bridge、SDK 与 OpenAPI**：同步 `packages/acp-bridge/src/bridgeTypes.ts`、`packages/sdk-typescript/src/daemon/session-pr-types.ts` 与 `packages/sdk-protocol/src/session-pr.ts`（纯守卫的中立归属，由 `packages/sdk-typescript/src/daemon/session-pr.ts` 再导出；由联合类型派生的运行时守卫并由跨包 Core ↔ SDK 一致性测试钉住）、`docs/developers/daemon-rest-api.openapi.json` 及 `packages/cli/src/serve/rest-integration-docs-contract.catalog.test.ts`。OpenAPI 的 `SessionPrVerification` 以 `dependentRequired` 约束断言三元组全有或全无，与两侧运行时校验一致；符合 schema 的部分三元组会被拒绝而非静默丢弃。

### 4. Web Shell 状态合并与展示

- **`use-session-pr-header-sync.ts`**：当 `other.commentsObservedAt` 严格晚于 `base.commentsObservedAt` 时，`mergePrActivity` 按与 `latestComment`/`unresolvedReviewThreads` 相同的口径搬运或清除 `verification`。
- **`prAttention.ts`**：派生 `verification`、`verificationMatchesHead`（双方均存在时按 `headSha` 忽略大小写的前缀等价匹配，兼容契约允许的 7-64 位短 SHA）与 `hasFailingVerification`（`verificationMatchesHead && verification.status === 'failed'`）；保持既有 `hasNewComment` 确认逻辑与 `isMergeReady` 门禁不变。
- **`SessionPrBadge.tsx`**、**`SessionPrHeaderStatus.tsx`** 与 **`SessionPrBadge.module.css`**：
  - 仅在 `hasFailingVerification` 为真时在紧凑行渲染独立告警图标 `data-pr-signal="verification_failed"`（`FlaskConicalOffIcon`，危险红色）。
  - 在 `PRIMARY_ATTENTION_PRIORITY` 中将 `verification_failed` 置于 `changes_requested` 之后、`unresolved_threads` / `behind` / `merge_blocked` / `ci_pending` / `review_required` 之前。
  - 在 `PrAttentionDetailList` 中渲染沙箱验证行：当前 HEAD 按状态配色（`danger` / `warning` / `success` / `info` / `muted`）并展示原因与断言计数；旧 HEAD 降级为 `muted` 并标注旧提交短 SHA，不告警；无 `headSha` 的 `running` 状态以 `info` 展示且不虚构旧提交 SHA。
  - 未读评论继续以 `comment`（`info`）高亮并附 `excerpt` 副行；已读/已建基线后保留一条 `latest_comment`（`muted`）行与 `excerpt` 副行，不亮侧栏蓝点，也不进入 `PRIMARY_ATTENTION_PRIORITY`、`ariaLabels` 或 `SessionPrHeaderStatus` 紧凑头部的 `statusLabels`。旧提交等 muted 被动 `verification` 行同样排除在 `SessionPrHeaderStatus` 无障碍名称之外，仅在详情视图可见。
- **国际化**：新增文案集中放入 `pr-attention-messages.ts`（EN/ZH-CN/RU）、`i18n-zh-tw.ts` 与 `i18n/ar-interactive.ts`，保证 `pr-attention-messages.transcript-stub.ts` 为空且 `web-templates` 文档导出体积门不受影响。

## 设计决策与依据

- **仅解析首行连续注释头**：`publish-verify` 会将验证报告直接展开进评论正文，报告内可能引用机器人标记；限定仅从第 0 行连续注释头读取可彻底杜绝正文/代码块伪造。
- **`verification` 仅存封闭枚举**：避免将不可信自由文本带入状态机或绕过多语言本地化，评论正文自由文本仅通过经过严格清洗与截断的 `latestComment.excerpt` 传递。
- **已读评论独立使用 `latest_comment` 类型**：将其排除在 `PRIMARY_ATTENTION_PRIORITY`、`ariaLabels` 和 `PrAttentionSignals` 之外，保证点击确认仍能干净消除未读红/蓝点与无障碍告警，同时详情中可读上下文不丢失。
- **保持 advisory 语义**：沙箱验证失败通过独立图标与主结论槽提醒人工关注，不篡改 GitHub CheckRun 状态，也不改变合并就绪判定。

## 约束与风险

- **可信发布者白名单**：仅接受 `qwen-code-review-bot`、`qwen-code-review-bot[bot]`、`github-actions`、`github-actions[bot]`（忽略大小写）发布的沙箱验证评论；任意普通 PR 参与者或 `author: null` 评论一律 fail-closed，杜绝通过普通评论伪造或覆盖结论。
- **15 条评论窗口与 `incomplete` 回退规则**：若最新一条 `qwen-triage:verify` 评论之后又新增超过 15 条 PR 顶层评论，该验证评论将滑出 `comments(last: 15)` 窗口，下一次权威评论刷新会清除 `verification`。窗口内，同一 HEAD（或未归属 HEAD）的较新 `incomplete` 通知仅作为回退，不会遮蔽较早的实质结论；而明确指向更新提交的 `incomplete` 通知会取代旧提交结论。
- **未归属 HEAD 的保守处理**：缺少 `verify-head` 的失败验证评论不会触发 `hasFailingVerification`，避免新推送提交后产生误报。
- **包体积与文件规模门禁**：新文案全部位于交互式目录，不影响 `web-templates` 文档导出体积；新增单测拆分到独立的 `*.verification.test.ts(x)` 主题文件，遵守仓库 diff-scoped 测试体积门禁。

## 验证计划与验收标准

- 单元测试覆盖 `extractCommentExcerpt`、`parseSandboxedVerificationFromComments`（全部机器标记、回退标题行、断言计数加和校验、代码块/正文伪造免疫）、GraphQL 解析、sidecar 校验与相等性、watch store/observation/refresh 的清除与保留语义、SDK 运行时守卫、OpenAPI 目录契约、`mergePrActivity`、`derivePrAttention`、`SessionPrBadge` / `SessionPrHeaderStatus` 渲染、多语言一致性与 `chat-core` 边界门禁。
- 针对核心解析、刷新保留与 HEAD 匹配/优先级分支执行变异见证并确认全部杀灭，验证后逐字节还原源码。
- 在桌面（`1280x800`）与移动（`390x844`）真实 Chromium 下进行前后对比视觉验证并留存截图证据。
- 全套 `npm run build`、`npm run typecheck`、ESLint/oxlint/Prettier、TS 行数棘轮与 diff-scoped 测试体积门禁全部通过。
