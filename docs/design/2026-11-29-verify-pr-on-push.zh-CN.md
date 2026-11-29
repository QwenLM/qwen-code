# 维护者 PR 的每次 push 都跑 `/verify-pr`

日期：2026-11-29
范围：`.github/workflows/qwen-triage.yml`（触发面、`authorize`、`verify`、`publish-verify`）、`.github/actionlint.yaml`、`.github/workflows/.size-baseline`、`scripts/tests/qwen-triage-workflow.test.js`、`.github/scripts/qwen-triage-workflow.test.mjs`、`scripts/tests/qwen-runner-checkout-workflow.test.js`、本设计文档。

## 问题

`/verify-pr` 执行 PR 的代码并报告实际发生了什么。它此前只在有人开口时才跑：一条 `@qwen-code /verify` 评论，或者 PR 上一条搭车启动该车道的 `/triage` 评论。维护者推了一个修复，就得再开口一次，而 PR 上那份报告描述的是一个已经不存在的 head。

workflow 里写明了它为什么不自动，理由是 **agent 预算，不是容量**：一轮最多 120 分钟模型时间，而每个 `synchronize` 都会花掉一份，包括只改一个错别字的那些。

两件事改变了这个权衡：

- 有了专用的 verify 池——`ecs-verify-pr`，hz14/hz15/hz16 上共 60 个 runner——一轮不再与 triage、tmux 或 review 抢槽位。
- 可以收窄受众，而不是压缩预算。**有 write 权限作者**的 PR 上跑一轮，与维护者赞助 `/verify` 时已经做出的信任判断是同一个；外部贡献者 PR 上的一轮不是，因此仍走赞助路径。

## 决策

在 `pull_request_target` 的 `opened`、`synchronize`、`reopened`、`ready_for_review` 上开一条自动 verify 车道，以 **PR 作者**持有 write 权限为闸，并跑在专用池上。

闸是作者，不是推送者，也不是赞助者：这条车道执行的是作者的代码。在同仓 head 上，推送者本来就必须持有 write，所以作者这一道检查才是有约束力的那一道——而且它仍然覆盖「PR 打开之后权限被撤销」，以及根本无法推送的 bot 作者。

### 不变的部分

- **triage 保持原有触发面。** 只有 `opened` 与 `ready_for_review`。一次 push 不该重跑静态分析。`should_run` 继续承载 triage 的判定；verify 车道读 `verify_lane`，由 `authorize` 单独输出。
- **手动 `/verify` 路径完全不动**，包括它的赞助模型：有 write 的评论者可以赞助无 write 作者的代码，这会选中 `external` 控制集（钉住 head OID、执行前风险筛、运行前后各一次工作区清理）。
- **`publish-verify` 仍留在 `ubuntu-latest`。** 它持有 `CI_BOT_PAT` 与 OSS 密钥对，不能与它所报告的代码共用同一机器类。
- **执行时复权保留。** `verify` job 启动后会重新检查作者的 write 权限，所以排队期间被撤销权限仍会拒绝执行。自动车道原样继承这一点。

### 车道条件

`authorize` 只有在下列全部成立时才输出 `verify_lane=true` 与 `verify_trust=trusted`：

1. action 是上述四者之一；
2. `vars.QWEN_VERIFY_ON_PUSH_DISABLED != 'true'`；
3. PR 不是 draft；
4. head 仓库是 `QwenLM/qwen-code`；
5. 作者的 collaborator 权限是 `admin`、`maintain` 或 `write`。

任何一条不成立都只关闭**车道**，绝不关闭 triage：读不到权限或解析不出作者，不该把静态分析一起带下去，也绝不允许代码在未分类状态下执行。拒绝时不输出任何信任级别。

fork 预检（`precheck-pr`）被收窄到 `opened`/`ready_for_review`。自动车道从不接受 fork head，所以外部 push 没有需要筛的车道；在那里跳过预检，会让 `authorize` 的 fork 分支读到空判定从而拒绝，整个 run 跳过，不必为每次外部 push 花一次预检。

### 取代策略

与 `qwen-code-pr-review.yml` 相同：按 PR 的 concurrency group 保持 `cancel-in-progress: false`，所以一次 push 排在在飞轮次之后，而不是丢弃一份可能几分钟后就要发布的报告。一个 group 只容纳一个运行中加一个排队中的 job，且更新的排队者会取代更旧的那个，所以一串连续 push 最终只留下一个排队轮次——最新的那个。

排队轮次随后在 `Resolve PR and snapshot metadata` 里把 `github.event.pull_request.head.sha` 与实时 head 比对，若已移动就跳过。这是一道**新鲜度**守卫，不是信任钉扎：它跑在文件清单、风险筛与 checkout 之前，所以被取代的一轮只花一次 API 调用。trusted head 在这道检查与 checkout 之间仍可能移动；授权它的是作者的 write 权限，而那一项会被重新检查。

### 报告噪声

每一轮保留自己的评论（沿用既有的 per-run marker 纪律），所以活跃 PR 上每轮累积一份报告——与 `/review` 产出的形态相同。

自动轮次**不该**做的，是在每次 draft push、纯文档错别字修复、冲突或被取代的 head 上留一条「未运行」通告。因此 `publish-verify` 在 `AUTOMATIC_ROUND` 为真且判定是 `skipped` 或 `n/a` 时静默退出。被请求的轮次仍然给出原因，而**失败**或产出真实判定的自动轮次仍然发布。被静默的这些结局都没有写过实时状态评论（那只在 `decision=run` 时写），所以静默不会搁浅一条「正在运行」的通告。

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

- `scripts/tests/qwen-triage-workflow.test.js`：**230 通过，11 跳过**。六条新臂覆盖触发面、两形态授权及其 concurrency group、PR 号穿线、闸矩阵、新鲜度守卫、以及发布器静默规则。
- 闸矩阵、新鲜度守卫与静默规则都是**执行真实步骤脚本**对着打桩的 `gh` 跑，不是对逻辑的重述。闸矩阵在同一场景里同时放入「有 write 的评论者」与「只有 read 的作者」，这正是证明两条车道闸在不同主体上的那一对。
- **整文件回退臂**：把 `qwen-triage.yml` 还原成基线提交后，六条新臂全部变红；随后文件逐字节还原（`cmp`）。
- **单点变异**：只禁用新鲜度守卫（`if false`）被 `expected 'run' to be 'skip'` 击杀——该臂见证的是守卫本身，而不只是打桩的字段列表。
- `node scripts/lint.js --actionlint`：exit 0。`check-workflow-size.sh` 与 `check-ci-budget.mjs` 均通过（没有新增 job，没有改 timeout）。
- `scripts/tests/qwen-runner-checkout-workflow.test.js`：26 通过。它的池派生现在从 `.github/actionlint.yaml` 读标签清单，而不是匹配某一个池的名字，所以 `verify` 迁池后仍被覆盖，未来新增的池也会自动加入。
- `.github/scripts/qwen-triage-workflow.test.mjs`：**498 通过、42 失败——与基线提交在本机的结果逐条相同**（那 42 条是抖动门 harness，需要 macOS scripts 车道没有的 GNU 工具）。零新增失败。该套件里重新推导了两条钉扎：
  - 缓存 version 钉扎，与 vitest 那条同一个不变量；
  - `retires author_can_write`，它此前以 `perm.env.PR_AUTHOR === undefined` 作为「自动 triage 不以作者为闸」的代理断言。`PR_AUTHOR` 为 verify 车道回来了，所以代理被换成不变量本身：在 PR 分支内，两个 triage 判定都在第一次作者查询**之前**输出，且其后不再写 `should_run`。执行式对照臂断言「作者只有 read」与「权限读不到」两种情形下 `should_run` 仍为 true。

### 已知边界

- `pull_request_target` 从**基线**分支解析 workflow，所以本次改动无法在它自己的 PR 上执行自己的车道。第一次真实轮次在合入之后；合入前的证据是上面那些执行式步骤 harness。
- 该机群的 provisioning 尚未完成：hz15 有 20 个 runner unit 中的 19 个缺出口代理 drop-in，三台主机的新 unit 都缺 apt 镜像 drop-in 与 `.env` 的 npm 镜像两行。落到那里的轮次仍然能跑——Docker daemon 有自己的代理配置——但安装会走上游 registry 而不是镜像。若需要等待，`QWEN_VERIFY_ON_PUSH_DISABLED=true` 就是刹车。

## 涉及文件

- `.github/workflows/qwen-triage.yml` —— 触发类型、`precheck-pr` 的 action 收窄、`authorize` 的车道判定、`verify` 的 `if`/concurrency/路由/PR 号/新鲜度守卫、`publish-verify` 的 PR 号与静默规则。
- `.github/actionlint.yaml` —— 声明 `ecs-verify-pr`。
- `.github/workflows/.size-baseline` —— 为新增的论证文字 bump `qwen-triage.yml` 条目。
- `scripts/tests/qwen-triage-workflow.test.js` —— 两条路由钉扎重新推导，六条新臂。
- `.github/scripts/qwen-triage-workflow.test.mjs` —— 缓存 version 钉扎与 `author_can_write` 退役钉扎重新推导。
- `scripts/tests/qwen-runner-checkout-workflow.test.js` —— 池派生改读已声明的标签。
- `docs/design/2026-11-29-verify-pr-on-push.md` + `.zh-CN.md` —— 本设计文档。
