# Lint & Static 对所有 pull request 走 ECS 池

[English](2026-10-31-lint-static-ecs-routing.md) | [简体中文](2026-10-31-lint-static-ecs-routing.zh-CN.md)

2026-10-31 由 jinjing（维护者）决定。范围：`.github/workflows/ci.yml` 的 runner 路由。
它撤回的是 [`qwen-autofix.md` 第 38 节](../../.github/workflows/qwen-autofix.md)
原先"执行的代码是 collaborator 编写——与 ci.yml 的 pick_runner 路由到该池的信任等级相同"
的前提（该节已在同一 PR 改写）；[`autofix-gate-runner-isolation.md`](./autofix-gate-runner-isolation.md)
仍是池上共享 HOME 属性的参考文档。

## 改了什么

`pick_runner` 通过 runner 提供的 `GITHUB_REPOSITORY` 判断工作流在哪个仓库运行。
在 `QwenLM/qwen-code` 以外的仓库中，所有事件都禁用两个 ECS 池，三个输出均为
`ubuntu-latest`，即使 fork 所有者手动指定自托管 runner 也一样。
Windows 任务单独检查 `github.repository`，在 fork 中手动触发、定时运行或由合并队列
触发时均使用 `windows-2022`。
从 fork 向上游提交的 PR 在 `QwenLM/qwen-code` 中运行，遵循下方规则。

在 `QwenLM/qwen-code` 内，`pick_runner` 从 `AUTHOR_ASSOCIATION` 推导出 `trusted_author`
（`OWNER`、`MEMBER` 或 `COLLABORATOR` 为 `true`，其余为 `false`）并发布三套路由。
常驻机群（persistent fleet）的分配统一取自解析好的 `fleet_runner` 阶梯
（`["self-hosted", "linux", "x64", "ecs-qwen"]`，或当 `LINUX_RUNNER_FLEET=arm64`
时为 `["self-hosted", "linux", "arm64"]`）；而未受信的跨 fork PR（`EVENT_NAME == "pull_request"`、
`SAME_REPO == "false"`、`trusted_author == "false"`）除非被 `ECS_DISABLED=true` 或
`LINUX_RUNNER_FLEET=hosted` 覆盖，否则在 `pr_test_runner` 与 `lint_runner` 上都会
路由到一次性容器池 `["self-hosted", "ecs-qwen-ephemeral"]`：

| 输出             | 接纳对象                                                                                                                                                                                        | 读取方                                                                                                                                                                                                      |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ubuntu_runner`  | 同仓库 head（`SAME_REPO=true`）、`trusted_author=true`（`OWNER` / `MEMBER` / `COLLABORATOR`）、`merge_group`、`push`、`self-hosted` / `self-hosted-arm64` 的 `workflow_dispatch`，其余走 hosted | `test_ubuntu`、`web_shell_e2e_smoke`、`web_shell_e2e_smoke_result`、`integration_no_ak_result`、`integration_cli`                                                                                           |
| `pr_test_runner` | 继承 `ubuntu_runner`；未受信跨 fork PR（`SAME_REPO=false && trusted_author=false`）路由到 `["self-hosted", "ecs-qwen-ephemeral"]`                                                               | `test_build`、`test`（2026-11-07；见 [2026-11-07-ephemeral-container-runners](2026-11-07-ephemeral-container-runners.zh-CN.md)）                                                                            |
| `lint_runner`    | 继承 `ubuntu_runner`；未受信跨 fork PR（`SAME_REPO=false && trusted_author=false`）路由到 `["self-hosted", "ecs-qwen-ephemeral"]`                                                               | `lint_and_static`、`integration_no_ak`（2026-11-02 加入；fork 路由已于 2026-11-07 迁至 `ecs-qwen-ephemeral`，见 [2026-11-07-ephemeral-container-runners](2026-11-07-ephemeral-container-runners.zh-CN.md)） |

`classify_pr` 自身的 runner 走受规范仓库身份约束的 association 门禁 ECS
（`github.repository == 'QwenLM/qwen-code'`，kill-switch 除外）：在
`QwenLM/qwen-code` 内，同仓库 head、`OWNER` / `MEMBER` / `COLLABORATOR` 的 fork
作者、`merge_group`、`push` 与 `workflow_dispatch` 进池——但 `linux_runner` 输入为
`hosted` 的调度除外，按下方 2026-11-14 修订仍走 hosted；不可信 fork PR 以及任何
非规范仓库（例如名为 `qwen-code` 的 fork）内的运行退回 `ubuntu-latest`。门禁 job
只执行可信 base-SHA 的代码、拿只读 token——暴露面严格小于 lint 车道。

2026-11-14（PR #17178）反转了 2026-10-31 把门禁扩到无条件 ECS 的决定，并在
`classify_pr` 的 `runs-on` 上加入了 `github.repository == 'QwenLM/qwen-code'`
合取项：门禁很轻量，不可信 fork 排 hosted 队的延迟可以接受，默认把未评审 fork
挡在持久池外是值得的，同时避免名为 `qwen-code` 的 fork 在不可达的上游池上无限排队。
这是吞吐策略，不是围栏——fork 能改写这条 `runs-on`（见下方残余面说明）。
association 门禁仍在 `ubuntu_runner`
（`integration_cli`、`web_shell_e2e_smoke` 及结果汇总 job）上约束常驻池执行，并
在 `pr_test_runner` 与 `lint_runner` 上划分常驻机群与 `ecs-qwen-ephemeral` 路由。

2026-11-07（PR #16551）：`lint_runner`（`lint_and_static`、`integration_no_ak`）
与 `pr_test_runner`（`test_build`、`test`）上的未受信跨 fork PR
（`SAME_REPO=false && trusted_author=false`）从共享常驻 ECS 池迁至一次性容器池
`["self-hosted", "ecs-qwen-ephemeral"]`，且不依赖仓库变量（fork 触发的运行拿到的
仓库变量为空，因此只要 `ECS_DISABLED != "true"` 且 `LINUX_RUNNER_FLEET != "hosted"`
即直接命中一次性池分支）。同仓库 PR 与 `trusted_author=true` 的 PR 继续使用解析好的
常驻 `fleet_runner`。容器生命周期与部署边界见
[2026-11-07-ephemeral-container-runners](2026-11-07-ephemeral-container-runners.zh-CN.md)。

2026-11-02：`integration_no_ak` 加入 `lint_runner`。与 lint 同信任类——该车
道从 checkout 与 install 步骤起就执行 fork 代码（生命周期脚本加
scripts/prepare.js）——但按构造零密钥：集成门禁清空所有模型 key，job 唯一
的 token 是只读检出授权。评审第 2 轮抓到"HOME 只钉在 gate 步骤"是错误形状
（fork 代码在约 14 个步骤之前就开始执行），因此该车道现在完全镜像 lint：
首步通过 GITHUB_ENV 发布 run 唯一的 HOME 并把 COREPACK_HOME 放在其内
（corepack 缓存命中不重验条目——共享 home 是跨 job 投毒通道），XDG_CACHE_HOME
留在共享的内容可校验 tool cache 上，XDG_DATA_HOME 仅在受信任持久 fleet 上加入，
末尾 always() 清理步骤回收该 HOME。路由电池
钉住车道集合、首步隔离、清理步骤，以及按值强制（非按名）的零密钥 env 契约
（非路径 key 必须为空——包括 `ANTHROPIC_AUTH_TOKEN`（Anthropic SDK 的鉴权解析器会从 env 回填它）、gate 不得引用任何 secrets.\*）。

回退优先级：`MAINTAINER_ECS_RUNNER_DISABLED=true` 覆盖一切，包括手动调度。
`LINUX_RUNNER_FLEET=hosted` 把 pull request、merge group 和 push 强制到 hosted，
但 `workflow_dispatch` 的 `linux_runner` 输入若显式选择 `self-hosted` /
`self-hosted-arm64` 仍会进池——dispatch 分支最先求值。池故障时要保证回 hosted，
请用 kill switch，而不是 fleet 变量。

`test_windows` 与 macOS 车道不在范围内：它们不读任何 classifier 输出。

## 为什么可以接纳未受信 fork

这条车道的定位是"判决只取决于代码树的那批检查"。把它放到自托管 runner 上纯粹是
吞吐决定：每个 PR 往返一次 hosted 会拖慢真正卡合并的检查。在 2026-10-31 的原始
决定中，代价是 PR 代码——`pnpm install` 的生命周期脚本与 lint/static 工具链——会在
共享常驻 ECS 池上执行，作者并未经过审核。自 2026-11-07（PR #16551）起，默认路由
已将未受信跨 fork PR（`SAME_REPO=false && trusted_author=false`）送往一次性容器池
`["self-hosted", "ecs-qwen-ephemeral"]` 而非常驻 `ecs-qwen` 池，同仓库与
`trusted_author` PR 则继续留在常驻机群。由于 `pull_request` 运行仍执行 PR 自己的
workflow YAML，下文的 per-run HOME 隔离与残余风险说明对常驻池依然有效。

## 隔离边界（以及它的洞）

`lint_and_static` 的首步通过 `GITHUB_ENV` 发布 `HOME` / `USERPROFILE`，指向
`${RUNNER_TEMP}/qwen-lint-home-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}`——
按 run 唯一，创建前先 `rm -rf` 清空，并由失败收集器之前的 `always()` 清理步骤回收。
job 级 `env` 读不到 `runner` 上下文（GitHub 会拒绝整个 workflow 文件），而
`RUNNER_TEMP` 在本池跨 job 持久，所以固定目录名会把 fork 写下的 `~/.npmrc` /
`~/.gitconfig` 交给同一注册上的下一个 job——包括钉着自己那份固定 `qwen-ci-home`
的 `test` 车道（那是 pre-existing 属性，另行拥有）。

这个钉住关闭的是 **HOME 相对（自动）写入这一类**：git、npm、pnpm 通过
`~`/`$HOME` 解析的配置。它拦不住用绝对路径写账号真实 home 的 job；那仍在下文
已接受的残余暴露面里。仍然接受的限制：

- **npm 缓存是冷的；pnpm store 只在受信任 fleet 上温热共享。** `NPM_CONFIG_CACHE`
  落在 per-run HOME 下、随 job 消亡，yamllint 每次重新 pip 到 `$HOME/.local`，
  corepack shim 每次重新下载。`XDG_CACHE_HOME` 指向
  `${RUNNER_TOOL_CACHE}/qwen-ci-cache`，lint.js 在每次缓存命中时、解压之前对归档
  做 SHA-256 校验，被篡改的条目会被拒绝并重新拉取——正是这个「每次命中都校验
  内容」的性质使它可以共享。
  `XDG_DATA_HOME` 指向 `${RUNNER_TOOL_CACHE}/qwen-ci-data`（pnpm 由此解析 store），
  **但仅当该 job 落在受信任的持久 fleet 上**。pnpm 的 store 校验是损坏检测，
  不是信任边界：只要 size 与 mtime 仍与索引一致，`verifyFile()` 就跳过摘要读取；
  pnpm 自己的源码写明该校验「不能让不可信用户可写的 store 变安全」。在 11.24.0
  上每臂用全新 store 实测：等长写入并恢复 mtime 后，原地 `r+b`、truncate、原子
  替换三种写法**都**让投毒字节落地（`reused 1, downloaded 0`），只有让 mtime
  保持被 bump 的状态才会触发重新拉取。所以门控依据是信任而非校验：
  `SHARED_STORE_ELIGIBLE` 要求 `runner.environment == 'self-hosted'`，并排除
  `pick_runner` 分配给不可信 fork 的 `ecs-qwen-ephemeral` 池
  （`!contains(needs.classify_pr.outputs.lint_runner, 'ephemeral')`）。那些 fork 保持 per-run 数据
  目录，仍付冷装成本。受信任 fleet 上 `verifyStoreIntegrity` 也必须保持默认值
  （它是那里的损坏防护网），且两个配置面都被钉住——pnpm 除 `.npmrc` 外也会从
  `pnpm-workspace.yaml` 读该设置。
  2026-11-27 之前 store 在每次运行都落在 per-run HOME 下，因此每次都要重新拉取
  全部约 2300 个包。该成本按约 900 s 被接受，但分布有长尾：当天五条绿色 lint 在
  安装步花了 6m32s–24m35s，而 PR #18543 的 run（job 140553347054，
  `ecs-qwen-hz7-14`）在还差两个包时撞上该步 30 分钟上限，其后 20 个 lint 步骤
  全部跳过。registry 出口是另一个因子——同一个 12 MB tarball，杭州直连实测
  86 KB/s，经 fleet 的 HK 出口 19 MB/s。`COREPACK_HOME` 无条件留在 run 唯一的
  HOME 内：corepack 缓存命中时不会重新校验已解压的条目（在 0.34.6 与 0.36.0 上
  复现——记录的 hash 不变，被篡改的 pnpm 入口照样执行），共享 corepack home
  是一条跨 job 投毒通道。
- **共享 store 既没有属主恢复、也没有自己的磁盘闸。** 每个
  `Restore workspace ownership` 步骤只 chown `$GITHUB_WORKSPACE`，
  `check-disk-floor.sh` 也只拿到 workspace 与 `RUNNER_TEMP`，两者都不覆盖
  `${RUNNER_TOOL_CACHE}/qwen-ci-data`。今天只有同 UID 的非容器化 job 会写它，
  因此不预期出现 root 所有的残留；若将来有容器化车道共享该路径，就需要
  workspace 已有的那套属主恢复，且该目录的增长需要自己的下限闸。这两条今天
  都未被强制。
- **`$GITHUB_WORKSPACE` 仍然共享。** 检出前的 "Restore workspace ownership" 与
  检出本身只能减轻、不能消除同机并行 job 留下的残留。该车道唯一的凭证是只读
  `GITHUB_TOKEN`（`contents: read`、`pull-requests: read`），绑定在 freshness、
  contract、test-growth 三个步骤上——收割残留拿不到任何写凭证。

将来若出现必须用真实 home 的步骤，需要重新给它单独设门。

### 为什么不用容器

`qwen-triage` 的 `tmux-testing`/`verify` 用 `container: node:22-bookworm`
包裹 PR 代码。本车道考虑过该路径并否决：车道自己的 "Restore workspace
ownership" 步骤正是因为容器化 job 在这些主机上留下 root 属主残留物而存在，
再加一条容器化车道会加重该问题；pnpm store/bundle 缓存行为也需要在池上重新
验证。per-run HOME 以几行成本关闭了自动配置继承这一类；它不是沙箱，下文的
残余暴露面仍属接受范围。

## 残余风险（已接受）

- **同机暴露是具体可达的，不是理论上的。** 例如 `publish-tmux` 在该池上持有
  `CI_BOT_PAT`、未容器化、`runs-on` 无信任门禁；同 UID 进程可读
  `/proc/<pid>/environ`。这只是举例，不是清单：`serve-ab-publish`、
  `web-shell-visuals-cleanup`、`qwen-autofix` 的 `issue-autofix` 也带 bot PAT
  跑在 ECS 池上；`web_shell_e2e_smoke` 经由 `ubuntu_runner` 落到自托管 ARM64
  fleet（含 write 权限作者的 fork），且没有 per-job HOME——都是本 PR 不改的
  pre-existing 暴露面。一个在 90 分钟上限内空转的 lint 步骤可以扫描这类窗口并
  在连续 fork PR 中重试。结构性解法是隔离 fleet——不在本变更范围内。
- **association 门禁是吞吐策略，不是可强制的信任边界。** `pull_request` 运行
  执行的是 PR 自己的 workflow 文件，任何 fork 都能在开 PR 的同一个 diff 里把
  任何车道（包括 `test`）放到池上（ci.yml 的 `test_windows` 注释记录了同一
  事实）。GitHub 的首次贡献者 workflow 审批是外层门。本决定的车道范围（Lint &
  Static 与 no-AK 集成）描述
  的是默认路由，不是一道围栏。
- **云 metadata。** 若池实例绑定了 RAM 角色，任何 job 进程都可访问 metadata
  端点。建议 fleet 侧开启加固模式，与本 workflow 变更独立。
- **`/tmp` inode 耗尽。** 池的 tmpfs `/tmp` 有约 100 万 inode 上限，磁盘下限门
  未覆盖（它查工作区与 `RUNNER_TEMP` 挂载）。2026-10-31 `ecs-qwen-hz1-9` 上的
  一次 lint 失败即此类。后续：把下限门扩到 `os.tmpdir()` 并清理主机 `/tmp`
  积压。

## Kill switch

`MAINTAINER_ECS_RUNNER_DISABLED=true` —— 所有 Linux 车道（含本车道）回落到
`ubuntu-latest`，各按各的 hosted 上限：lint 45 分钟、test 120、web-shell
smoke 60、no-AK 集成 30。

## 测试

`.github/scripts/ci-runner-routing.test.mjs`（在 `HELPER_TESTS` 里，因此门禁
每个 full-profile PR）钉住：门禁 job 在全 association 矩阵下的 association
门禁默认路由（可信/同仓库 → ECS、不可信 fork → hosted、`github.repository == 'QwenLM/qwen-code'`
让名为 `qwen-code` 的 fork 留在 hosted、kill-switch 对所有人退回、`workflow_dispatch`
遵守 `linux_runner=hosted`，以及 `merge_group`/`push` 进 ECS）、把 association
与 head-repo 子句作为防漂移保留的结构断言（不是围栏——fork 会改写整份 YAML）、
生产者绑定（`classify_pr.outputs.pr_test_runner` 与 `lint_runner` ← `pick_runner`）、真实 `pick_runner` shell 在全 association /
事件 / fleet / kill-switch 矩阵下的行为（校验 `trusted_author` 推导，以及未受信
跨 fork PR 将 `pr_test_runner` 与 `lint_runner` 同时路由到
`["self-hosted", "ecs-qwen-ephemeral"]` 且标签与
`scripts/ci/ephemeral-runner/config.example.json` 一致）、记录的车道范围
（`lint_runner` 覆盖 `lint_and_static` 与 `integration_no_ak`；`pr_test_runner`
覆盖 `test_build` 与 `test`）、首步发布的 run 唯一 HOME（先清后建、共享可校验缓存，
以及 `SHARED_STORE_ELIGIBLE` 排除 `ephemeral`）、清理步骤先于收集器、以及信任子句
成立时 `ubuntu_runner` 与 `lint_runner` 在未建模的 fleet 值下仍走同一份标签。
`scripts/tests/ci-platform-lanes.test.js` 钉住
`runs-on` 字面量（`lint_and_static` 读 `lint_runner`、`test` 读 `pr_test_runner`），
并按各车道自己的路由输出求值 timeout；注意该套件在 test job 的旁路 lane 上对每个
full-profile PR 运行。路由电池在 lint_and_static 的依赖安装之后运行（它
import `yaml` 包，进不了免依赖快车道），且对 `github_ci_only` PR 在其自身
的 run 里根本不跑——被剥掉的隔离要等下一个 full-profile PR 或 main push
才会被抓到，晚一个 run。HOME 守卫仍放在那里，是因为电池驱动真实的
`pick_runner` shell 并门禁每个 full-profile PR，覆盖面严格大于 vitest 旁路
lane。

## 决策记录与开放问题

- 接受记录：jinjing 于 2026-10-31 评审并接受共享池代码执行风险（Lint & Static），
  同日稍晚将默认 ECS 路由扩展到 classify_pr 门禁 job（lint 暴露面的严格子集：
  可信 base-SHA 代码、只读 token），使 fork PR 不再在前置 job 上排 hosted 队——
  并注明 association 门禁对改写 workflow YAML 的 fork 不可强制，因此接受范围
  覆盖上述残余暴露面，而不是一道单车道围栏。欢迎第二位维护者确认（triage
  stage-3 正是因此暂缓）；这是人的决定，不是代码变更。
- 2026-11-07 修订（PR #16551）：未受信跨 fork PR
  （`SAME_REPO=false && trusted_author=false`，其中 `trusted_author` 由
  `OWNER` / `MEMBER` / `COLLABORATOR` 推导）在 `pr_test_runner`（`test_build`、
  `test`）与 `lint_runner`（`lint_and_static`、`integration_no_ak`）上均从常驻
  `ecs-qwen` 机群迁至一次性容器池 `["self-hosted", "ecs-qwen-ephemeral"]`，而
  `ubuntu_runner` 对这类 fork 仍走 hosted。见
  [2026-11-07-ephemeral-container-runners](2026-11-07-ephemeral-container-runners.zh-CN.md)。
- 2026-11-14 修订（PR #17178）：classify_pr 门禁回到 association 门禁的默认
  路由（不可信 fork → hosted），并在 `classify_pr` 的 `runs-on` 上增加仓库身份
  合取项 `github.repository == 'QwenLM/qwen-code'`（使名为 `qwen-code` 的 fork
  退回 `ubuntu-latest`，不再在不可达的上游池上无限排队），反转上面同日扩到无条件
  ECS 的决定。门禁足够轻量，hosted 排队延迟可以接受，且默认路由应把未评审 fork
  挡在持久池外。风险接受不变——association 门禁仍是吞吐策略、不是可强制边界（fork
  会改写 workflow YAML）。dispatch 路由不再无条件：门禁改为跟随 `linux_runner` 输入，`hosted` 落 `ubuntu-latest`，
  `self-hosted` 与 `self-hosted-arm64` 落 `ecs-qwen`。这是本次修订记录的行为
  变化——无条件门禁不带任何 event 子句、一律送 `ecs-qwen`——所以移动的不只是
  不可信 fork 的 classify，dispatch 这条边也一并变了（ECS → hosted）。
  `self-hosted-arm64` 不是干净的跟随，本次修订要记下这个例外，而不是暗示该输入
  端到端被遵守：门禁没有 arm64 label，它请求的是
  `["self-hosted","linux","x64","ecs-qwen"]`，而 `pick_runner` 把下游车道送到
  `["self-hosted","linux","arm64"]`。若当时没有 x64 runner 在线，`classify_pr`
  ——所有 Linux 车道的 `needs` 前置——会无界排队，因为 `timeout-minutes` 只在
  runner 接单后才起算；那个 10 分钟上限兜的是「已开跑但挂住」的 classify，不是
  这段排队。维护者最可能正是在 x64 机队被排空时去调度 `self-hosted-arm64`，而那
  恰恰是没人会接走门禁的时候。
- PR 自身 CI 在池上验证路由管道（作者是 collaborator，该运行中两个输出一致）；
  fork 分歧由路由回归矩阵证明，其首个线上端到端见证是下一个不可信 fork PR。
- 后续工作包括让磁盘下限检查覆盖 `/tmp` inode、fleet
  metadata 加固；`test` 车道固定 `qwen-ci-home` 的持久化问题；若重新审视已接受的
  残余暴露面，则建隔离 fleet。2026-11-27 已落地：两条 ungated 车道的热共享 pnpm store，通过
  `XDG_DATA_HOME` 并置于信任门控之后（见上文隔离边界）。该修订的初稿曾用
  pnpm 的「每次命中校验」为共享作论证，评审证伪了它——size 与 mtime 一致时
  校验被跳过，保持元数据的写入会被采纳——门控依据因此从「内容可校验的路径」
  改为「只有受信任的写入方」。仍有两条性质未被强制、已作为残余风险记在上文：
  store 目录在 registration 上增长而没有自己的磁盘下限闸，也没有属主恢复覆盖它。
