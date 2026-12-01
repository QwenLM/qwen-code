# Verify-PR 保真变换协议、容器 UID 可观测性与阻塞评审机械覆盖门禁

[English](2026-11-28-verify-pr-fidelity-and-blocking-gates.md) | [简体中文](2026-11-28-verify-pr-fidelity-and-blocking-gates.zh-CN.md)

- **状态**：提案中（Proposed）
- **日期**：2026-11-28

## 问题背景

在 PR #18581 的三轮 `/verify-pr` 验证中（`ad5531c0`、`bfc396ee`、`253c0ae1`
以及运行中途推进的 `2490bb3f`），第 3 轮给出了 `88/88` `merge-ready`
（`#issuecomment-7239662950`），但 28 分钟后的人工复评
（`#issuecomment-7239998370`）直接用真实 `e2fsprogs` 在已认证提交 `2490bb3f`
上复现了 1 个 P1 和 1 个 P2 缺陷：

1. **解包重打包变换的静默保真丢失（P1）**：`debugfs rdump` + `mkfs.ext4 -d`
   会静默丢弃 FIFO、把硬链接拆散为独立的 `nlink=1` inode、并丢失扩展属性
   （`xattrs`）。即便 `2490bb3f` 新增了所有权校验，也因为遍历起点是有损解包目录
   `extractTree` 而非源镜像，导致已被略过的对象完全逃逸。三轮验证的真实
   `e2fsprogs` 探针都只抽查了单个普通文本文件。
2. **容器全程以 `root` 运行导致非 root 权限路径彻底失明（P2）**：三轮验证的真实
   `e2fsprogs` 探针都在 Docker 默认 `uid=0`（`root`）下执行，而未使用
   `--user "$(id -u):$(id -g)"`。由于 `root` 下 `debugfs rdump` 永远不会输出
   `Operation not permitted` 所有权告警，导致验证从未进入非 root 分支——既漏掉
   了早前的 P1（`#issuecomment-7239376491`），也漏掉了 `2490bb3f` 引入的 P2
   （仅符号链接 UID 不同时 `rdump` 产生 0 条告警，跳过 `restoreOutputOwnership`，
   连带使符号链接与新注入的 `/opt/poc/init` 所有者全部变成构建用户而非
   `14001:14002` 与 `0:0`）。
3. **中途 delta 复测仅重跑旧探针**：提交 `2490bb3f` 在验证中途一次性新增了 164 行
   非 root 所有权采集与恢复逻辑，但 delta re-check 仅重跑了上一轮的 root 探针、
   旧的 7 守卫变异矩阵和假二进制单测，对新增逻辑及其代理信号门控
   （`hasOwnershipWarnings`）做了零新探针与零变异。
4. **缺少阻塞评审覆盖的机械校验**：虽然 `#18549` 已扩展 `review-threads.json`
   抓取维护者顶层评论（`OWNER`、`MEMBER`、`COLLABORATOR`），但
   `verify-pr-check.mjs` 尚未在放行 `merge-ready` 前机械校验每一条未决阻塞行内
   线程、阻塞变更请求正文与顶层 `P0`/`P1`/`Critical`/`Blocker` 评论是否均已在
   `assertions.json` 与 `report.md` 中交代。

## 目标与范围边界

### 目标

- 在 `verify-pr-prepare.mjs --require-isolation` 写入 `boundary-gate.json` 时
  记录容器进程 `uid`，在 `verify-pr-check.mjs` 中对畸形 `uid` fail-closed 报错，
  并在 `container` 轮次以 `uid=0`（`root`）运行时输出显式告警。
- 为 `review-threads.json` 增加 SHA-256 摘要绑定（`verify-pr-prepare.mjs` 打印
  `review-sha256`），并在 `verify-pr-check.mjs` 中通过 `--review-threads <snapshot>`
  与 `--review-threads-sha256 <digest>` 对 `assertions.json` 的 `reviewCoverage`
  与 `report.md` 引用执行机械覆盖校验。
- 在 `.qwen/skills/verify-pr/SKILL.md` 中补齐：
  - 面向解包重打包与保真变换 diff 的五轴对抗验证协议；
  - 跟进轮或中途 delta 新增生产逻辑的 fresh-round 对抗验证门槛；
  - 代理信号门控的假阴性反例攻击，以及假二进制套件中新增外部工具修复的真实二进
    制实测要求；
  - 容器 `uid=0` 非 root 覆盖规范及 `--review-threads` 发布门禁接线。

### 非目标

- 不把 `uid=0` 设为 `verify-pr-check.mjs` 的硬错误：确实需要以 root 装包的容器
  轮次仍可运行，但告警与规程禁止仅凭 root 跑测把非 root 权限路径签发为
  `merge-ready`。
- 不破坏未传 `--review-threads` 的既有 `verify-pr-check.mjs` 调用，并保持
  `verify-pr-check.mjs` 在 CI 稀疏签出发布车道中的零外部脚本依赖独立运行能力。
- 不自动排除 PR 作者本人的顶层评论：维护者经常用与提 PR 相同的账号发表独立复评
  （如 `#18581` 的 `7239376491` 与 `7239998370`）。

## 技术方案

### 1. 容器执行 UID 记录与 root 告警

- **`scripts/verify-pr-prepare.mjs`（`requireBoundary`）**：在 POSIX 平台（或测试
  注入 `options.uid` 时），在 `boundary-gate.json` 中记录非负整数 `uid`。
- **`scripts/verify-pr-check.mjs`（`gateRecordErrors`、`checkArtifacts`）**：
  - 当任意 `boundary-gate.json`（含 `ci-lane`）携带畸形 `uid`（非整数、负数或超
    过 `Number.MAX_SAFE_INTEGER`）时 fail-closed 报错。
  - 当 `boundary.mode === 'container'` 且任意车道 `boundary-gate.json` 记录
    `uid === 0` 时输出明确告警，提示 root 会绕过非 root 权限、`chown` 及所有权告
    警路径。

### 2. 阻塞评审覆盖机械门禁

- **`scripts/verify-pr-prepare.mjs` 与 `.github/workflows/qwen-triage.yml`**：
  同步扩展 `REVIEW_STATE_QUERY` 与 `reviewState()`（与工作流 `jq` 过滤器保持严
  格一致），增抓 `reviews(last: 100) { totalCount nodes { ... } }` 并输出
  `reviewCount` 与 `reviewBodies`（涵盖 `COMMENTED`、`APPROVED`、
  `CHANGES_REQUESTED` 与 `DISMISSED` 的全部非空维护者正式评审正文）。对写入的
  `review-threads.json` 精确字节计算 `reviewSha256`（GraphQL 拉取失败时为
  `null`），在计算 `contextSha256` 前写入宿主 `pr.json` 上下文快照，并打印
  `  review-sha256  <64-hex>`（失败未写文件时省略），阻断跨 PR/旧轮次空快照替
  换。
- **`scripts/verify-pr-check.mjs`**：
  - 新增 `--review-threads <snapshot>` 与 `--review-threads-sha256 <64-hex>`，施加
    与 `--context` / `--guard` 相同的宿主信任边界校验（拒绝 PR 可写树内路径、文件
    系统根信任根、硬链接、符号链接、非普通文件、摘要不匹配、`--require-guard` 下
    缺摘要、缺少宿主 `--context` 或 `--context` 缺少 `reviewSha256`，以及私自植入
    在 PR 可写产物目录内的 `review-threads.json`）。当宿主 `--context` 携带
    `reviewSha256` 摘要却省略 `--review-threads`（即使未传 `--require-guard`）、
    缺少 `reviewSha256`（旧快照）或 `reviewSha256` 为 `null`（评审状态未知），或
    发生硬截断（单线程 `commentCount > comments.length` 或维护者 `reviewBodies`
    占满 100 条窗口）时，均拒绝 `merge-ready`；对于 100 条窗口软截断
    （`issueCommentCount > 100`，或 `reviewCount > 100` 且维护者 `reviewBodies`
    不足 100 条），告警并要求在 `assertions.json` `notCovered` 中记录结构化条目
    （`{ kind: "issueComments" | "reviews", detail }`）后方可 `merge-ready`
    （_Not covered_ 散文仅供阅读）。
  - 导出 `extractBlockingFindings(body)`、`hasBlockingSeverityTag(body)`、
    `extractBlockingReviewItems(reviewData, { coordinates })`、
    `checkReviewThreads(text, { coordinates })` 与
    `reportMentionsReviewFinding(text, url, finding, findingCount, opts)`：
    - 对畸形 JSON/结构、缺失 `issueComments` 数组、缺失 `association` 字段，以及与
      可信 `--context` 坐标不匹配的跨 PR URL 均 fail-closed 拒绝。
    - 使用统一的 CommonMark 可见性与代码块扫描器（`scanMarkdownVisibility`）：
      Type-2 块级 HTML 注释在首个 `-->` 终止（即使该行形似围栏）且不泄漏围栏状
      态，CommonMark §4.4 缩进代码块（顶层 4+ 列或超出活跃列表内容列 4+ 列）在不
      中断段落与不误伤列表续段的前提下被屏蔽，行内代码跨度遵循反斜杠转义，
      `<details><summary>中文说明</summary>` 兼容 `> ` 引用前缀与单行嵌套
      `<details>...</details>` 而不卡死深度。
    - 在 Markdown 表格（任意列头下的独立严重度单元格，以及 `Severity`/`Priority`/
      `Level`/`优先级`/`严重度`/`严重程度`/`严重级别`/`级别`/`等级` 整族列头下的
      `P1 (critical)` / `P1（严重）` 带注记严重度单元格；豁免纯计数行如
      `| Severity | Count |` + `| [P1] | 0 |`，且仅对可确认为历史发现处置表的行
      （含明确处置/提交状态列 `At <oid>`/`Disposition`/`Review resolution`/
      `处置`/`复核状态`/`修复状态`、显式历史发现列 `Previous finding`/
      `Prior finding`/`历史发现`，或位于锚定的历史发现/上轮状态小节标题下
      （`Previous findings`、`Previous round statuses`、`Earlier review items`、
      `Earlier findings`、`Previously addressed findings`、`历史发现`、`历史问题`、
      `已处理问题`、`上轮发现`）且在
      后续标题或分隔线处重置——不再把通用 `#`/`ID`/`No.`/`编号` + `Status` 或
      裸 `Resolution` 业务/账户/DNS/缺陷表误认作处置表；同时要求非严重度列无显式行内阻塞标签，且决定性的 `At <oid>` 列与
      全部非空通用状态列均为明确终态 `fixed`/`resolved`/`verified`/
      `not-reproduced`/`superseded`/`declined-with-rationale`/`已修复`/
      `已解决`/`未复现`/`已被取代`/`已取代`/`已弃用`——不含易与业务状态冲突的裸
      `declined`/`closed`/`passed`，避免 `At <oid>` 掩盖开放的 `Status`）
      应用终态豁免）、标题引导阻塞列表
      （`### Blockers`、`### Blockers (2)`、引语段后接列表、普通与引用块列表的
      CommonMark 懒续行、4 列制表符缩进子项、缩进代码块与段内 `>` 引用）以及行内/
      标题声明（`**Severity:** P1`、`**Priority:** P1`、`**Priority** P1`、
      `**优先级** P1`、`**P1** ...`、`**P1.** ...`、`- P1 ...`、`- P1. ...`、
      `- P1、...`、`### P1 ...`、`### P1. ...`、`1. P1（紧急）...`、全角
      `Ｐ０`/`Ｐ１`、`### **P1** text`，刻意对
      `**Critical** thinking ...` 等段首加粗保持 fail-closed，同时豁免
      `**Blockers:** None`、`1. None`、`P1.2`/`P1.0` 版本号与未加粗普通标题
      `### Critical paths ...`）中提取每条独立阻塞发现。
    - 决定性的 `At <oid>` 列按本轮已绑定的 head 选取，而非按列序：
      `extractBlockingFindings(body, { verifiedHead })` 经 `checkReviewThreads` /
      `extractBlockingReviewItems` 收到宿主绑定的 head，选取 OID 与之前缀匹配的
      列（无论位于左侧还是右侧）。只有单个 `At <oid>` 列时不存在列序歧义，仍由该
      列判定，避免 head 前进后历史表变成永久债务；存在多列且无唯一 head 匹配
      （head 未知、不在任何列中，或被多列同时引用）时 fail-closed——要求**每个**
      `At <oid>` 列均为终态，父提交的 `fixed` 绝不能掩盖本轮 head 的 `reopened`。
    - 对 `<details><summary>中文说明</summary>` 执行一对一合并：仅使用非引用技术
      token（剔除 URL、PR/评论锚点、正文交叉引用编号如 `see R1-1`/`另见 R1-1` 与
      裸数字），沿用仓库 `ledger.ts` 前缀读取规则提取每条发现领起的身份编号
      （`R1-1`、`R2-F1`、`F1`、`P-F1`、`R-1`；与 `ledger.ts` `LEDGER_ID_READBACK`
      的差别仅在于 checker 还接受 `,` `，` `、` `;` `；` `:` 作为编号终止符且其后
      可无空格——这里多识别一个身份只会禁止合并，而评审 CLI 的回读必须拒绝
      「R3-2, R3-4 已修复」这类散文列表；结尾的 `-` `—` `.` `)` `]` 仍要求其后为
      空白或行尾，故 `R1-1-extra` 不读出身份。
      两个不同的仓库路径永不算同一对象——只有原始写法不含目录前缀的**纯文件名**
      可与带目录写法匹配（`codec.ts` 与 `src/codec.ts` 或 `./src/codec.ts`），
      显式根目录路径（`./package.json` 与 `./packages/cli/package.json`）在 `./`
      归一前保留路径属性，且路径提取不会把路径内部拆出裸文件名。括注与行内引用
      （`(see R1-8)`、`（另见 R1-8）`、`See also R1-8: fixed last round.`）只在
      点名旧项时按括号或子句边界精确切除，既保留句中括注之后的缺陷正文，也让仅
      用到该词的正文（`cannot see …`）保持完整。历史修复谓语要求语法上的完成态
      修复小句（助动词/完成前缀，或以子句边界收尾的简短状态修饰），永不误伤定语
      形容词或裸动词（`R2-1: Closed sessions …`、`R2-1: 已关闭的会话…`）。表格描述
      单元格与散文共享同一套 `currentStatement` 解析，描述格无当前编号时绝不回退
      到旧项引言编号；`### Blockers` 列表与普通阻塞列表复用同一套独立阻塞行起始判
      定——普通复现说明与无更深续行的纯严重度属性行（`Severity: P1`）归属父项，而
      任何开启独立阻塞项的缩进子项（含首行仅 `[P1]` / `P1:`、正文写在更深缩进行
      的分行写法）、硬换行续行或 `### Blockers` 下多段列表前阻塞段落均拆分为独立
      发现并保留后续列表的标题作用域；双语配对只剥离复现/步骤/命令/日志/环境子
      树、显式复现命令行与围栏代码块，保留非复现子项（如 `File: export.ts`、
      `文件：import.ts`）与正文直接报告的故障命令（`npm run build` vs `npm test`），
      且双方各具不相交源码文件时绝不合并；句中提及界面 `[P1]` 的复现步骤仍归属父
      项，而 `Observed: [P1] R2-2: …`、冒号后直接带严重度标签的子项及 `### Blockers`
      下冒号结尾的业务缺陷父项均完整保留；清空折叠内容时保留引用前缀，使块引用内
      的历史小节仍然包住其折叠区。
      配对依据只来自**当前缺陷**：关于旧项的前导小句按单元格与按行剥离（其编号、
      文件与提交 OID 都不参与配对）；写作 `R2-1: …` 的编号是当前编号，其后的编号属
      「另见」引用；`src/codec.ts` 与 `codec.ts` 视为同一对象。外层历史标题从**剔除
      折叠内容后的正文**读取，故某个折叠区内部的标题不会决定另一个折叠区的状态。
      配对采用**正面证据默认**：两行各自
      给出技术对象且毫无交集时一律判为不同发现，与编号是否相同无关——因此不需要
      「认出这是历史说明」，共用的修复说明（`R1-8 was fixed, but …`、
      `R1-8 已修复，但…`、`R1-8 (fixed last round)`、反引号包裹的 `9a77864b`）
      压不过 `export.ts` 与 `import.ts` 的差异。裸提交 OID 永不作为缺陷证据；
      身份取该行陈述的**编号集合**，句首回顾旧项不会遮蔽本条自己的编号，
      `R1-1.5` 是小数而非 `R1-1`。原先用于分类这些说明的状态词表已删除。兼容加粗内冒号
      `**[P1] R1-1:**`、
      链接标签 `[R1-1](url)` 以及表格中位于任意列序的 `Finding ID`/`#`/`发现编号`
      列，同时排除 `Related`/`See also` 交叉引用列）判断冲突并禁止合并，且即使两侧
      条目数量相等也必须具备正面身份证据（共享合法发现编号或共享非泛型技术
      token），不再仅凭列表位置合并无 token 纯散文。身份**按来源分别声明**（`explicit`
      显式发现编号列、`generic` 通用 `#`/`ID` 列、`description` 描述领起编号），
      两条发现只要任一双方都给出的来源不一致即判为不同——单一优先级顺序无法同时
      满足两个方向：共用的账户号（`acct-42`）不得合并描述分别以 `R1-1`、`R1-2`
      领起的两项，共用的批注也不得合并显式 `Finding ID` 列写着 `BUG-1`、`BUG-2`
      的两项。带序号的编号列（`#`、`ID`、`No.`、`编号`、`Finding ID`）以该行条目
      序号作为 generic 声明，故编号 `1` 与 `2` 的两行保持独立，但裸行序号自身永不作
      为无技术 token 时的正面配对证据。另设 `idColumn` 声明（`explicit` 优先、否则
      `generic`），使两种语言以不同表头（`Finding ID` 与 `编号`）给出当前编号时仍
      互相比较。编号列与引用列——显式/通用编号列、任何其他业务 `… ID`/`… 编号`
      表头（`Account ID`、`账户编号`）、`Related`/`关联`，以及处置表之外或与发现编号
      列并存的 `Prior finding`/`历史发现` 列——既不产出描述编号也不参与配对 token，故共用的
      账户号（`acct-42`）或被引用的历史发现（`R1-8`）都不能合并两项互不相干的发现，
      且把 `ID` 改名为 `Account ID` 不会改变缺陷计数。`Bug ID`/`缺陷编号`/`finding_id`/
      `finding-id` 在各种分隔符拼写下都属发现编号表头而非业务表头。在历史发现小节
      （`Previous findings (still open)` 无需状态列；每个中文折叠区单独解析并继承其
      所在小节，除非自身另有标题，故前一个折叠区的标题不会决定后一个的状态）或**处置表**中，单独的
      `Previous finding` 列表示该行所述项目，因此它就是该行身份，两份语言清单按该
      编号而非行位置比对；通用 `#` 列或显式发现编号列仍优先于它。配对
      token 取自规范台账编号或显式发现编号列中的自定义编号（`BUG-102`），故只翻译
      部分列出项目的折叠区会匹配到自身项目而不会被重复计数；业务标识永不参与配对。
      已知残余：同一文件内两条无可区分编号的发现若仅共用文件 token 仍
      会合并，因为该形态与真实译文无法区分；此外，折叠区只翻译由通用 `#`/`编号`
      列编号的表格中的部分行时会过计数（fail-closed），因为裸序号无法与业务标识
      区分。
    - 扫描开放与已解决行内线程的**全部**评论（不再仅看 `comments[0]`，已解决的维护
      者阻塞线程标为 `resolved: true` 仍须交代；若其阻塞评论归属 standing
      `CHANGES_REQUESTED` 评审则重判为开放阻塞项）、阻塞 `changeRequests`、维护者
      `reviewBodies`（含 `COMMENTED`/`APPROVED`）及 `issueComments`，并仅豁免剥离
      前导 `<!-- qwen-triage:verify* -->` 注释块后结论为 `Verdict: merge-ready` 或
      无发现通过（`Sandboxed verification: ✅ passed`，不含 `with findings`）的
      `/verify-pr` 报告（`blocked`/`findings`/`inconclusive` 报告永不豁免）与机
      器人生命周期注释头（含 `qwen-triage:verify-state=running`）。
  - 宿主 `--context` 缺少 `reviewSha256` 字段（旧快照）、记录为 `null` 或出现硬截
    断（单线程 `commentCount > comments.length` 或维护者 `reviewBodies` 填满 100
    条窗口）时拒绝 `merge-ready`；对于 100 条窗口软截断（`issueCommentCount > 100`
    或 `reviewCount > 100` 且维护者 `reviewBodies` 不足 100 条），告警并要求在
    `Not covered` 小节（支持下属子标题）明确写出对象与 100 条上限，或在
    `assertions.json` `notCovered` 写入 `{ kind, detail }` 后方可 `merge-ready`。
  - 将 `REVIEW_STATE_QUERY` 与 `reviewState` 抽离至零依赖模块
    `scripts/lib/verify-pr-review-state.js`（由 `scripts/verify-pr-prepare.mjs`
    复导，且已处于 CI `publish-verify` 既有 `scripts/lib/` 稀疏签出内，无任何
    `watch-state`/`watch-gate` 传递依赖），由 `.github/workflows/qwen-triage.yml`
    的 `publish-verify` 作业在可信发布宿主直接调用并向 `verify-pr-check.mjs
--publish-lane` 传入 `--context` 与 `--review-threads`（抓取失败时写
    `reviewSha256: null` 令 `merge-ready` fail-closed 拒绝）；同步在
    `scripts/verify-pr-vm-runner.mjs` 透传可选 `reviewThreadsPath`（校验字节匹
    配 `contextSnapshot.reviewSha256` 并向终检转发 `--review-threads` 与
    `--review-threads-sha256`）。提供 `--context-out` 时，prepare 在该完整宿主
    快照旁写入完全相同的评审字节（`pr<N>-review-threads.json`，且拒绝
    `--context-out` 与之同名），不在 clone 外多写精简 `context.json`；round 产
    物目录内的 `context.json` 同时携带 head/base 坐标、`reviewSha256` 与已验证
    的 `trustClassification`。在 CI 车道上，`verify` 作业将 `review-threads.json`
    经 Node `JSON.stringify` + JS `trim()` 规范化后再算 `review_sha256`（经
    `VERIFY_REVIEW_SHA256` 透传到 `publish-verify`），从而与
    `writePublishReviewContext` 在 `U+007F` 及 Unicode 空白正文上也保持字节级一致；
    `publish-verify` 的正常成功路径与失败恢复路径**均**调用
    `verify-pr-review-state.js --advanced`，仅信任宿主记录的 64 位十六进制
    `VERIFY_REVIEW_SHA256`（永不回退读取 PR 可写的 `roundDir/context.json`），且
    要求 `verify-pr-check.log` 存在且每条 ` error` 行均属新增阻塞评审遗漏或窗口截断
    类拒绝（空日志路径、安全违规或本轮产物自身缺陷一律 fail-closed 归为
    `check-refused`）。在非 `--publish-lane`
    路径上，CLI 拒绝任何携带 `reviewSha256` 却缺少 `trustClassification` 的
    `--context`（附加无关字段无法绕过执行类门禁）；CI `--publish-lane` 在
    `authorize` 已完成信任路由之后保留其 4 字段实时评审上下文。
  - 校验 `assertions.json` 中可选的 `reviewCoverage` 数组，每条条目结构为
    `{ url, finding?, status, evidence | reason }`，其中 `status` 必须为
    `reproduced | not-reproduced | not-measured | no-defect-claimed` 之一：- 多发现评论强制要求逐项 `{ url, finding: 1..N }`；- 存在快照时允许对非阻塞已关闭线程诚实标注 `not-measured`（但仍无条件拒绝任意
    `reproduced` 或对应真实阻塞项的 `not-measured`）；- `DISMISSED` 的维护者评审正文仅作快照上下文，**不算**阻塞项（维护者已撤回，
    不欠 `reviewCoverage` 行）；`CHANGES_REQUESTED`/`COMMENTED`/`APPROVED` 仍阻塞。- 检测到 100 条窗口截断时，**只**承认 `assertions.json`
    `notCovered: [{ kind, detail }]` 结构化条目；_Not covered_ 散文仅供阅读，
    永不满足门禁。- 在 `--publish-lane` 上完全没有宿主 `--context`（任何评审覆盖规则都无法运
    行），或在任意车道上 `assertions.json` `notCovered` 非数组、
    `boundary-gate.json`（含 `ci-lane`）出现非整数 `uid`，或
    `boundary-gate.json` 记 `uid: 0` 而无合法的逐轴
    `{ kind: "root-only", axis, detail }`（仅接受受 root 影响的规范轴，且必含
    `metadata`，允许 `file-type`/`inode-topology`，拒绝 `content` 与
    `sparse-layout`；每条均须含非空说明，且同一轴不得同时在 `fidelityAxes` 标
    `measured: true` 又在 `notCovered` 标 `kind: "root-only"`）时，均拒绝
    `merge-ready`。该披露不免除规程要求的非 root 实测，也不能替代
    `sparse-layout` 的测量。- 要求**每一轮 `merge-ready`** 同时通过 `assertions.json` 的机读 `transform`
    字段（`"none"`、`"extract-repack"` 或 `"full-differential-oracle"`，先
    trim、小写并把 `_` 归一为 `-`）与 `report.md` `Methodology` 节中对应的结构
    化 `**Transform.** <value>` 行显式声明变换协议并严格一致；缺失、冲突、空
    值、非字符串、未知值或两处不一致一律报错。当 `transform === "none"` 时，非
    空 `fidelityAxes` 仍报硬错，而报告散文提及解包重打包/镜像派生则降级为告警
    （使诚实否定不再误阻断）。`fidelityAxes` 存在时逐项严格校验（拒绝非数组、
    `merge-ready` 下的空数组、非对象元素、非精确规范轴名与重复轴）。
    `extract-repack` 与 `full-differential-oracle` **均**要求提供全部五个精确轴
    标识符（`file-type`、`inode-topology`、`metadata`、`content`、
    `sparse-layout`），每轴具 `{ axis, measured: true, logicalBytes, measuredAt }`
    （或顶层 `fidelityAxesHead`，须为与已验证 head 匹配的 7–40 位十六进制提交
    OID 且 `logicalBytes > 0`），且 `sparse-layout` 另需
    `{ sparse: true, sparseBytes }`（`0 < sparseBytes < logicalBytes`），任何标
    签均不可豁免五轴实测或 head 绑定。- 围栏代码、HTML 注释、URL 和已闭合行内代码之外的可见 `P0`、`P1`、`P0s`、
    `P1s`、`Critical`、`Blocker(s)` 与中文阻塞标签（`阻塞项：`、`严重缺陷：`、
    `关键漏洞：`）默认视为阻塞，仅命中封闭豁免集合（零/无声明、紧前否定——但绝
    不豁免 `No P1 fix landed` / `No P1 was fixed` / `没有 P1 修复落地` 等缺失修
    复或零修复语句——终结态零计数、已解决状态行或历史发现区已修项、零计数汇总、
    明确文档引用语境且无活跃缺陷线索的 Markdown 链接 `[P1](url)`、小数 `P1.5`
    与连字符标识符 `p1-compat`、良性复合名词 `critical paths`/`P1 teams`、无否
    定词且后续转折子句仅涉非阻塞 P2/建议的已完成修复确认子句、光秃句点标题）时
    豁免；支持带计数修饰的阻塞标题（`### Blocking issues (2 open)`）、同行多标
    签计数（`- **P1** A. **P0** B.`），表格行按 GFM §4.10 先依未转义 `|` 切分
    再解行内反引号并保留字面 `\``，直接对原串匹配 `</details>`避免`U+0130`小写偏移错位，并消除嵌套引用 ReDoS；无共享合法 finding ID 且无共享非泛型技
术 token 的双语条目永不凭列表位置合并，裸分词`closed`仅在明确解决目标下剥
离（保留`R2-1: Closed on the main thread; ...`的编号），并拒绝丢弃自身携
带阻塞标签的`<summary>`折叠头；站立`CHANGES_REQUESTED` 永不按干净报告豁
免，`qwen-code-ci-bot`与`Verdict: ✅ merge-ready`（含加粗变体）仅在可见非
围栏首段声明干净判定且全文无非干净判定、无未解决阻塞散文/表格/标题缺陷时豁
免；快照条目强制校验 `body` 为字符串。`fixed`、`resolved`、`closed`、
`verified`是已完成处置数，不是开放发现数；必须依具名开放列或一般数量列判
断零开放汇总，不能因此丢掉缺陷描述。阻塞标题下的`None at this time`是占位
      行，不会丢弃后续真实列表；真正空的小节仍不产生发现。
    - 所有开放阻塞项一律禁止以`no-defect-claimed`驳回（不设作者豁免），且线程中
      非首条的维护者阻塞回复，以及后续跟有维护者重申复现/未修复的开篇阻塞项，无论
     `thread.resolved`真假均视作开放（OPEN）：只有针对该项本身在已验证 head 上获
      得的`not-reproduced`证据才能解除阻塞，不能借用另一条评论的实测；无
      standing`CHANGES_REQUESTED`且无后续维护者重申的真正已解决首条维护者阻塞
      线程允许`not-reproduced`，或在 `reason` 含提交关键字引导的 OID
      （`commit <7-40 hex>`或 40 位完整 SHA）或`report.md`已引用该线程时允许
     `no-defect-claimed`；
    - 对 `not-reproduced` 项在 **`report.md`与`comment.md`（存在时）两处可见正文**
      核对引用（屏蔽围栏/缩进代码块、粘贴门禁报错行、HTML 注释、表格否定状态格、中
      英文前导否定列表引导行以及反转的一/三方报告否定引用子句——除 `reproduce`/
      `observe`/`find any bug`等封闭正向核验动词外一律拒收，不误伤缺陷描述中
      的`ignores`/`does not verify`，不颠倒并列 `Verified A and did not verify B`，
      也不把 `<B> findings 1 and 2`泄漏给`<A> findings 3 and 4`——平台限定采用封
      闭白名单，区分真实分隔线与 Setext 标题边界，并对锚点数字 ID 要求非数字尾边
      界），支持原子 Markdown 链接标签 `[finding 2](urlB)`、牛津逗号、发现编号在
      前的逗号并列子句、仅紧贴正文上方的发现小标题（不跨越中间段落）、真实 GFM 表
      格掩码，以及覆盖 `#issuecomment-`、`#discussion_r`、`#pullrequestreview-`、
      `/files#r`、`changes#r`、`commits/<sha>#r`、带查询串 URL、6 位以上独立
      `#r<id>`和快照已知 ID（不误判 8 位日期或短`#r1`/`#r2`）的外来锚点隔离。

### 3. Skill 规程加固（`.qwen/skills/verify-pr/SKILL.md`）

- **Step 1、Step 7 与本地门禁**：当 `prepare` 写出 `pr<n>-review-threads.json` 时清
  理并提取 `~/.cache/qwen-verify/pr<n>/review-threads.sha256`，两处总览命令、容器
  Step 7 以及容器与 runner-backed VM 两条 `--require-guard` 发布配方均以
  `if [ -f …review-threads.json ] && [ -f …review-threads.sha256 ]` 条件保护，
  快照存在时强绑定 `--review-threads` 与 `--review-threads-sha256`，缺失时避免展
  开空 `$(cat …)` 报退出码 2（同步更新
  `scripts/tests/verify-pr-model-proxy.test.js` 的 shell AST 白名单与
  `scripts/tests/qwen-triage-workflow.test.js`）。
- **Step 3**：说明 `boundary-gate.json` 的 `uid` 记录机制，明确涉及权限/所有权/非
  root 调用的 PR 不得凭 root 容器运行签发 `merge-ready`。
- **跟进轮分类**：明确 `P..H` 或中途 delta 新增生产逻辑时，禁止仅凭重跑旧探针、旧
  变异和假二进制单测签发 `merge-ready`，必须补写新真实输入探针（含门控假阴性反
  例）与新变异行。
- **范围选择**：新增由 diff 触发的五轴**解包重打包与保真变换**对抗协议（源锚定全
  量差分 Oracle、含 FIFO 的文件类型矩阵、硬链接 inode 拓扑、含仅 symlink 异主与新
  注入文件的元数据/所有权/xattr 矩阵，以及非特权执行身份）。
- **方法与报告第 4 项**：补充代理信号门控假阴性攻击、外部工具新修复的真实二进制实
  测要求，以及 `assertions.json` `reviewCoverage` 机械契约。

## 设计决策与理由

- **每项开放发现须有新实测，不设作者或账本豁免**：维护者可能从 PR 作者同一账号发表独立
  复评，故无论 `author !== pr.author` 还是 `no-defect-claimed` 回复都不能撤回开放发现。
  即使作者是 PR 作者，也必须在已验证 head 上针对该项给出证据；`no-defect-claimed` 仅限
  已解决线程，且须说明解决提交 OID 或已发布引用。机器人生命周期/头部豁免绑定真实机器人
  作者；干净且带 /verify-pr 署名的报告保留独立的报告形态豁免。
- **将 `reviewCoverage` 放在 `assertions.json` 内**：无需跨 CI 与本地流程新增强
  制产物文件，同时保持合法 JSON 与既有消费者完全兼容。
- **CLI 层保持 `--review-threads` 显式传入，并在 `SKILL.md` 发布命令中强绑定**：
  兼顾既有稀疏签出 CI 与历史测试兼容性，同时令本地 `--publish` 在存在
  `review-threads.json` 时严格 fail-closed。

## 约束与风险

- `review-threads.json` 仍抓取最新 100 条顶层评论（超限时由 `issueCommentCount` 披
  露截断），超出最近 100 条窗口的顶层评论不在机械校验范围内。
- 五轴保真协议与中途 delta 探针门槛在规程层仍依赖执行体遵守覆盖与 _Not covered_
  披露契约；新增的 `uid=0` 告警与 `--review-threads` 门禁则在机械层堵住了导致
  `#18581` 误报 `merge-ready` 的两个静默绕过点。
- `verify-pr-check.mjs` 继续保持不运行时依赖其他仓库脚本，确保 CI 稀疏签出发布车
  道独立运行。

## 验证计划与验收标准

1. `scripts/tests/verify-pr-prepare.test.js`：验证 `review-sha256` 与
   `pr<n>-review-threads.json` 精确字节一致（拉取失败时不输出），且
   `requireBoundary()` 正确写入容器 `uid`（`0`、`1000` 及 POSIX 默认
   `process.getuid()`）。
2. `scripts/tests/verify-pr-check.test.js`：验证 `uid=0` 告警 / 非 root 静默 / 畸
   形 `uid` 报错、阻塞严重度标签分类（含代码围栏与零项标题负控）、复刻 `#18581`
   评论形态的 `extractBlockingReviewItems()`、跨 PR URL 拦截、`reviewCoverage` 校
   验与 `report.md` 引用检查，以及完整 CLI 宿主边界/摘要/植入文件拒绝对照。
3. `scripts/tests/verify-pr-model-proxy.test.js`：更新后的 `SKILL.md` 通过 shell
   AST 白名单审计，对 `review-threads.sha256` 与 `--review-threads` 的对抗变异全
   部被拒绝，并钉住 `SKILL.md` 新增的保真协议、中途 delta 门槛、代理信号规则、容
   器 `uid` 披露及 `--review-threads` / `reviewCoverage` 接线。
4. 所有改动文件通过 ESLint 与 Prettier 检查，并在隔离稀疏目录独立运行
   `scripts/verify-pr-check.mjs` 验证零额外脚本依赖。
