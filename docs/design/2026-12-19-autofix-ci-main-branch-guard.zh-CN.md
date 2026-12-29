# 通用主干 CI 守护与自动提交修复 PR（`autofix-ci`）

[English](2026-12-19-autofix-ci-main-branch-guard.md) | [简体中文](2026-12-19-autofix-ci-main-branch-guard.zh-CN.md)

**状态：** 提案（S1–S5 实施中；S6 延后至二期）  
**日期：** 2026-12-19

## 1. 问题陈述

当仓库默认分支（例如 `main`）的 CI 变红时，该故障会传播到所有在途 PR，表现为继承性基线红灯并阻塞发布。开发者和 PR 维度的自动化工具（`/autofix-pr`）会被迫重复排查同一个上游问题，甚至在无关 PR 上做出错误绕过。

与此同时，如果对每一次红灯都盲目提交修复 PR，会迅速制造大量噪音：runner 掉线、磁盘满等基建故障、已被新提交覆盖的过时 run、外部服务不可用、无法复现的瞬时抖动，以及连续提交或多位维护者本机同时开出的重复 PR，都会迅速消耗团队信任。

Qwen Code 目前已经具备 PR 维度的看守与修复能力（`/autofix-pr`、`AutofixConcurrencyGate`、`AutofixPrWatchesDialog` 与 Web Shell `EventInbox`），但缺少一个**通用、与仓库无关**的产品能力来监控默认/指定分支的 CI 健康度、过滤非可操作噪音、在隔离环境中验证本地复现并受控提交 Draft 修复 PR。

## 2. 现状

- **CLI 与 Core（`/autofix-pr`）**：已提供确定性 helper（`packages/cli/src/commands/autofix-pr/`）、受门控的 `autofix_pr` 工具（`packages/core/src/tools/autofix-pr.ts`）与内置技能（`packages/core/src/skills/bundled/autofix-pr/SKILL.md`），但完全限定在已有 PR 上。
- **Daemon（`packages/serve/`）**：已提供按工作区隔离的 PR 监视列表（`GET /autofix-pr/watches`）、机群并发闸门（`AutofixConcurrencyGate`）和 SSE 事件流，但尚未追踪默认分支 CI 守护状态。
- **Web Shell（`packages/web-shell/`）**：在 `AutofixPrWatchesDialog` 展示 PR 监视、在 `EventInboxPanel` 展示可操作待办，尚无主干 CI 守护控制入口与事件类型。
- **仓库专属工作流**：个别仓库可自行搭建 GitHub Actions 流水线，但 Qwen Code 尚未提供面向任意 GitHub 仓库、无需部署复杂云端工作流即可使用的通用产品能力。

## 3. 目标与范围边界

### 目标

1. 交付一套**通用、与仓库无关**的产品能力（`qwen autofix-ci`、`autofix_ci` 工具、`/autofix-ci` 内置技能、Daemon 管理路由与 Web Shell 集成），适用于任意 GitHub 或 GitHub Enterprise Server（GHES）仓库。
2. 沿用 `/autofix-pr` 的安全分层：将**确定性安全校验（helper）**与**推理和编辑（Agent）**严格分离。
3. 通过五级漏斗消除噪音 PR：已落定 run 过滤、过时提交（superseded）抑制、基建故障分类与首次自动重跑、规范化失败签名去重（本地 + 远端 open PR）、以及强制本地复现（`fail-before` -> `pass-after`）。
4. 同时支持最小前向修复与单提交干净回滚（`fix_or_revert`），默认仅创建 **Draft PR**，并支持创建后可选交接 `/autofix-pr` 跟进。
5. 保持 Web Shell 界面紧凑克制，复用 `AutofixPrWatchesDialog` 与 `EventInbox`，并严格守住 `managed-host` 产物零 daemon 耦合不变量。

### 非目标与范围边界

- **零仓库专属硬编码**：产品代码不得硬编码任何仓库名、workflow 名、bot 账号、包管理器或测试框架；项目差异全部收敛到配置层。
- **禁止直推受守护分支、禁止自动合入**：`autofix-ci` 永不推送目标主干分支、永不自动合入 PR，且默认强制 `draft: true`。
- **禁止盲猜修复**：在隔离 worktree 中无法本地复现同一报错时，必须拒绝推送代码，仅输出结构化诊断报告（`triage_only`）。
- **禁止投机凑绿**：严禁通过跳过测试（`skip`/`xit`）、删除断言或放宽 lint/CI 门禁来制造绿灯。
- **S6（`setup-github` GitHub Actions 工作流模板）** 留待 S1–S5 稳定后的后续阶段。

## 4. 方案设计

### 4.1 分层架构（切片 S1–S5）

```text
Web Shell (S5)   AutofixPrWatchesDialog（紧凑的「主干 CI 守护」区段）
                 EventInbox（main_ci_guard 可操作事件）
                     │  （仅在 daemon 声明 `autofix_ci_guard` 能力时挂载）
Daemon (S4)      GET /autofix-ci/status、POST /autofix-ci/probe、PUT /autofix-ci/config
                 （以及 /workspaces/:workspace/autofix-ci/* 工作区限定路由）
                 每个分支的 state 文件由独立文件锁保护
                     │
Core & Skill     工具 `autofix_ci`（仅在激活内置 `/autofix-ci` 技能时按需注册）
(S3)             内置技能 `/autofix-ci`（按会话激活运行时门控，cron tick 也能加载）
                 `@qwen-code/settings` 中的 `ciGuard` 配置 schema
                     │
CLI Helpers      `qwen autofix-ci probe | ci-log | rerun | prepare | publish | reconcile | status | cleanup`
(S1 & S2)        确定性文件锁、worktree 完整性校验、diff/路径护栏、远端 PR 去重
                 支持模块位于 `packages/serve/src/support/commands/autofix-ci/`
                 （CLI 入口在 `packages/cli/src/commands/autofix-ci.ts`），无需边界白名单条目
```

### 4.2 五级守护漏斗

1. **零 LLM 门禁与分诊（`qwen autofix-ci probe [--gate]`）**
   - 解析目标仓库（`--repo`、`--host` 或本地 git remote）与目标分支（`--branch`、`ciGuard.branch` 或通过 GitHub API / `origin/HEAD` 自动探测默认分支）。
   - 查询目标分支近期 push workflow runs（应用 `workflows` 显示名白名单与 `ignoreWorkflows` 黑名单），并通过分页 `head_sha` 查询拉取 `tipSha` 的全部 run，按 `workflowId`/`workflowPath` 对尖端检查分组，确保同名 workflow 不会互相折叠；若 tip 列表不完整（`tipComplete === false`），延迟绿态/恢复判定（`waiting`）。由分支历史推断出的候选绿色基线会先用一次完整的按 SHA 列表确认后再写入；列表不完整时保留上一次已确认的基线，完整列表若证伪该候选则将其丢弃（仅保留与之不同的更早已确认基线，否则为 `null`），既不信任被截断的分支历史，也不会把已被证伪的 SHA 当作自身回退值。
   - **主干已绿**：若最新提交 `tipSha` 的全部受监控 workflow 已落定全绿（且无未落定失败且 tip 列表完整），返回 `action: "healthy"`；若同时存在本守护开出且未合入的陈旧 Draft PR 且开启 `closeStaleDraftOnGreen`，则返回 `action: "reconcile"`。
   - **过时抑制（Superseded）**：若旧提交上的红灯已被更新提交上的同 workflow 绿灯或更新 run 覆盖，直接忽略。
   - **并发取消过滤**：跳过非超时/非失败的 `cancelled` run。
   - **基建故障分类**：使用内置通用基建正则（runner 断连、磁盘耗尽、checkout RPC/TLS 传输错误、容器初始化失败、GitHub Actions runner 内部错误）叠加 `ciGuard.infraFailurePatterns` 检查失败 job 日志/步骤/annotations。当该 run 全部失败 job 均命中基建模式且 `runAttempt === 1` 且开启 `autoRerunInfra` 时，返回 `action: "rerun_infra"`；传入 `--apply-rerun`（或工具参数 `apply_rerun: true`）时直接执行单次 rerun 且不唤醒 LLM、不开 PR，而仅 `--gate` 会把它标记为可操作并唤醒任务。
   - **规范化失败签名**：基于 `(workflow, job, 规范化故障定位)` 计算稳定 SHA-256 前缀（`sig12`），内建识别常见编译器/测试器诊断（Vitest/Jest、Pytest、Go test、Maven/JUnit、Cargo、TypeScript `TSxxxx`、ESLint），无法解析时确定性退化为 `workflow::job::failedStep`。提取故障定位前会先对每行日志做头尾截断，且 TypeScript 提取器围绕 `: error TS` 做有界线性手工解析，保证面对超长单行日志仍为线性时间。
   - **本地 + 远端双去重**：
     - 检查本地状态文件（`autofix-ci-<branchSlug>-state.json`）中的在途锁、同签名退避冷却、单签名最大尝试次数与 `maxOpenFixPrs` 上限。
     - 扫描远端 open PR 列表，匹配分支前缀 `autofix-ci/` 或正文隐藏 HTML 标记 `<!-- qwen-autofix-ci:v1 sig=<sig12> ... -->`，防止团队多位开发者同时开启本地守护时重复开 PR。
   - 在 cron `--gate` 模式下始终以退出码 `0` 结束：当存在可操作事项（`fix`、`reconcile`，或未带 `--apply-rerun` 的 `rerun_infra`）或发生永久拒绝（向 stdout 输出带编码的拒绝 JSON 行）时输出结构化 JSON，健康/安静或瞬时（`busy`）情况完全不输出；计划门禁在未传 `--force` 时还会遵守 `ciGuard.pollIntervalMinutes`，保持周期巡检零 LLM token 消耗。

2. **隔离工作树准备（`qwen autofix-ci prepare`）**
   - 在 `.qwen/tmp/autofix-ci-<branchSlug>-<sig8>` 基于失败提交创建 detached linked worktree；若 fetch 远端分支后仍无法解析该提交，`prepare` 以 `no_failed_job` 拒绝，绝不替换成分支尖端。复用 `autofix-pr` 同源的 `.git` gitfile 完整性校验（`untrustedGitfile`）与文件锁。
   - 绝不修改用户当前工作区。
   - 收集截断后的失败 job 日志尾部（由 `provider.ts` 内置的 `tailJob` 处理）以及嫌疑提交清单（`git log --format=%H%x09%s <lastGreenSha>..<baseSha>`，上限 20 笔；无已确认绿色基线时改用 `git log --max-count=20 <baseSha>`，让短历史也返回全部可用提交），写入受控 `.qwen/tmp/autofix-ci-<branchSlug>-brief.md`。
   - **清理与状态保留**：常规 `cleanup`（不带 `--all`）仅在当前活跃 worktree 干净时移除；若其脏、不可读或无法非强制移除，则以 `worktree_dirty`（`next: "report"`）拒绝并同时保留文件与 `state.activeWorktree`；仅 `--all` 显式丢弃。所有干净检查均显式传入 `--untracked-files=all`，不会因用户的 `status.showUntrackedFiles` 设置而丢弃未跟踪文件。

3. **Agent 调查、本地复现与修复/回滚**
   - 所有 CI 日志、workflow 输出与提交信息均视为不可信数据（防 Prompt Injection）。
   - **强制 `fail-before` 复现**：必须在隔离 worktree 中先运行仓库对应检查并复现出同一报错。若无法在本地复现（特定 OS/环境、外部服务、缺失凭据或未复现抖动），Agent 必须停止并输出结构化 `triage_only` 诊断报告，严禁改代码或调用 `publish`。
   - **策略决策（默认 `fix_or_revert`）**：判断最小前向修复是否清晰收敛，或对明确的单笔坏提交执行干净的 `git revert --no-edit <suspectSha>` 是否风险更低；严格遵守 `fix_only` / `revert_only` 配置。
   - **强制 `pass-after` 验证**：重跑复现命令与对应包验证命令，将准确命令与结果写入发布元数据。

4. **受控 Draft PR 发布（`qwen autofix-ci publish`）**
   - Agent 禁止绕过 helper 直接 `git push` 或 `gh pr create`。`publish` 执行以下二次校验：
     1. worktree gitfile 完整性、工作树干净、存在非空文件改动，且 `HEAD` 严格继承自基准提交并领先至少 1 笔提交。
     2. Diff 预算：变更文件数 `<= maxChangedFiles`（默认 `10`）、总变更行数（新增 + 删除）`<= maxNetLines`（默认 `300`）；二进制文件改动会被直接拒绝，而非按 0 行计入。
     3. 受保护路径护栏：拒绝触碰 `protectedPaths`（默认 `['.github/workflows/**']`）中任意 glob 的改动，除非操作者显式清空配置。
     4. 反投机静态 diff 护栏：拒绝新增跳过测试标记（`it.skip`、`it.skipIf`、`describe.skip`、`suite.skip`、`test.skip`、`test.describe.skip`、`test.fixme`、`xit`、`xdescribe`、`@pytest.mark.skip`、`@Disabled`、`#[ignore]`、`t.Skip`），除非经 `validateRevertCandidate` 证明为基准祖先单提交的干净树/权限逆向回滚。对于零上下文 diff，会按新增行号扫描完整的候选 JS/TS 测试文件，保留多行测试调用的外层调用上下文；跳过选项文本会跨未改动行保留上下文，并逐字符记录是否来自新增行，因此把已有 `skip:` 的下一行从 `false` 改为 `true`、仅新增/改名 `skip:` 键名行而真值或字面量/模板原因（如 `skip: 'flaky on macOS'`、``skip: `flaky on ${process.platform}` ``）留在未改动行，都会被识别，同时既有跳过保持不变；`t.skip(...)`/`ctx.todo(...)` 这类测试上下文跳过调用（覆盖方括号访问、跨行链式调用、可选调用，并把回调参数纳入可能的上下文根，因此测试回调参数上的任意跳过调用无论是否数值参数都拒绝，而仅在非上下文分页接收者上放行数值字面量 `.skip(2)` 调用）以及带插值的模板原因同样拒绝；绑定在选项字面量或属性赋值中的 `skip`/`todo` 非假值（如 `const opts = { skip: true }`、`opts.skip = 1`、`skip: process.env.CI`、简写 `{ skip }`、析取 `skip: false || ...`、链式方括号 `this.opts['skip'] = true`，以及 `||=`/`&&=`/`??=` 逻辑赋值）以及 `skipIf`/`runIf` 选项同样拒绝；喂入简写选项或选项属性/计算键的变量赋值（含带类型注解、多声明符与成员赋值、内联逻辑/三元选项、如 `{ skip, retry: 1 }` 与 `{ ...base, skip }` 的多键或展开简写块、续行以任意表达式或辅助函数 `return` 开头的跨行逻辑或箭头返回续行、多行函数签名、导出的箭头辅助函数，以及所属变量/函数作为测试选项到达测试调用参数的多行或返回选项对象，含拆分/多行测试调用且仅在调用参数阶段匹配（含嵌套辅助调用、IIFE、展开与下一行选项对象花括号），跨多行包装调用及测试参数内的内联包装选项字面量（如 `Object.freeze({...})`）、跨行启用绑定选项对象属性值、跨行对象展开传播、单行、多行、多声明符与带类型注解的剩余属性解构、数组解构选项副本、类型注解声明与括号解构赋值、包装调用参数引用、单行、多行及嵌套 `Object.assign` 原地赋值与跨行包装参数保留选项绑定，未改动行上的跳过选项声明也会被跟踪，因此把既有跳过绑定新传入测试调用会被拒绝、而未受影响的既有跳过以及非 skip 字段成员读取保持放行，并采用词法作用域绑定，使回调内局部分页选项不会泄漏到无关外层绑定）、测试 API 跳过的别名引用（含单行、拆分与多行解构默认值、跨行别名接收者与跳过成员访问、非空断言、带括号或尖括号类型断言，以及来自 `it`/`test`/`describe` 与测试上下文根 `t`/`ctx`/`context`/`this` 的解构和类型断言别名，及借其形成的两步别名；嵌套遮蔽在离开作用域时恢复外层绑定，仅在该绑定被直接重赋值时失效，函数参数、catch 与解构绑定同样形成遮蔽（含单行函数/箭头文本范围，且不隐藏同一行外层使用），`$` 前缀标识符以显式边界匹配，且仅在新增行上触发）以及测试选项对象内的真值计算键同样拒绝，而普通对象字面量、数组元素、接口、非测试调用参数对象（包括分页 `skip` 偏移与未加引号的 `[skip]` 键）、测试体局部选项对象、多行解构参数（含重命名键、尾随参数、类型注解、对象模式计算键不视为遮蔽而数组解构元素仍视为遮蔽，以及含三元冒号的默认值）以及不再引用测试根的类型断言后成员读取保持放行；选项变量参数截断从匹配到的测试调用开始而非同一行更早的箭头或函数，单行箭头与函数遮蔽掩码支持含逗号的括号表达式体、嵌套平衡括号与嵌套花括号且不隐藏调用参数分隔符之后或函数边界外的外层使用；测试回调参数（含多行测试签名、多行 `beforeEach`/`afterEach`/`before`/`after` 调用与带类型尾随逗号参数列表）会作为受调用期约束、按花括号作用域、遮蔽感知的上下文根跟踪，识别条件/赋值/`void`/返回位置的 skip/todo 调用，以及直接作为 `expect`/`assert` 参数的单行、多行与拆分式 `testContext.skip(...)` 读取；简洁箭头表达式回调体与跨行拆分成员调用保持在回调表达式作用域内；以假值字面量开头的布尔合取（`false && cond`，含 `false && (a || b)`、`false && fn(a, g(b))` 这类带括号或嵌套调用的析取）保持放行；测试上下文跳过的跨行成员点/调用续行（含独立 `.skip` 续行后接调用或 `.each` 链，以及由赋值、`return`、三元/逻辑运算、调用参数或括号/箭头返回表达式如 `wrap({`、`Object.assign({}, {`、`() => ({` 与 `= ({` 开启的单行或多行简写选项对象，同时保持解构参数放行）会跨新增行跟踪，而假值形式（`false as const`、`0!`、`0x0`、`0_0`、`00`、`0e0`、`void 0`、`NaN`、`!1`、`false satisfies boolean`、`false as Array<boolean>`，以及带括号/readonly/keyof/typeof 类型形式）保持放行；只要测试调用仍未闭合，扫描就会越过最后一个新增行继续。共享的 JS/TS 测试文件判定包含根目录 `test.js` 等 Node 默认测试入口。回滚树隔离优先使用 `git merge-tree --write-tree --merge-base`；在 Git < 2.40（不支持 `--merge-base`）上回退到基于 `baseSha` 的一次性 detached worktree 执行 `git revert -n` + `git write-tree`，并在用后强制清理。
     5. 独立 fail-before / pass-after 实跑校验：在一次性 detached 基准 worktree（`baseSha`）运行 `reproCommand`（必须非零且非 126/127），再在签出候选提交的第二套全新一次性 detached worktree 中复跑 `reproCommand`（若与 `verifyCommand` 不同）和 `verifyCommand`（均须退出 0），且每次命令后校验两套一次性验证 worktree 与准备的候选 worktree 仍保持预期 `HEAD` 与干净状态。
     6. 验证前与推送前两次竞态复查：将按 SHA 查询的 tip 列表作为 tip run 的唯一权威来源（忽略分支历史中的 tip 条目），要求 tip run 列表完整，确认受守护分支尖端未移动、未转绿、无在途 run，且远端未出现同 `sig12` 的 open PR；远端解析后再复查候选 `HEAD` 与干净状态。
   - 推送分支 `autofix-ci/<branchSlug>-<sig8>-<shortBaseSha>` 到唯一已确认的推送目标。`pushRemote: auto` 仅选择已认证用户的 fork 或精确匹配目标 `host/owner/repo` 的 canonical remote（忽略带 `-` 前缀的非法 remote 名，并拒绝存在多个有效 push URL 的 remote），无确认目标时拒绝而非猜测；显式 remote 名同样校验，多 pushurl 直接拒绝。
   - 默认创建 **Draft PR**（`draft: true`）指向受守护分支，正文包含标准结构：失败 run 链接、失败签名、嫌疑 commit、修复或回滚依据、准确的 `fail-before` 与 `pass-after` 验证命令，以及隐藏去重标记 `<!-- qwen-autofix-ci:v1 branch=<branch> sig=<sig12> run=<runId> wf=<workflowName> wfid=<workflowId> -->`。
   - 当 `mode === 'draft_pr_and_watch'` 时，返回 `handoffCommand: "/autofix-pr <prNumber>"`，由技能无缝交接给 `/autofix-pr` 跟进后续 CI 与评审。

5. **主干自愈自动收口（`qwen autofix-ci reconcile`）**
   - 当受守护分支在更新提交上恢复绿灯、而之前由 `autofix-ci` 创建的 Draft 修复 PR（按隐藏标记识别且仍处于 draft 状态）尚未合入时，`reconcile` 发表简明说明引用转绿提交/run 并自动关闭该陈旧 Draft PR（当 `closeStaleDraftOnGreen: true`）。
   - 要求 tip 列表完整（`tipComplete`）且 `tipSha` 上全部受监控 workflow 均已落定绿灯；对缺少 workflow 身份的旧标记按 run ID 回查原始 run，每次关闭草稿前先拉取一份全新的完整落定绿灯 tip 列表并刷新分支尖端与目标 PR 状态（`getPullRequest`），在这轮分页列表完成之后、真正写入前再次复核分支尖端以及 PR 的 draft/base/信任/标记状态，并在 tip 移动、出现新 rerun 或存在受阻草稿时绝不把持久化状态标记为 `healthy`。

### 4.3 配置 Schema（`@qwen-code/settings`）

定义于 `packages/settings/src/config/ci-guard-schema.ts`，并挂载到 `settingsSchema.ts` 的 `ciGuard` 节点下：

| 配置键                           | 类型       | 默认值                     | 约束与说明                                            |
| -------------------------------- | ---------- | -------------------------- | ----------------------------------------------------- |
| `ciGuard.enabled`                | `boolean`  | `false`                    | 严格 opt-in，按用户/工作区显式开启                    |
| `ciGuard.branch`                 | `string`   | `""`                       | 为空时自动探测默认分支                                |
| `ciGuard.workflows`              | `string[]` | `[]`                       | 为空时监听目标分支所有 push workflow                  |
| `ciGuard.ignoreWorkflows`        | `string[]` | `[]`                       | 需要忽略的 workflow 名称列表                          |
| `ciGuard.pollIntervalMinutes`    | `integer`  | `10`                       | 范围 `5..1440`（保护 GitHub API 配额）                |
| `ciGuard.mode`                   | `enum`     | `'draft_pr'`               | `'triage_only' \| 'draft_pr' \| 'draft_pr_and_watch'` |
| `ciGuard.fixStrategy`            | `enum`     | `'fix_or_revert'`          | `'fix_or_revert' \| 'fix_only' \| 'revert_only'`      |
| `ciGuard.maxOpenFixPrs`          | `integer`  | `1`                        | 范围 `1..3`                                           |
| `ciGuard.maxChangedFiles`        | `integer`  | `10`                       | 范围 `1..50`                                          |
| `ciGuard.maxNetLines`            | `integer`  | `300`                      | 范围 `20..2000`                                       |
| `ciGuard.protectedPaths`         | `string[]` | `['.github/workflows/**']` | 触碰受保护路径时拒绝自动发布 PR                       |
| `ciGuard.autoRerunInfra`         | `boolean`  | `true`                     | 仅对基建类失败的 attempt 1 自动重跑                   |
| `ciGuard.infraFailurePatterns`   | `string[]` | `[]`                       | 在内置通用基建正则之外追加的项目自定义正则            |
| `ciGuard.pushRemote`             | `string`   | `'auto'`                   | `'auto' \| 'origin' \| 'fork' \| <remoteName>`        |
| `ciGuard.closeStaleDraftOnGreen` | `boolean`  | `true`                     | 主干转绿后自动关闭陈旧未合入的 Draft 修复 PR          |

安全说明：代码层对 `ciGuard.protectedPaths`、`ciGuard.maxChangedFiles`、`ciGuard.maxNetLines` 与 `ciGuard.maxOpenFixPrs` 施加硬上限钳制；启用文件夹信任时，未信任工作区的 `ciGuard` 配置块会被忽略；state、锁、日志、brief 与 worktree 写入均拒绝 `.qwen`/`.qwen/tmp` 祖先符号链接及目标文件符号链接。

### 4.4 Core 工具与内置技能（S3）

- **工具**：在 `packages/core/src/tools/autofix-ci.ts` 注册 `ToolNames.AUTOFIX_CI = 'autofix_ci'`。
  - 通过类型化参数无 shell 直接调用 `qwen autofix-ci <command>`（`probe`、`ci-log`、`rerun`、`prepare`、`publish`、`reconcile`、`status`、`cleanup`）。
  - 仅在激活内置 `/autofix-ci` 技能时按需延迟注册（`config.enableAutofixCiTool()`），并在 workspace-agent/plan 只读子代理策略中显式拒绝（`ToolNames.AUTOFIX_CI: 'deny'`）。
- **内置技能**：`packages/core/src/skills/bundled/autofix-ci/SKILL.md`。
  - 保持模型可调用，使定时 tick（普通 prompt 与 `/autofix-ci tick`）能够加载技能正文；`SkillManager` 仅在 `/autofix-ci` prompt 激活会话后才列出该技能。`autofix_ci` 以延迟注册方式挂载，技能会提示模型在未列出时通过 `tool_search` 发现它。`allowedTools` 仅预授权只读辅助能力（`read_file(/.qwen/tmp/autofix-ci-*)`、`autofix_ci(command:ci-log)`、`autofix_ci(command:status)`、`cron_list`），写操作与带 `gate` 的 `cron_create` 保持由正常审批/分类器把关。用户通过 `/autofix-ci [--once | --watch | --triage-only | status | stop]` 显式触发。

### 4.5 Daemon 路由与归属分类（S4）

在 `packages/sdk-typescript/src/daemon/capabilities.ts` 中声明能力：`autofix_ci_guard: { since: 'v1' }`。

| 路由                                           | 归属作用域                 | 用途                                               |
| ---------------------------------------------- | -------------------------- | -------------------------------------------------- |
| `GET /autofix-ci/status`                       | Legacy-primary workspace   | 读取主工作区本地 CI 守护状态与生效配置（无网络）   |
| `POST /autofix-ci/probe`                       | Legacy-primary workspace   | 手动触发探测（`{ branch?, applyRerun?, force? }`） |
| `PUT /autofix-ci/config`                       | Legacy-primary workspace   | 更新工作区 CI 守护启停/模式/分支/间隔配置          |
| `GET /workspaces/:workspace/autofix-ci/status` | Selected workspace runtime | 工作区限定本地状态查询（严禁回退到 primary）       |
| `POST /workspaces/:workspace/autofix-ci/probe` | Selected workspace runtime | 工作区限定手动探测（严禁回退到 primary runtime）   |
| `PUT /workspaces/:workspace/autofix-ci/config` | Selected workspace runtime | 工作区限定配置更新（严禁回退到 primary runtime）   |

所有工作区限定路由均严格在解析出的 runtime 内执行，检查 trust 与 draining 围栏，在未知、未信任、排空中或已移除状态下返回结构化 `403`/`404`/`409`/`422`/`503` 错误，绝不回退到主 runtime。子目录工作区绝不向上逃逸到父仓库根目录（`GET /status` 返回 `available: false, reason: 'workspace-not-repo-root'`，`POST /probe` / `PUT /config` 返回 `422 not_git_repo`）。linked worktree 的配置、状态与工作树均留在该 worktree 自己的根目录内。

### 4.6 Web Shell 集成（S5）

- **不新增顶层导航项，不新增常驻占屏横幅。**
- **`AutofixPrWatchesDialog`**：在对话框内嵌入紧凑的「主干 CI 守护」区段（`packages/web-shell/client/components/autofixCi/MainCiGuardSection.tsx`），仅在 daemon 声明 `autofix_ci_guard` 能力且当前工作区已信任且非 `live` 时挂载。展示目标分支健康状态徽标、启停开关、关联 Draft PR 链接与只读「立即检查」按钮（`applyRerun: false`，关闭态禁用）；展开设置后展示模式/策略/间隔控件与最近探测原因。
- **`EventInbox`**：新增 `EventInboxKind = 'main_ci_guard'`，将分支失败与已打开的 Draft 修复 PR 汇总进现有收件箱，并链接到对应 run 与 Draft PR。轮询仅针对已信任且非 `live` 的工作区，primary 工作区走 legacy `/autofix-ci/status` 路由，其他工作区走工作区限定 `/workspaces/:workspace/autofix-ci/status` 路由，并对挂起请求设置超时。
- **Managed-host 隔离**：所有 daemon 耦合的 `autofixCi` hooks 与 UI 组件均与 `managed-host` 导出彻底隔离，保持 `managed-host` 产物零 daemon 依赖。

## 5. 设计决策与依据

1. **设计对称的 `/autofix-ci` 兄弟原语而非塞进 `/autofix-pr`**：PR 监视假设存在可推送的 PR 分支、评审线程和 PR 编号；主干 CI 守护在验证通过前还没有 PR，需要按失败签名跨远端 PR 去重，并处理回滚和自愈收口。共享底层 git/worktree 工具而将状态机、拒绝码与签名逻辑各自独立，可让两边都保持简洁可审计。
2. **默认强制 Draft PR + 本地复现**：真实 CI 运维经验表明，无法复现的抖动和基建故障占红灯大头。强制 `fail-before` 复现并默认开 Draft PR 能挡掉绝大多数低价值 PR 噪音。
3. **`/autofix-ci` 技能按会话激活列出**：技能保持模型可调用以便定时 tick 加载正文，而 `SkillManager` 在 `/autofix-ci` prompt 激活会话前不列出它，避免模型在无关任务中自发启动主干监控。
4. **使用隐藏 HTML 注释签名标记（`<!-- qwen-autofix-ci:v1 ... -->`）**：不依赖自定义 GitHub 标签（无 triage 权限的贡献者无法建标签），在任意仓库开箱即用。

## 6. 约束与风险

| 风险                                          | 缓解措施                                                                                                                       |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| 多位维护者同时对同一仓库开启本地 `autofix-ci` | `probe` 与 `publish` 发前均扫描远端 open PR 匹配 `sig12` 标记与分支前缀                                                        |
| CI 日志或提交信息中的 Prompt Injection        | 技能内严格隔离数据与指令；所有外部写动作均经由确定性 helper 并过 diff/路径/反投机校验                                          |
| GitHub API 配额耗尽                           | 轮询间隔下限 5 分钟（默认 10 分钟）、`--gate` 零 LLM 静默退出、日志抓取并发受限、瞬时 5xx 最多线性重试 2 次（HTTP 429 不重试） |
| 主干自愈后过期 Draft PR 被误合入              | `reconcile` 检测到 `tipSha` 转绿后自动评论并关闭未合入的陈旧 Draft PR                                                          |
| 超大源文件膨胀与 managed-host 污染            | 新逻辑放入独立兄弟模块，根文件只做最小接线；由构建与测试校验零 daemon 泄漏                                                     |

## 7. 验证计划

- **单元测试（按切片）**：
  - S1：已落定/过时 run 过滤、基建分类与 attempt 1 重跑门控、多生态失败签名提取与规范化、远端 open PR 去重、结构化 refusal JSON 契约。
  - S2：detached worktree 创建与 gitfile 安全核验、diff 预算/受保护路径/反 skip 投机拦截、发前二次竞态检查、Draft PR 标记格式、`reconcile` 自愈收口。
  - S3：`autofix_ci` 工具参数白名单、技能按需激活与延迟注册、`bundled-skills.integration.test.ts` 预算校验、settings schema 校验与多语言覆盖（`workspace-settings-i18n.test.ts`）。
  - S4：legacy 与工作区限定 Daemon 路由、未信任/排空中/未知工作区 fail-closed 行为、按分支状态文件锁的并发约束、`integration-tests/cli/qwen-serve-routes.test.ts` 能力清单。
  - S5：Web Shell workspace actions、`MainCiGuardSection` 渲染/开关/探测交互、`EventInbox` `main_ci_guard` 映射与去重、`vite-config.test.ts` 代理规则、`managed-host` 零 daemon 校验。
- **本地真实环境验证**：使用编译后的 CLI（`qwen autofix-ci`）连接本地 bare Git 远端与 mock `gh` 二进制（零外网副作用），端到端跑通 `probe -> prepare -> fail-before -> fix -> pass-after -> publish -> reconcile` 完整链路。
- **全量门禁**：`npm run build`、`npm run typecheck`、`npm run lint` 以及受影响包的 vitest 套件。

## 8. 验收标准

1. `qwen autofix-ci probe --gate` 在健康/过时/已去重场景静默退出 `0`；在 attempt 1 基建失败时，仅 `--gate` 以可操作 JSON 报告 `rerun_infra`，`--gate --apply-rerun` 执行单次重跑并静默退出 `0`；真实可操作失败时输出 `0` 与结构化 JSON。
2. `qwen autofix-ci prepare` 在经过安全核验的 detached worktree 中准备工作区，绝不改动用户当前检出。
3. `qwen autofix-ci publish` 拒绝超预算 diff、受保护路径改动、新增跳过测试、脏/不完整 run 列表、未确认或多 pushurl 的 remote 以及竞态已转绿场景，并创建带确定性签名标记的 Draft PR。
4. `qwen autofix-ci reconcile` 仅在 tip 列表完整且全部受监控 workflow 均已落定绿灯后，于关闭前复查分支尖端、PR 状态与全新一份落定绿灯 tip 列表并收口陈旧 Draft 修复 PR。
5. `autofix_ci` 工具与 `/autofix-ci` 内置技能通过全部 core 测试且不突破 `bundled-skills.integration.test.ts` 检查的内置技能清单预算（3,750 字符）。
6. Daemon 在 `autofix_ci_guard` 能力下提供 legacy 与工作区限定 `/autofix-ci/*` 路由，绝不跨工作区边界回退。
7. Web Shell 在 `AutofixPrWatchesDialog` 内渲染紧凑的「主干 CI 守护」区段，在 `EventInbox` 呈现主干告警，且零 daemon 代码泄漏到 `managed-host`。
8. 产品代码中不存在任何仓库专属硬编码（如 `QwenLM/qwen-code`、内部 workflow 名称等）。

## 9. 开放问题与后续工作

- **S6（`setup-github` 工作流模板）**：在 S1–S5 经过实际使用验证后，将 `qwen autofix-ci` 封装为可选的 GitHub Actions 模板以支持 24/7 云端团队守护。
- **非 GitHub CI 提供方**：后续可在 S1 抽象的探测接口上扩展 GitLab CI、Buildkite、Jenkins 适配器，无需改动 S2–S5 契约。
