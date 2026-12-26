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
   线程、生效中的变更请求或维护者/可信 bot 的 `P0`/`P1`/`Critical`/`Blocker`
   评审评论是否均已在 `assertions.json` 与 `report.md` 中交代。

## 目标与范围边界

### 目标

- 在 `verify-pr-prepare.mjs --require-isolation`（及 CI `publish-verify`）写入
  `boundary-gate.json` 时记录容器进程 `uid`，在 `verify-pr-check.mjs` 中对畸形
  `uid` fail-closed 报错，在 `container` 轮次以 `uid=0`（`root`）运行时输出显式
  告警，并在放行 `merge-ready` 前要求结构化 `notCovered` 条目
  `{ kind: "root-only", axis: "metadata", detail }`。
- 当 PR 触及解包重打包/镜像派生路径（由可信 diff 路径计算的 `fidelityTriggerPaths`）
  或声明 `transform: "extract-repack"` / `"full-differential-oracle"` 时，强制要求
  经 `scripts/verify-pr-fidelity-probe.mjs` 产出的宿主侧五轴实测探针并绑定
  `--fidelity-probe` / `--fidelity-probe-sha256`。
- 为 `review-threads.json` 增加 SHA-256 摘要绑定（写入宿主 `pr.json` 的
  `reviewSha256`，并由 `verify-pr-prepare.mjs` 打印 `review-sha256`），在
  `verify-pr-check.mjs` 中以**纯结构化契约**执行阻塞评审机械覆盖校验（**规范
  GitHub URL 1 对 1 映射为 1 条阻塞项**，处置权威完全落在结构化
  `assertions.json reviewCoverage`，`report.md`/`comment.md` 仅执行确定性 URL/锚点
  存在检查）。
- 在 `.qwen/skills/verify-pr/SKILL.md` 中补齐：
  - 面向解包重打包与保真变换 diff 的五轴对抗验证协议；
  - 跟进轮或中途 delta 新增生产逻辑的 fresh-round 对抗验证门槛；
  - 代理信号门控的假阴性反例攻击，以及假二进制套件中新增外部工具修复的真实二进
    制实测要求；
  - 容器 `uid=0` 非 root 覆盖规范及 `--review-threads` / `--fidelity-probe` 发布
    门禁接线。

### 非目标

- 不在 `verify-pr-check.mjs` 中实现完整自然语言否定句语法分析、完整 CommonMark/GFM
  状态表推理或中英双语翻译配对启发式（仅做下文有界的引用否认语境检查）：
  结构化 `assertions.json` 字段（`transform`、
  `transformRecord`、`fidelityAxes`、`reviewCoverage`、`notCovered`）是唯一权威
  契约，保证门禁确定且精炼。
- 不把 `uid=0` 设为非 `merge-ready` 轮次的无条件硬错误：确实需要以 root 装包的
  容器轮次仍可运行，而告警、`root-only` `notCovered` 门禁与探针 `uid=0` 拒付共同
  阻断仅凭 root 跑测把非 root 权限路径签发为 `merge-ready`。
- 不自动排除 PR 作者本人的顶层评论：维护者经常用与提 PR 相同的账号发表独立复评
  （如 `#18581` 的 `7239376491` 与 `7239998370`）。
- 不从散文推断完整处置：`reviewCoverage.evidence` 与结构化 `reviewCoverage` 字段
  仍是权威；已发布引用检查限定为 URL/锚点存在性，并拒绝其支配子句否认验证、审阅或
  引用的引用（例如 `We have not verified <url>` 或
  `does not restate findings ... of <url>`），不做通用自然语言否定句语法分析。
- 不声称 `metadata` 轴在两棵树都归构建者所有的车道上见证了跨属主保留：非 root
  进程无法创建属主为其他 uid 的条目，而 `uid=0` 探针被拒付，因此 `uid`/`gid` 比对
  可以在零属主差异下通过。闭合它需要由具备 root 能力的准备步骤植入属主、再降权到
  非 root uid 后探测的夹具，以及探针记录是否观察到属主差异的字段；在此之前该轴
  只声称 mode/xattr/稀疏保留。
- 不对带佐证的 `/verify-pr` 头部豁免做作者门控：首部验证头加首部元数据标记、可见
  且点名 `Sandboxed verification:` 或 `Verdict:` 的首行，或末行精确脚注，即豁免
  任意作者，因为这三条通道按设计都可由作者书写，且历史验证发现由
  `previous-report.md` 承接。

## 技术方案

### 1. 容器执行 UID 记录与 root 门禁

- **`scripts/verify-pr-prepare.mjs`（`requireBoundary`）与 CI `publish-verify`**：
  在 POSIX 平台向 `boundary-gate.json` 写入非负整数 `uid`（CI 车道同步记录非 root
  `node` 电池用户的 `container_uid`）。
- **`scripts/verify-pr-check.mjs`（`gateRecordErrors`、`checkArtifacts`）**：
  - 当任意 `boundary-gate.json`（含 `ci-lane`）携带畸形 `uid`（非整数、负数或超
    过 `Number.MAX_SAFE_INTEGER`）时 fail-closed 报错。
  - 当 `boundary.mode === 'container'` 且 `boundary-gate.json` 记录 `uid === 0`
    时输出明确告警。
  - 在 `merge-ready` 且 `uid === 0` 时，强制要求 `assertions.json notCovered` 携带
    覆盖 `metadata` 的结构化条目 `{ kind: "root-only", axis, detail }`（按需可附
    `file-type` / `inode-topology`；拒绝 `content` 与 `sparse-layout`）。在任意
    uid/车道上强制互斥：同一轴不得同时在 `fidelityAxes` 标为 `measured: true` 又
    在 `notCovered` 披露为 `kind: "root-only"`。

### 2. 五轴保真变换协议与宿主探针绑定

- **`scripts/lib/verify-pr-review-state.js` 与 `scripts/verify-pr-prepare.mjs`**：
  基于可信变更路径列表（宿主 prepare 走三点 merge-base diff
  `git diff --raw --no-renames -z base...head`，避免 base 分支后续提交误触发
  未改镜像的 PR；浅克隆车道只取到两端而无 merge base 时回退到两点超集；CI `publish-verify` 走 GitHub GraphQL PR `files` 并在出现
  `RENAMED` 时补查 REST `previous_filename`；路径不可算或超出 100 文件窗口时
  fail-closed 记为 `null`）计算宿主可验的 `fidelityTriggerPaths`，连同 `commits`
  与 `reviewSha256` 在计算 `pr.sha256` 前一并写入宿主 `pr.json` 快照。触发关键词
  按**每个**路径分段经标点、camelCase 边界与 Unix `mk`/`un` 前缀拆分出的词元
  匹配（如 `vmRootfs.mjs`、`packImage.mjs`、`mkrootfs.sh`、`mkinitramfs.sh`），
  绝不按 basename 子串匹配。任意前缀/后缀/扩展名形态的
  `Dockerfile`/`Containerfile`/`Makefile`（如
  `scripts/verify-pr-vm-rootfs.Dockerfile`、`Makefile`）与镜像构建/发布工作流
  YAML（如 `.github/workflows/build-and-publish-image.yml`、
  `.github/workflows/publish-image.yml`）均无视脚本扩展名触发，
  `docker/`/`sandbox/` 下无扩展名的构建脚本也触发，并识别复数与复合提取形态
  （`images`、`zip`、`archive`、`decompress`、`create`、`genimage`、`mkdosfs`），
  且镜像构建动词与名词跨分段组合触发（如 `scripts/build_sandbox.js`、
  `scripts/rootfs/build.go`、`scripts/bake-image.sh`）。通用流水线动词
  （`prepare`、`publish`、`release`）只在构建目录（含 `.github/workflows`；
  如 `sandbox/image/prepare.sh`）跨分段生效，绝不在单个 camelCase 标识符内生效，
  因此无关的 `imagePrepare.ts` 钩子不会触发；裸 `tar`/`tarball` 词元不再误报普通
  工具。词表匹配不再受扩展名门禁限制（`.java`/`.nix` 等构建语言 fail-closed），
  `image`/`images`/`imagebuild`/`image-tools`、`rootfs`/`vm`/docker/container/disk
  等镜像构建目录、根构建文件 `justfile`/`Earthfile` 均触发，`.github/actions`
  与包内嵌套的 `scripts/`/`tools/` 目录亦纳入构建目录前缀。publish 车道的元数据拉取
  发生在发布时刻，而上下文盖的是本轮钉住的 head，因此查询同时请求 `headRefOid`，
  一旦不一致就写 `fidelityTriggerPaths: null` 并省略 `commits`。
- **`scripts/verify-pr-fidelity-probe.mjs`**：
  独立探针，对两个互不重叠的目录执行五轴实测（条目/树键使用字节级 `rel` 路径缓冲，
  非 UTF-8 文件名不会别名到诱饵文件；`file-type` 要求 `symlink`、`dangling-symlink`
  与 `fifo`，其能力在语料旁用 `mkfifo` 或 `python3 os.mkfifo` 回退实测、无法测量时
  fail-closed 保留要求；`inode-topology` 双向硬链接等价
  类，`metadata` 比较 mode/uid/gid/`mtime`/`rdev` + 经 `python3 os.listxattr`/
  `os.getxattr` 读取的 Linux 扩展属性并如实记录 `ownershipVariationObserved`，
  `content` 64 位 SHA-256 清单，`sparse-layout` 同时校验
  `0 <= allocatedBytes < logicalBytes` 与基于源分配块的容差以拒绝部分空洞实化），
  以 `O_NOFOLLOW` 原子落盘（拒绝 FIFO、符号链接与硬链接）输出带规范
  `manifestSha256` 的 `schema: "verify-pr-fidelity-probe-v1"` 产物。探针在测量前
  拒绝任何跨树 `(dev, ino)` 重叠（含两个根目录自身）；树内硬链接分组不受影响。
- **`scripts/verify-pr-check.mjs`**：
  - 要求每轮 `merge-ready` 同时声明一致的 `assertions.json transform`（`"none"` |
    `"extract-repack"` | `"full-differential-oracle"`）与 `report.md` `Methodology`
    小节中可见的 `**Transform.** <value>` 行（基于 `markdown-it` token 流计算，
    使行内代码 `` `<details>` `` 不会打开假折叠、折叠内标题不截断 `Methodology`、
    行内 `</details>` 正确关闭折叠）。裸列表项只有在下一可见行是 `**Boundary.**`
    声明时才开启 Methodology。
  - 当宿主 `fidelityTriggerPaths` 非空、为 `null`，或在绑定评审的宿主上下文中缺省
    时（拉取失败导致 `reviewSha256=null` 时保留单行错误路由），或 `fidelityAxes`
    非空时，fail-closed 拒绝 `transform: "none"`。
  - 对 `extract-repack` 与 `full-differential-oracle` 两类变换均强制要求：
    - 五轴 `fidelityAxes` 完整且绑定至已验证 `headRefOid`；
    - `assertions.json transformRecord`（`{ sourcePath, targetPath }`）与探针
      `sourceRealpath`/`targetRealpath` 精确一致；
    - 宿主侧 `--fidelity-probe` 无条件配对 `--fidelity-probe-sha256` 且位于 PR 可写
      树之外（无条件拒绝产物目录内植入的 `fidelity-probe.json`）；
    - `manifestSha256` 校验通过、非 root `uid` 与 `boundary-gate.json` 一致（当
      `metadata` 未观察到跨属主 uid/gid 差异时发显式告警）、`xattrsSupported === true`
      且 `xattrsObservedCount >= 1`、`dangling-symlink` 观测、真实稀疏分配，以及在
      剥除 HTML 注释的 `report.md` 可见正文中引用 12 位 `manifestSha256` 前缀。
  - CI `publish-verify` 在 `$pub_ctx_dir/fidelity-probe.json` + `.sha256` 存在时
    透传之，否则对变换类 `merge-ready` fail-closed 拒绝。宿主编排的
    `verify-pr-bwrap-host.mjs` 与 `verify-pr-vm-runner.mjs` 均支持接收并向
    `verify-pr-check.mjs` 透传 `--fidelity-probe` + `--fidelity-probe-sha256`。

### 3. 纯结构化阻塞评审覆盖门禁

- **`scripts/lib/verify-pr-review-state.js` 与 `.github/workflows/qwen-triage.yml`**：
  将 `REVIEW_STATE_QUERY`、`reviewState()`、`writePublishReviewContext()` 与
  `--advanced`/`--classify-refusal` 状态检查抽取到零外部安装共享模块，直接被 CI
  `publish-verify` 稀疏检出消费。`qwen-triage.yml` 在发布/更新
  `verify-state=running` 状态评论且确认 `live_state=OPEN` 之后再抓取初始
  `review-threads.json` 与 `review_sha256`，避免 bot 自身的状态评论导致发布时误判
  `review-state-advanced`。CI `publish-verify` 仅信任宿主环境传入的
  `VERIFY_REVIEW_SHA256`（绝不回退读取 PR 可写 `context.json`），并在判定并发新评
  审降级前精确校验拒绝前缀。
- **`scripts/verify-pr-check.mjs`**：
  - 新增 `--review-threads <snapshot>` 与 `--review-threads-sha256 <64-hex>`，沿用
    与 `--context` / `--guard` 相同的宿主信任边界校验（拒绝工作树内路径、文件系统根、
    硬链接、符号链接、非普通文件、摘要失配、`--require-guard` 下缺摘要、产物目录内
    植入 `review-threads.json`、非 `--publish-lane` 缺 `trustClassification`，以及
    `--publish-lane` 缺宿主 `--context`）。
  - 导出 `hasBlockingSeverityTag(body, { author })`、
    `extractBlockingReviewItems(reviewData, { coordinates })`、
    `checkReviewThreads(text, { coordinates })` 与
    `reportMentionsReviewUrl(reportText, url)`。其规则如下：
    - `hasBlockingSeverityTag` 跳过 `/verify-pr` 报告（末条非空行精确匹配署名脚
      注，或以 `<!-- qwen-triage:verify -->` / `<!-- qwen-verify -->` 开头并由
      首部验证元数据标记或可见 `Sandboxed verification:`/`Verdict:`/`判定：` 行
      佐证，因为历史验证发现由 `previous-report.md` 承接而不计入
      `reviewCoverage`）及 bot 账号发表的生命周期头（人类维护者复用生命周期 bot
      头、裸无佐证验证标记或在正文中间引用验证脚注仍在校验范围内）。对剩余评论先
      解析代码块之外的机读 `<!-- qwen-review-ledger {...} -->` JSON 账本（含
      `sev: "C"` / `P0` / `P1` / `Critical` / `Blocker` 发现即判为阻塞），随后剥
      离 HTML 注释、围栏代码块（追踪引用块嵌套深度）、CommonMark §4.4 缩进代码块
      与行内代码跨度，归一化全角方括号与字母，匹配显式
      `[P0]`/`[P1]`/`[Critical]`/`[Blocker]` 标记（排除 Markdown 链接
      `[Tag](url)`）、行首严重度标签（`Critical: ...`、`- **P1:** ...`、
      `- **Critical** Data loss ...`——闭合粗体标记同样是标签分隔符）、ATX
      严重度标题（`## Critical`、`## P1 leaking fd in writer`、
      `## P1 (fail-open)`），或独立 Markdown 管道表格严重度单元格
      （`| P1 | ... |`、`| P1 fail-open | ... |`、`| P1 🔴 |`、
      `| Critical overflow | ... |`、`| **Critical:** Null deref |`）。扫描 HTML
      并读取原样透传的 HTML 块可见文本（`<div>[P1] …</div>`、`<p>`、
      `<table>`、`<h3>`）。注释掩码改由解析器自身的 CommonMark 分类给出而非
      手写扫描器：只有块首未闭合的 `<!--` 才隐藏其后内容，行中或反引号内的
      起始符都是字面文本；`<details>` 的闭合折叠体与 raw-text 元素（`script`、
      `style` 等）保持不可见，折叠的直接 `<summary>` 子级与 `open` 折叠仍可见，
      引号属性值内的 `<details>` 只是文本而非标签，HTML 注释
      按词法解析（引号属性与 raw-text 元素内不产生注释，`--!>` 亦可结束注释），
      容器结束标签会关闭其内打开的折叠，行内标签不拆词，折叠深度由 HTML 感知扫描器
      按源码行归属。强调符串由单一线性字符类匹配而非嵌套量词（星号套
      星号会指数回溯，36 字符的 `## P1 ` 加 30 个星号即可挂死 publish 车道判定）。
      标签只有在完整且锚定行尾的零计数或已解决断言下才予豁免
      （`**Critical:** 0`、`**P0:** none`、`Blocker: 无`、`## Critical (0)`、
      `## Critical — 0 issues`、`## P1 fixed in 91e4aa8d`、`## P1 已修复`）；仅以
      这些词元开头的描述仍判阻塞（`## P1 0-click RCE`、
      `## P1 fixed-width overread`、`## Critical verified builds crash`、
      `## Critical none of the retry paths work`、`## P1 无法启动`），带开放线索
      的已解决声称（`fixed in abc1234 but still crashes`、`已修复但仍崩溃`）不
      构成豁免。无括号的散文 `P0`/`P1` 按句判定：只有句子以修复断言开头且
      标签是该断言的宾语时才豁免（`Fixed P1 in commit abc1234.`）；动词出现在
      句中别处只是在描述缺陷，仍然阻塞——
      `The P1 is in the closed-socket path.`、
      `Found a P1 in the verified-email flow.`、`P1 fixed-width overread`。每个严重度词在任意表格列都采用同一限定形式——既无缺陷名词白名
      单，也无严重度列标题要求，二者曾使 `Critical overflow` 漏检而
      `P1 overflow` 阻塞。严格 2 列行中另一格为零计数或带单位的数值度量，才是
      该行报告指标而非发现的正面证据（`| Critical path | 120ms |`、
      `| Critical | 0 |`），且不限列标题名称。计数列不构成豁免，无论是裸数字
      （`| Critical overflow | 3 |`）还是带名词（`| Critical regression | 1 regression |`、
      `3 issues`）；只有零计数才豁免（`0 issues`、`0 crashes`）。标签也不因其装饰
      或容器而失效：任务列表项（`- [ ] P1: worker leak`）、带 emoji 的标题
      （`## 🔴 P1 leaking fd`）与多词描述（`| Critical regression in auth |`）都是
      同一个标签；而作为列表项首个子块的围栏仍是代码，不会造出幻影阻塞项——
      但仅当该列表项确实延续它时成立：空行后接顶格散文即结束该列表项，那段散文
      是真实阻塞项。Setext 下划线（`P1 leaking fd` 下方 `===`）使该行成为标题；
      标签也可以把描述放在下一行（`**Critical:**` 后接
      `The collector leaks one fd per round.`）。两者复用同一套标签规则与豁免，
      且下一行本身若是标签，则属另一条目而非描述。
    - `extractBlockingReviewItems` 强制校验 PR URL 坐标归属，并按**规范 GitHub URL
      1 对 1 映射为 1 条阻塞项**（无双语重复计数、无散文状态表推理）：
      - 每条未解决行内评审线程（`resolved: false`）；
      - 每条包含维护者或可信 bot 阻塞标签的已解决行内线程（`resolved: true`；但隶
        属生效中 `CHANGES_REQUESTED` 评审、阻塞评论不在首条，或其后仍有维护者跟帖回
        复的线程按结构视为 `resolved: false`）；
      - 每条生效中的 `CHANGES_REQUESTED` 评审（`resolved: false`）；
      - 每条非 `DISMISSED` 且带显式阻塞标签的维护者或可信 bot `reviewBody` 或
        `issueComment`（`resolved: false`，按规范 URL 去重）。
    - 当 `reviewSha256` 缺失/为 `null`/旧快照、携带 `reviewSha256` 却省略
      `--review-threads`、某条线程的 `comments` 数组为空（其正文从未取回，无法
      分类），或发生硬截断（`thread.commentCount > comments.length`，或
      `reviewCount > 100` 且 `reviewBodies.length >= 100`）时，拒绝 `merge-ready`。
      对于 100 条窗口截断（`issueCommentCount > 100`，或 `reviewCount > 100` 且
      `reviewBodies` 少于 100 条），输出告警并要求 `assertions.json notCovered` 携带
      结构化 `{ kind: "issueComments" | "reviews", detail }`（_Not covered_ /
      `**未覆盖**` 散文仅供阅读）。
    - 校验 `assertions.json reviewCoverage` 条目 `{ url, status, evidence | reason }`
      （`reproduced`、`not-reproduced`、`not-measured`、`no-defect-claimed`）：
      - 遗漏任意阻塞项，或标为 `reproduced`/`not-measured` 时拒绝 `merge-ready`。
      - 开放阻塞项拒绝 `no-defect-claimed`；须以非空 `evidence` 标为
        `not-reproduced`，且 `report.md` 与 `comment.md`（若存在）均通过确定性 URL/
        锚点存在检查（`reportMentionsReviewUrl`，强制 `(?!\d)` 数字边界、忽略 HTML
        注释与围栏代码块，并拒绝否认验证/审阅/引用的支配子句）。
      - 已解决的维护者阻塞线程可标为 `not-reproduced`（附引用），或标为结构化
        `no-defect-claimed`：要求 `resolvedBy`（7-40 位十六进制提交 OID，并经宿主
        `context.json` `commits` 校验；宿主无提交列表时 fail closed）与等于已验证
        head 的 `verifiedHead`。`reason` 仍为必填自由文本且永不被解析；自由散文或
        报告引用不能替代结构化字段。

- **`scripts/verify-pr-vm-runner.mjs` 与 `scripts/verify-pr-vm-local.mjs`**：
  两者均接收并透传 `--fidelity-probe` + `--fidelity-probe-sha256`，使本地
  microVM 流程与 bwrap 宿主一样可认证变换轮。透传可选 `--review-threads`（基于已载入的快照优先选择同目录
  `pr<N>-review-threads.json`，在 `reviewSha256` 为 `null` 时返回 `null`）与可选
  `--fidelity-probe` + `--fidelity-probe-sha256`，核验摘要一致后转发给
  `verify-pr-check.mjs`。

### 4. 技能规程加固（`.qwen/skills/verify-pr/SKILL.md`）

- **步骤 1、步骤 7 与本地校验门禁**：与 `pr.sha256` 并行落盘
  `~/.cache/qwen-verify/pr<n>/review-threads.sha256`，在总览、容器步骤 7 与 VM
  发布命令中使用 `if [ -f …review-threads.json ] && [ -f …review-threads.sha256 ]`
  守卫，并在变换轮次补充宿主 `--fidelity-probe` + `--fidelity-probe-sha256` 用法。
- **步骤 3**：明确容器 `uid` 记录及禁止以 root 单独签发权限/所有权 diff 为
  `merge-ready` 的规则。
- **跟进轮次分类**：当 `P..H` 或中途 delta 新增生产逻辑时，强制要求 fresh-round
  对抗探针（含门控假阴性反例）与新增变异。
- **范围选择**：新增按 diff 触发的五轴**解包重打包与保真变换**对抗验证协议。
- **方法与报告第 4 项**：补充代理信号门控假阴性攻击、假二进制修复的真实二进制复
  测，以及每个可见阻塞标签按规范 GitHub URL 独立计项的 `assertions.json`
  `reviewCoverage` 结构化契约。

## 设计决策与权衡

- **以纯结构化契约替代自然语言散文启发式**：早期迭代尝试从自由散文中解析中英否定
  语法、GFM 状态表与双语译文配对，导致校验器膨胀至约 9,700 行且反复引入边界回归。
  收敛为由宿主摘要（`reviewSha256`、`fidelityTriggerPaths`、`commits`、
  `manifestSha256`）背书的确定性结构化契约（每个可见阻塞标签按规范 GitHub URL
  独立计项，隐藏双语镜像不重复）后，体量减半且全部安全与保真边界保持严格
  fail-closed。
- **对每条开放阻塞项要求实时证据而非作者豁免**：维护者常使用 PR 作者本人的 GitHub
  账号发表独立评审，因此开放阻塞项绝不接受 `no-defect-claimed`。bot 生命周期头豁免
  绑定到 bot 作者；`/verify-pr` 报告（带验证头或末行精确署名脚注）按类排除，使历
  史验证轮次由 `previous-report.md` 承接，避免作为开放评审评论无限累积。
- **将 `reviewCoverage`、`transform`、`transformRecord` 与 `fidelityAxes` 收纳在
  `assertions.json` 中**：避免在 CI 与本地工作流中新增强制产物文件，同时对现有 JSON
  消费方保持向后兼容。

## 约束与风险

- `review-threads.json` 抓取最新 100 条顶层评论与最新 100 条正式评审（超过 100 条时
  由 `issueCommentCount` / `reviewCount` 披露截断）；超出 100 条 GraphQL 窗口的历
  史记录不在机械校验范围内，必须经结构化 `notCovered` 显式披露。
- 在 1 规范 URL = 1 阻塞项口径下，门禁机械强制覆盖的是**每条阻塞评审 URL**：包含
  多条 `[P1]` 的单条维护者评论对应 1 条 `reviewCoverage` 键，验证方的 `evidence`
  字段与报告正文须覆盖该评论内的全部要点。
- 保真探针对两个互不重叠目录执行五轴对比（`file-type`、`inode-topology`、
  `metadata`、`content`、`sparse-layout`），但不证明目标目录的生成来源（例如通过
  `cp -a` 拷贝而非真正调用解包重打包工具生成目标目录，超出事后文件系统对比器的判
  定边界）。
- `verify-pr-check.mjs` 仅导入 `scripts/lib/entry-point.js` 与
  `scripts/lib/verify-pr-markdown.mjs`（内含 vendored
  `scripts/lib/vendor/markdown-it.esm.min.mjs`），
  `scripts/verify-pr-fidelity-probe.mjs` 仅导入 `scripts/lib/entry-point.js`，
  `.github/workflows/qwen-triage.yml` 消费 `scripts/lib/verify-pr-review-state.js`
  （以上均已纳入 CI `publish-verify` `scripts/lib/` 稀疏检出，发布阶段零外部
  `npm install`）。

## 验证计划与验收标准

1. `scripts/tests/verify-pr-prepare.test.js`：验证宿主 `pr.json` 写入 `review-sha256`
   与 `fidelityTriggerPaths`，以及 `requireBoundary()` 对容器 `uid`（`0`、`1000`
   及 POSIX `process.getuid()`）的记录。
2. `scripts/tests/verify-pr-check.test.js`（真实 Linux 目录树与探针 CLI 用例）：
   验证 `scripts/verify-pr-fidelity-probe.mjs` 五轴实测与逐轴退化拦截
   （`file-type`、`inode-topology`、含真实 Linux 扩展属性的 `metadata`、`content`、
   `sparse-layout`）、`manifestSha256`、`uid=0` 拒付以及 CLI 摘要与植入文件拦截。
3. `scripts/tests/verify-pr-check.test.js`：验证 `uid=0` 告警与 `root-only` 互斥、
   `transform` + `fidelityTriggerPaths`、纯结构化 `hasBlockingSeverityTag()`、
   每个可见阻塞标签独立计项的 `extractBlockingReviewItems()`、
   `reportMentionsReviewUrl()`、`reviewCoverage`、硬/软窗口截断及完整 CLI
   宿主信任边界校验。
4. `scripts/tests/verify-pr-model-proxy.test.js`、
   `scripts/tests/qwen-triage-workflow.test.js`、`scripts/tests/verify-pr-vm-*.test.js`、
   `.github/scripts/qwen-triage-workflow.test.mjs`、ESLint、Prettier、`actionlint`
   与工作流体积门禁全部通过。
