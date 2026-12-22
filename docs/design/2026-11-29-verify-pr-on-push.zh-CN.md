# 维护者 PR 的每次 push 都跑 `/verify-pr`

日期：2026-11-29
范围：`.github/workflows/qwen-triage.yml`（触发面、`authorize`、`verify`、`publish-verify`）、`.github/actionlint.yaml`、`.github/workflows/.size-baseline`、`scripts/tests/qwen-triage-workflow.test.js`、`.github/scripts/qwen-triage-workflow.test.mjs`、`scripts/tests/qwen-runner-checkout-workflow.test.js`、本设计文档。

## 问题

`/verify-pr` 执行 PR 的代码并报告实际发生了什么。它此前只在有人开口时才跑：一条 `@qwen-code /verify` 评论，或者 PR 上一条搭车启动该车道的 `/triage` 评论。维护者推了一个修复，就得再开口一次，而 PR 上那份报告描述的是一个已经不存在的 head。

workflow 里写明了它为什么不自动，理由是 **agent 预算，不是容量**：一轮最多 260 分钟模型时间（本车道设计时为 120，权衡逻辑不变），而每个 `synchronize` 都会花掉一份，包括只改一个错别字的那些。

两件事改变了这个权衡：

- 有了专用的 verify 池——`ecs-verify-pr`，hz14/hz15/hz16 上共 60 个 runner——一轮不再与 triage、tmux 或 review 抢槽位。
- 可以收窄受众，而不是压缩预算。**有 write 权限作者**的 PR 上跑一轮，与维护者赞助 `/verify` 时已经做出的信任判断是同一个；外部贡献者 PR 上的一轮不是，因此仍走赞助路径。

## 决策

在 `pull_request_target` 的 `opened`、`synchronize`、`reopened`、`ready_for_review` 上开一条自动 verify 车道，以 **PR 作者**持有 write 权限为闸，并跑在专用池上。

闸是作者（在个人 fork head 上还包括事件发送者）：这条车道执行的是作者的代码。在同仓 head 上，推送者本来就必须持有 write，所以作者这一道检查才是有约束力的那一道——而且它仍然覆盖「PR 打开之后权限被撤销」，以及根本无法推送的 bot 作者。在个人 fork head 上，fork 写权限不等同于主仓写权限，因此条件 5 额外校验事件发送者，并由 `authorize` 把事件 head SHA 记录到 `verify_head_oid`；若排队期间 fork head 发生移动，`verify` 在保留取代策略的前提下将该轮降级为 `external` 控制集（执行前风险筛查 + 运行前后工作区清理），绝不以可信级别执行未经批准的新提交。

### 不变的部分

- **triage 保持原有触发面。** 只有 `opened` 与 `ready_for_review`。一次 push 不该重跑静态分析。`should_run` 继续承载 triage 的判定；verify 车道读 `verify_lane`，由 `authorize` 单独输出。
- **手动 `/verify` 路径完全不动**，包括它的赞助模型：有 write 的评论者可以赞助无 write 作者的代码，这会选中 `external` 控制集（钉住 head OID、执行前风险筛、运行前后各一次工作区清理）。
- **`publish-verify` 仍留在 `ubuntu-latest`。** 它持有 `CI_BOT_PAT` 与 OSS 密钥对，不能与它所报告的代码共用同一机器类。
- **执行时复权保留——在可信 pre-flight 里。** `qwen-verify-preflight.yml` 在持有该 PR 并发组期间重新检查作者的 write 权限，所以排队等在飞轮次（预算约 6.8h）期间被撤销权限仍会拒绝执行。这道检查无法跟着执行器进入无 PAT 的 `verify` job（原因见「已知边界」），于是 `verify` 改为给决定的时效设上界：pre-flight 在输出决定时一并输出 `authorized_at`，执行器的 restore 步骤——在分配到 runner 之后、任何 checkout 之前——拒绝超过 1800s 的决定，也拒绝时间戳不可用的决定，并且不写判定直接退出，从而走基础设施通告。对于自动触发的 fork 轮次（`AUTOMATIC_FORK_ROUND=true`），pre-flight 还会通过 `pulls/{N}` 复核实时 head 仓库仍为 `QwenLM/qwen-code` 或作者本人拥有的个人 `User` fork（接口读不到或返回异常时失败走基础设施通告；若 fork 已删除或已转移则走真实 skip），并将实时 `headRefOid` 与 `authorize` 产出的 `verify_head_oid` 比对；若 head 发生移动或 `verify_head_oid` 为空，则将 `effective_trust` 降级为 `external`（启用执行前风险筛与运行前后工作区清理）。

### 车道条件

`authorize` 只有在下列全部成立时才输出 `verify_lane=true` 与 `verify_trust=trusted`：

1. action 是上述四者之一；
2. `vars.QWEN_VERIFY_ON_PUSH_DISABLED != 'true'`；
3. PR 不是 draft；
4. head 仓库是 `QwenLM/qwen-code`，或是 PR 作者本人拥有的个人 `User` fork（`head.repo.owner.type == 'User'`、忽略大小写 `head.repo.owner.login == pull_request.user.login`，且 `head.repo.full_name` 以 `<owner>/` 开头；拒绝组织 fork、第三方 fork 与已删除的 fork）；
5. 作者的 collaborator 权限是 `admin`、`maintain` 或 `write`——且对于个人 fork PR，事件发送者（`github.event.sender.login`）也必须可解析并持有 `admin`、`maintain` 或 `write`（当发送者与作者不同时通过 API 校验，防止维护者 fork 上的非写权限协作者在 push 时触发自动验证）；
6. PR 不是「仅文档/静态资源」。`.qwen/`、`.github/workflows/`、`scripts/` 仍然豁免，因为它们是可执行指令；并且计入 `previous_filename`，所以把代码或 workflow 文件重命名成 `.md` 仍会开启车道。

第 6 条按同一套路径与扩展名规则判定两次：一次在 `authorize`，赶在 verify 容器与 `ubuntu-latest` 发布 job 被拉起之前；另一次在 `verify` 的 `Resolve PR` step，对这类 PR 上的手动 `/verify` 报 `n/a`。两处都用 `--paginate` 读 `pulls/{N}/files`。`authorize` 那次读取由自己的 30s 超时（`DOCS_PRESCREEN_TIMEOUT`）兜住，远低于该 job 的 5 分钟上限；任何 API 错误、超时、空列表或 GitHub 的 3,000 文件上限都**失败放行**为 `verify_lane=true`，因此不完整的列表绝不做判定。

任何一条不成立都只关闭**车道**，绝不关闭 triage：读不到权限或解析不出作者/发送者，不该把静态分析一起带下去，也绝不允许代码在未分类状态下执行。拒绝时不输出任何信任级别。

fork 预检（`precheck-pr`）在 `opened`/`ready_for_review` 时对所有 fork PR 运行（服务自动 triage 并确认维护者写权限），而在 `synchronize`/`reopened` 时**仅当** `vars.QWEN_VERIFY_ON_PUSH_DISABLED != 'true'`、非 draft、作者本人个人 `User` fork 且 `author_association` 为 `OWNER`/`MEMBER`/`COLLABORATOR` 时才运行。该 `author_association` 条件仅作零成本预筛，使外部贡献者的 push 继续完全跳过 `precheck-pr` 与 `authorize`，绝不用于授权或 ECS runner 路由。在 `synchronize`/`reopened` 上，`authorize` 只对 `needs.precheck-pr.outputs.verified_write_permission == 'true'`（经 `precheck-pr` API 核实的写权限）的 fork PR 放行，既让 `authorize` 留在 `ecs-qwen`，又避免只读协作者消耗 hosted runner。同时 `qwen-verify-cancel-on-close.yml` 的 Source 1 仅在 `SOURCE1_ELIGIBLE` 为真时（同仓 PR 或 `OWNER`/`MEMBER`/`COLLABORATOR` 作者本人拥有的个人 `User` fork）按精确 `display_title` 扫描 `pull_request_target` verify run，既确保维护者个人 fork PR 关闭/合入时能取消排队中的自动验证，又避免外部贡献者与非个人 fork 关闭时触发四次分页 run 列表查询。

### 取代策略

与 `qwen-code-pr-review.yml` 相同：按 PR 的 concurrency group 保持 `cancel-in-progress: false`，所以一次 push 排在在飞轮次之后，而不是丢弃一份可能几分钟后就要发布的报告。一个 group 只容纳一个运行中加一个排队中的 job，且更新的排队者会取代更旧的那个，所以一串连续 push 最终只留下一个排队轮次。

**「更新」指的是对 group 更新，不是 push 更新。** 每个 push 各跑自己的 `authorize` job，所以 verify job 进入 group 的顺序是**授权完成顺序**。设 A 在跑，依次推送 B、C：C 的授权可能先完成、先入队；B 的随后完成，就取代仍在排队的 C。等 B 拿到 runner 时，实时 head 已经是 C。

本 PR 的上一版会让「事件 head 已过期」的轮次跳过，理由是「那个 head 由更新的轮次负责」。在上述顺序下这个理由是假的——被取代的正是 C 的轮次——于是最新 head **一轮都没有**，PR 上只剩 A 的报告。

所以自动轮次瞄准的是**实时 head**，不是它的事件 head。`Resolve PR and snapshot metadata` 实时快照 `headRefOid`，checkout 取 `refs/pull/N/merge`，钉扎步骤把 checkout 与该快照比对，作者的 write 也对着同一份实时状态复核。快照是在 **pre-flight 持有并发组期间**取的，所以「pre-flight 最后跑完」的那个轮次验的就是那一刻的实时 head，在 pre-flight 确实跑过的轮次之间，入队顺序不会漏掉 head。已接受的代价：被取代的轮次可能与后续轮次重复验证同一个最新 head。Batch 2 把该快照（pre-flight）与执行（executor）拆成了对同一个并发组的两次独立获取，因此仍有一种交错会漏掉最新 head——见「已知限制」。

### 报告噪声

每一轮保留自己的评论（沿用既有的 per-run marker 纪律），所以活跃 PR 上每轮累积一份报告——与 `/review` 产出的形态相同。

`publish-verify` 对自动轮次只在两种情形静默——而且**两者都**放在 bot 身份 + run marker 归属查询之后，同时要求 `OWN_LOOKUP_OK = true`、`OWN_RUNNING != true` 与 `FLAKE_VERDICT != flaky`：

1. **没什么可验，且作业成功** —— result 为 `success` **且**判定为 `skipped` 或 `n/a`（draft、冲突、纯文档、merge ref 未算出、作者已不再持 write）。`success` 这个合取项是承重的：纯文档轮次先写 `verdict=n/a`，**之后**仍会在常驻池上跑 `always()` 的清理步骤。其中一步失败时作业是红的而判定仍是 `n/a`——没有这个合取项，那次真实失败就被静默，PR 上什么都看不到。
2. **尚未开始就被取代** —— result 为 `cancelled` **且** `needs.verify.outputs.head_oid` 为空。被更新的 push 挤出队列的 pending job 一个步骤都没跑；没有这一条，一串 push 里每个被挤出的任务都会在一个并无失败的 PR 上留一条「incomplete — cancelled」。

五条性质让这两条静默规则安全，全部来自评审：

- **判别输出无回退。** `head_oid` 是 `${{ steps.pr.outputs.head_oid }}`，没有事件回退，所以只要 resolve 步骤没写过它，它就是空——无论 GitHub 对「排队即被取消」的 job 的 outputs 采取哪种行为都成立。`pr_number` 会回退到事件里的编号，一旦 outputs 被求值它就非空，这条规则将永远不触发。
- **以 `OWN_RUNNING` 而非 `OWN_ID` 为准，且绝不在查询前退出。** runner 在取消超时后被强制终止时，可能已发出的 `running` 评论还在而作业输出没能回传；同理，重跑时若上一次发布失败留下 `running`，本次即使走到 `success + n/a` 也必须收尾它。检查 `OWN_RUNNING` 让两种情形都继续走 PATCH 收尾。反过来，沿用同一 `GITHUB_RUN_ID` 的重跑若前一次已经发布了终结评论（例如带 `verify-flaky` 但无 `verify-substantive` 的测试不稳定警告），其 `OWN_RUNNING != true`：此前以 `OWN_ID` 为准会把那条警告原地 PATCH 成「已取消」，抹掉原判定与 `verify-flaky` 标记；改为以 `OWN_RUNNING` 为准，任何已终结的评论都会原样保留并静默退出。
- **与启动步骤使用相同的选择顺序：优先本轮最新 `running`，其次最新终态。** 当上一次发布器 PATCH 临时失败并回退到 POST 新发终态评论时，PR 上同一 run 会出现「旧 `running`、新终态」的顺序。重跑时启动步骤会复用旧 `running` 评论；发布器若对全部评论平铺取 `last`，就会选到新终态评论，令旧 `running` 在静默与 PATCH 两条路径下都永久显示运行中。改为优先取最新 `running`（`($all | map(select(.running)) | last) // ($all | last)`）使两端对齐。
- **只认已确认的不存在（`OWN_LOOKUP_OK`）。** `OWN_ID` / `OWN_RUNNING` 为空只有在查询给出了答案时才算答案。身份解析失败或评论列表拉取失败时什么也没查出来，因此无论是自动静默还是 closed-PR 守卫都不得静默——两者都要求 `OWN_LOOKUP_OK = true`，防止在打开或已关闭的 PR 上搁浅看不见的 `running` 评论。
- **保护已有 `flaky` 警告。** 非 substantive、非 flaky 的普通通知在旧评论带 `verify-flaky` 时也会清空 `OWN_ID`，所以即便是不静默的重跑（手动 `/verify` 或已启动后取消）也只会发在旁边而不会覆写前一次的 flaky 警告；同时当前轮次的 `flaky` 判定绝不会被自动静默吞掉。

被请求的 `/verify` 绝不会被自动轮次守卫静默。

静默不得吞掉基础设施故障。因此执行期读不到作者权限时**让 pre-flight job 失败**且不写判定，从而走既有的基础设施通告（「无报告，见 run」）。此前的 `exit 0` + `verdict=skipped` 在有了情形 1 之后就变得不可见。与之区分的是 API **给出了答案**、确认作者已失去 write 的情形，那仍是真正的 skip。

### runner 路由

`runs-on: ['ecs-verify-pr']`——刻意只用单个标签。

那 60 个 runner **只带一个标签**。默认的 `self-hosted`/`Linux`/`X64` 不在它们身上（经 `gh api repos/QwenLM/qwen-code/actions/runners --paginate` 核实），所以其他车道用的四标签形式匹配不到任何 runner，会永久排队。单标签形式同时是严格更宽松的那个：它匹配任何标签集包含它的 runner，无论带不带默认标签。

该标签声明在 `.github/actionlint.yaml` 里，这正是 actionlint 接受这个字面量的前提。

### 缓存兼容性

`pnpm-store` 与 `verify-maven-repo` 两个生产者留在 `ecs-qwen`，`tmux-testing` 与它们同在。`verify` 单独迁出。

这是安全的，因为池标签**不是**缓存条目 version 的输入。见 `actions/toolkit` 的 `packages/cache/src/internal/cacheUtils.ts`：

```
getCacheVersion(paths, compressionMethod, enableCrossOsArchive)
  = sha256(paths | compressionMethod | [windows-only] | versionSalt)
```

`compressionMethod` 在 PATH 上有 `zstd` 时取 zstd，否则取 gzip——这是**镜像**的属性，而两侧都跑 `node:22-bookworm`。`paths` 是字面的 `runner.temp` 路径，两侧都在容器内解析。`versionSalt` 是所钉 action 修订版的常量，两侧钉同一个 SHA。真正会 miss 的形态是某一侧离开容器（宿主机路径、宿主机压缩器），而那一点仍被钉住。

此前钉「生产者/消费者 `runs-on` 相等」的元测试，现在改钉这个不变量：两侧的容器镜像、每个消费者的确切路由、以及共享的 action SHA。key/path 相等的那条测试不变。

## 验证

- `scripts/tests/qwen-triage-workflow.test.js`：**231 通过，11 跳过**。七条臂覆盖触发面、两形态授权及其 concurrency group、PR 号穿线、闸矩阵、实时 head 瞄准、发布器静默规则，以及一条端到端链路。
- **端到端链路**（`chains authorize -> resolve -> publish with real output handoff`）：三个真实步骤脚本依次执行，每一级消费上一级**实际的** `GITHUB_OUTPUT`，而不是手写字面量。它走完 P1 场景（authorize 开车道 → 存活轮次带着过期事件 head → 它运行并钉住实时 head → 发布的通告带 `<!-- qwen-triage:verify-head=<实时> -->`）、权限 API 故障（resolve 非零退出且不写判定 → 发布器发基础设施通告）、确认失去 write（自动静默、被请求则发布）、以及尚未开始就被取代。把 workflow 回退到 `61de6c7c` 会以 `expected 'skip' to be 'run'` 击杀它。
- 闸矩阵、实时 head 臂与静默规则都是**执行真实步骤脚本**对着打桩的 `gh` 跑，不是对逻辑的重述。闸矩阵在同一场景里同时放入「有 write 的评论者」与「只有 read 的作者」，这正是证明两条车道闸在不同主体上的那一对。
- 实时 head 臂在环境里**同时塞入一个过期的事件 head**与实时 head，所以即便生产端已不再设置事件 head，任何去读它的实现仍会被击杀。该臂还承载两条权限臂：读不到权限必须非零退出且不写判定；确认失去 write 则 exit 0 作为真正的 skip。
- **整文件回退臂**：还原成基线提交后七条臂全部变红；还原成本 PR 的**第一版**（`61de6c7c`）则恰好打红三条评审修复臂——`expected 'skip' to be 'run'`（漏验 head）、`expected 'POST …' to be ''`（多余的取消通告）、以及事件 head 钉扎。每次都逐字节还原（`cmp`）。
- **单点变异**：只把权限臂改回 `exit 0` + `verdict=skipped`，被 `expected +0 not to be +0` 击杀——该臂见证的是基础设施路由本身，而不是搭同一条测试里更早断言的便车。
- **第二轮与第三轮变异**，每条都被专属断言击杀：去掉规则 1 的 `VERIFY_RESULT=success` → `skipped: expected '' to contain 'POST'`；回退到 `565fa64b` 或去掉 closed-PR 守卫的 `OWN_LOOKUP_OK` → `closed auto=true {"STUB_FAIL_LIST":"1"}: expected '' to contain 'POST'`；把静默条件从 `$OWN_RUNNING != true` 改回 `-z "$OWN_ID"` → `expected 'PATCH …' to be ''`（attempt 1 真实的 flaky 警告被 attempt 2 排队取消覆写）；去掉 `OWN_FLAKY` 保护 → `expected 'PATCH …' to contain 'POST'`；去掉 `FLAKE_VERDICT != flaky` → `expected '' to contain 'POST'`；把 `skipped`/`n/a` 提前到归属查询之前 → `skipped {"STUB_FAIL_LIST":"1"}: expected '' to contain 'POST'`（并有专属臂断言残留 `running` 在 `success + skipped/n/a` 时会被 PATCH 收尾）。另有对照臂：别的轮次的 `running` 评论、以及已确认无评论的已关闭 PR。
- **第四轮变异**（「旧 `running`、新终态」选型顺序）：回退到 `9e9cfc48`（平铺 `last`）被 `plain-notice/cancel-no-head: expected '' to contain 'PATCH'` 击杀；把 `map(select(.running)) | last` 改成 `first` 被 `expected 'PATCH …/555' to contain '/issues/comments/557'` 击杀（中间夹着终态评论的双 `running` 必须选最新的 `running`）。
- `node scripts/lint.js --actionlint`：exit 0。`check-workflow-size.sh` 与 `check-ci-budget.mjs` 均通过：没有新增 job；关闭时清扫的超时从 **5 分钟上调到 20 分钟**，`.ci-budget` 条目同步改为 `1 20 0`（覆盖多条在飞轮次顺序清扫、单轮卡死/限流约 100–140 秒加上回执收尾），`.size-baseline` 按实测文件大小重定。
- `scripts/tests/qwen-runner-checkout-workflow.test.js`：26 通过。它的池派生现在从 `.github/actionlint.yaml` 读标签清单，而不是匹配某一个池的名字，所以 `verify` 迁池后仍被覆盖，未来新增的池也会自动加入。
- `.github/scripts/qwen-triage-workflow.test.mjs`：**498 通过、42 失败——与基线提交在本机的结果逐条相同**（那 42 条是抖动门 harness，需要 macOS scripts 车道没有的 GNU 工具）。零新增失败。该套件里重新推导了两条钉扎：
  - 缓存 version 钉扎，与 vitest 那条同一个不变量；
  - `retires author_can_write`，它此前以 `perm.env.PR_AUTHOR === undefined` 作为「自动 triage 不以作者为闸」的代理断言。`PR_AUTHOR` 为 verify 车道回来了，所以代理被换成不变量本身：在 PR 分支内，两个 triage 判定都在第一次作者查询**之前**输出，且其后不再写 `should_run`。执行式对照臂断言「作者只有 read」与「权限读不到」两种情形下 `should_run` 仍为 true。

### 已核查的跨 workflow 面

每次 push 都产生一个 `Qwen Triage` run，会触及本 workflow 的 run 与评论的五个消费方。五个都读过；前四个不受影响，第五个是随本车道一同加入的关闭时取消 workflow：

- `qwen-autofix.yml` 的 `LOOP_OWNED_LANES` 含 `Qwen Triage`，且用作**排除**（`IN($looplanes[]) | not`），所以新 run 被循环的红/绿 accounting 忽略——既不会把它挂在 pending，也不会唤醒它。
- 循环的可信反馈扫描按 bot 登录名排除评论。verify 报告由 `qwen-code-review-bot` 发出（在该账号于 PR #18614 上的报告评论上实测），正是它过滤的 `REVIEW_BOT`。注意 `<!-- qwen-triage:verify -->` 这个 marker **不**匹配它的 `qwen-triage `（以空格结尾）模式——起作用的是登录名过滤器，所以一旦发布身份变更，每份报告都会变成「可信人类反馈」。
- `ci-flaky-rerun.mjs` 只针对 `Qwen Code CI`。
- `qwen-triage-finalize.yml` 的 `workflow_run` 触发清单不含 `Qwen Triage`。
- **`qwen-verify-cancel-on-close.yml`**（`pull_request_target: closed`，持 `actions: write`；另有一个收尾 step 用评审 bot 的 PAT 运行）读取本 workflow 产出的两样东西，**并写第三样**：只要本轮**已终止**，它就替换该轮的 `running` 回执——无论是被本清扫取消（这也会取消 `publish-verify`），还是早已被其它方式置为 `completed`（手工取消、runner 死掉、上一轮清扫中途挂掉）。它绝不触碰仍在运行的轮次的回执，因为那个标记是 Source 2 唯一的归属键。该收尾 step 是同一套 header 文法的第三个解析者。Source 1 用 run 的 `display_title` 去匹配完整的 `run-name` 形状 `Qwen Triage — PR/Issue #N`，所以改动该模板——哪怕只是在 `#` 后多插一个空格——都会让排队中的轮次对清扫不可见。Source 2 读 bot 自有评论头部的 `verify-state=running` / `verify-run=` 行，用的是与发布器相同的「标记只算第一个空行之前的行」文法，所以重排该头部会让 comment run 的取消失效。发布器以及 `qwen-verify-cancel-on-close.yml` 中关闭收尾器的替换回执（盖章 `incomplete:cancelled`）都会在该头部末尾追加一行封闭枚举的 `<!-- qwen-triage:verify-verdict=<status>:<reason> -->`——永远是空行前的最后一行头部行，且 `running` 回执绝不带该行——消费方据此路由判定，而不是刮英文标题。其 status 集合（`passed`、`passed_with_findings`、`failed`、`inconclusive`、`incomplete`）、reason 集合（`merge_ready`、`findings`、`blocked`、`flaky`、`build_failed`、`cancelled`、`timeout`、`infra_error`、`skipped`、`unavailable`、`inconclusive`）以及四处刻意的 reason 折叠（`unavailable` 同时覆盖 agent 运行失败与产物下载失败；`skipped` 同时覆盖 `skipped` 与仅文档的 `n/a`；`cancelled` 同时覆盖作业被取消以及关闭收尾器在确认 run 已 `completed` 后替换遗留 running 回执——包含已完成但未发布的轮次；`build_failed` 同时覆盖构建失败、非 `infra-error` 的 `pnpm install` 失败及任何未识别的 `PREPARE_FAILURE_PHASE`）钉在 `scripts/tests/verify-publish-harness.js`；消费方存在后再拆分任一已折叠的 pair 属于 wire-format 破坏。它的测试把 `Resolve PR` 真实发出的正文喂进消费方自己的过滤器，并钉住 `run-name` 的组合方式，因此这两处绑定都会显式报错而不是静默失效。

Source 1 刻意不再提供 legacy 兜底：`pull_requests[].number` 或相同 `head_branch` 不能区分同一 head 上的两个 PR——数组可能同时含两者，也可能在关闭后变空。因此没有 pin 的旧 `run-name` 轮次只准自然结束，绝不为了清扫而冒险取消另一个 PR 的活轮次。清扫与收尾遇到操作失败（列举/inspect、终止未确认、回执读不到、活轮/重跑仍阻塞收尾、PATCH 失败）时必须非零退出，不再假绿；非 verify 或关闭后新建轮次的跳过、已确认的 PR 重开、以及无 running 回执（尚未启动或已被发布器先行收尾）的轮次都不是失败。Step 1 轮询截止时仍未确认终止的已尝试取消 run 也会写入 `FINALIZE_IDS`：由 Step 2 自身的 `run_now == completed` 复核为晚落地的取消收尾，同时继续保护真正仍在运行的轮次。收尾与 Resolve PR、publisher 使用**同一个 `CI_BOT_PAT`**，每次 PATCH 前同时重读实时回执头部、该 run id 仍为 `completed`、以及 PR 仍为 `closed`。重试阶梯有界、严格校验 `gh api` 真实退出码（不吞掉非 2xx 打到 stdout 的错误正文）、限流走独立退避时长，读写均适用。检入的测试套件用有状态 fake `gh` 原样执行两个 `run:` 块，显式断言预期退出码、逐 run 调用轨迹、重复回执、重开、客户端报错后已终止、轮询后晚落地取消、重跑变活以及内嵌对照臂；并另行通过离线对抗变异逐点验证全部守卫。

因此那条状态评论的注册是**强制**的，不再是 best-effort：`Resolve PR` 对 POST/PATCH 重试三次并要求成功，随后要求注册后的状态复查**确认 `OPEN`**（与清扫之间的 Dekker 互锁）。「已落库但客户端报错」的 POST 会被认领而非重发，因为发布器只终结同一 run id 中最新的那条 `running` 评论。三次 API 失败、或状态读不到，都**不写 verdict** 并以非零退出，让 `publish-verify` 发出基础设施通知；只有**确认**的非 `OPEN` 才算 `verdict=skipped` 的判定。解析不到 bot 登录名时无从认领，因此根本不重试 POST。

### 已知边界

- `pull_request_target` 从**基线**分支解析 workflow，所以本次改动无法在它自己的 PR 上执行自己的车道。第一次真实轮次在合入之后；合入前的证据是上面那些执行式步骤 harness。
- **排队中的手动 `/verify` 可能被随后的 push 挤掉。** 两种形态共用按 PR 的 group，更新的排队者会取代更旧的，与谁是被请求的无关。被挤掉的请求会收到一条「incomplete — cancelled」通告（它不是自动轮次，因此不静默），需要重新评论。要让显式请求优先就得另开一个 group，而那会让两个轮次共用同一个工作区——不可接受。
- **push 落在某轮自己的 resolve→checkout 窗口内会让该轮失败。** `Pin agent inputs from base` 用 `HEAD^2` 与 resolve 步骤快照的 head 比对，不一致就 exit 1，于是该轮发基础设施通告，而不是执行没人核过的代码。这道检查是刻意的，保留。轮次变多意味着这种窗口也变多，所以一串快速 push 可能产生一条名不副实的「基础设施故障」通告；下一轮通常会验证最新 head，但下面这种交错除外。
- **较旧轮次的 executor 可能挤掉最新轮次正在排队的 pre-flight，使该 head 一轮都没有。** pre-flight 与 executor 分别获取同一个按 PR 的并发组，而该组唯一的排队名额归最后注册的那个 job。设 pre-flight B 正在运行、pre-flight C 在排队：若轮次 A 的 executor 注册得晚，它就会取代 C；随后 A 因为「授权时的 head 已不是实时 head」在钉扎步骤拒绝执行，而 C 已被取消，于是那个实时 head 只拿到 A 的「PR head moved after authorization」基础设施通告，自己没有报告。这要求 A 的 `needs` 传播比 B 转为 running 之后的一整个 push + `authorize` 周期还慢，所以窗口很窄；它也不是安全漏洞——正是钉扎步骤挡住了未经筛查的代码。恢复方式是下一次 push 或手动 `/verify`。「把并发组按 pre-flight→executor 整体持有一次」在 GitHub Actions 里无法表达（job 完成即释放并发组），而把两者合回一个 job 会推翻本车道存在的理由即凭据隔离。拆成两个 group 更糟：那样 pre-flight 会排在 executor 队列之前完成授权，1800s 时限就会把**每一次**落在在飞轮次期间的 push 都丢掉，而不只是这一种交错。
- **撤销落在执行器那段有上界的 runner 等待里时，代码仍会执行。** pre-flight 在队首复权，但它会在 `verify` 取得并发组之前释放该组，而任何执行 PR 代码的 job 都无法重复这道检查：读取协作者权限不是只读调用，`GITHUB_TOKEN` 没有可用来授予它的 `administration`/`members` 权限键，而 #20562 要求执行器无凭据。`authorized_at` 加 1800s 上界把暴露面收敛到这段等待，而不是任其无界。对最近 100 次 `Qwen Triage` run 的实测中，真正拿到 runner 的 6 轮，从上游可信 job 结束到 `verify` 启动分别为 4s（其中 4 轮）、167s 与 536s——该读数在基线上仍包含并发组等待，因此高估了残余窗口，上界只在等待本身异常时才触发。要把窗口收到零，要么在执行器内放一个只读授权凭据，要么加一个宿主侧授权代理——两者都是超出本车道的架构变更。
- 该机群的 provisioning 尚未完成：hz15 有 20 个 runner unit 中的 19 个缺出口代理 drop-in，三台主机的新 unit 都缺 apt 镜像 drop-in 与 `.env` 的 npm 镜像两行。落到那里的轮次仍然能跑——Docker daemon 有自己的代理配置——但安装会走上游 registry 而不是镜像。若需要等待，`QWEN_VERIFY_ON_PUSH_DISABLED=true` 就是刹车。

## 涉及文件

- `.github/workflows/qwen-triage.yml` —— 触发类型、`precheck-pr` 的 action 收窄、`authorize` 的车道判定、`verify` 的 `if`/concurrency/路由/PR 号/实时 head 瞄准、执行期权限臂的基础设施路由、`publish-verify` 的 PR 号与两条静默规则。
- `.github/actionlint.yaml` —— 声明 `ecs-verify-pr`。
- `.github/workflows/.size-baseline` —— 为新增的论证文字 bump `qwen-triage.yml` 条目。
- `scripts/tests/qwen-triage-workflow.test.js` —— 两条路由钉扎重新推导，七条新臂（含端到端链路）。
- `.github/scripts/qwen-triage-workflow.test.mjs` —— 缓存 version 钉扎与 `author_can_write` 退役钉扎重新推导。
- `scripts/tests/qwen-runner-checkout-workflow.test.js` —— 池派生改读已声明的标签。
- `docs/design/2026-11-29-verify-pr-on-push.md` + `.zh-CN.md` —— 本设计文档。
