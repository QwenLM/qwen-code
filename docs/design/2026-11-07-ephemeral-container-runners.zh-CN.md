# 外部 PR 的一次性容器 runner

[English](2026-11-07-ephemeral-container-runners.md) | [简体中文](2026-11-07-ephemeral-container-runners.zh-CN.md)

日期：2026-11-07。状态：runner 生命周期已实现。撰写时 hz4 部署三十个固定槽位；2026-11-15 起 hz4 与 hz5 各二十个，见下文容量更新。
外部 PR 直接路由仍需部署默认分支，并完成真实 CI 验收。

杭州共享测试机上已验证 10 个槽位同时注册，并执行同一个私有测试仓库的 10 个无密钥
测试 job，容器、网络和注册均已回收。后续单槽位试运行使用真实 PAT，
通过两个串行 GitHub Actions job 验证注册、容器替换、工作区隔离及 job 内
没有 PAT；强制结束 manager 后也验证了 systemd 重启及补位前清理。
试运行发现并修复了 gh 2.46 分页兼容性及 Docker quiet 模式覆盖格式化
槽位输出的问题。完整 PR CI 和生产隔离仍未验证，共享主机只用于受控试验。

后续模型访问见 [runner 与模型代理结合方案](2026-11-07-ephemeral-runner-model-proxy.zh-CN.md)；
该方案尚未实现或启用。

## 目标和边界

将整个 GitHub Actions runner 放进一次性 Docker 容器。容器执行一个 job，
随后删除；下一次从同一个干净镜像创建新容器、新 runner 身份和新工作目录。
用户不希望为 CI 中的每条命令维护权限白名单。

一次性单位是 job，不是 workflow、step 或 PR。多个 job 通过 GitHub artifacts
交换文件，不共享可写工作目录。

本设计解决运行环境残留和跨任务文件、进程污染。普通 Docker 共享宿主机内核，
不提供虚拟机级恶意代码隔离；传入 job 的任何密钥仍可能被该 job 读取。
首期只接无长期密钥的 Linux CI，不建设模型网关，不迁移发布、自动修复、
真实模型 E2E 或需要 Docker daemon 的任务。

## 架构

```text
外部 CI 专用 ECS
├── systemd 托管的管理程序（长期运行，可信）
│   ├── 使用宿主机 PAT 申请 JIT runner 配置
│   ├── 启动、监控、删除容器及其独立网络
│   └── 保存管理状态、导出日志、恢复异常任务
├── 槽位 1：容器 A → 一个 job → 删除 → 容器 C
└── 槽位 2：容器 B → 一个 job → 删除 → 容器 D

每个容器
├── 一个 JIT runner，主动连接 GitHub
├── Node.js 22、Git 和 CI 依赖
└── 独立的 HOME、工作目录、临时目录、npm 缓存
```

在 `dockerHost` 模式下，管理程序及其 `GH_TOKEN`、状态目录、日志目录迁移到独立的
可信控制机；执行机上只保留 Docker daemon 和容器。

管理程序按配置维护固定数量的槽位，每个槽位最多一个容器；杭州十槽位试验同时使用
十个槽位，撰写时 hz4 部署维持三十个槽位（当前容量见下文更新）。不接 webhook、不自行调度 PR、不引入 Kubernetes 或数据库。
GitHub 根据 runner 标签分配任务。管理程序每台主机运行一个，默认连接本机
Docker socket；设置 `dockerHost` 时，从独立可信控制机经 SSH 连接远端执行机的
Docker daemon。管理程序使用独立的 `poolId` 和按主机配置的 `slots`。各主机共用调度
标签，无需中央管理器。显示名称使用 `ecs-qwen-<poolId>-<slot>-<suffix>`，槽位
补齐两位并附八位十六进制后缀，例如 `ecs-qwen-hz4-ephemeral-01-1a2b3c4d`。
每次注册都换新后缀，因此仍占用旧名称的残留注册不会以 HTTP 422 拒绝新注册；
每个 job 的 GitHub runner ID、容器和内部 UUID 也都重新创建。状态和诊断文件名
保留 UUID。`ecs-qwen-` 前缀兼容 CI 并发上限和超时；恢复时仍接受带后缀的名称、
之前带 UUID 的 runner 名称，以及旧的 `qwen-` 身份。

启用 systemd 服务后开机启动，意外退出时十秒后重启（`Restart=always`）；
显式停止服务后保持停止。它监督进程退出，不检测进程存活但卡住的情况。

镜像由可信构建生成并固定 digest。管理程序和镜像只能从经过维护者控制的版本
部署，不从任务 checkout 或 PR artifacts 更新。

认证使用专用 PAT，以 `GH_TOKEN` 写入仅 root 可读的 systemd EnvironmentFile：
`/etc/qwen-ephemeral-runner/credentials.env`。fine-grained token 应只选择目标
仓库及 GitHub API 要求的 Administration: write；它不只限于 runner 操作。
外部协作者身份或组织策略可能使 fine-grained token 不可用，改用权限更宽的
classic token 必须明确决定。PAT 留在宿主机，不进入配置 JSON 或任务容器。
同主机模式下宿主机 root 和 Docker 管理员仍属于可信边界；`dockerHost` 模式下
管理程序、`GH_TOKEN`、状态和日志都在控制机上，执行机的 root 和 Docker 管理员
在可信边界之外。到期前替换凭证文件并重启服务；仓库级 runner 不需要 GitHub
App 或组织级 runner 管理权限。

## 所有权和生命周期

| 对象                         | 所有者       | 生命周期                            |
| ---------------------------- | ------------ | ----------------------------------- |
| ECS、Docker daemon、管理程序 | 运维/维护者  | 长期                                |
| 宿主机 runner 管理 PAT       | 管理程序     | 不进入任务容器                      |
| 干净镜像                     | 可信镜像构建 | 版本化、不可由 job 回写             |
| JIT 配置、runner 身份        | 单个容器实例 | 只用于一个 job                      |
| 容器可写层和任务数据         | 单个容器实例 | 销毁时删除                          |
| Docker bridge 网络           | 单个容器实例 | 销毁时删除                          |
| 诊断日志                     | 管理程序导出 | 有大小和保留期限，不被后续 job 读取 |

正常路径：申请 JIT → 创建独立网络和容器 → runner 上线 → 执行一个 job →
runner 退出 → 导出日志 → 删除容器与网络 → 清理残留注册 → 创建下一份。

JIT 提供正常协议下的单任务注册语义；宿主机管理程序负责在容器退出后实际销毁。
`ttlSeconds` 改为开始健康巡检的容器年龄，不再是强制寿命：健康的空闲 runner
保持可用，接单较晚的任务不会因容器年龄而被中断。超过该阈值后，每五分钟核对
记录中的 GitHub runner ID、名称和在线状态；注册缺失、离线、异常或查询不可用
时记录 `WATCHDOG ALERT`，保留容器。正常执行由 GitHub workflow 的 job 超时
按泳道分别约束：Web-shell Visuals 捕获在自托管 runner 上的上限为 120
分钟，Managed Host 仍保留其独立的 90 分钟池上限。

`docker wait` 连接失败也不能证明容器退出；管理程序检查 Docker 状态并重试
观察。等待客户端不再受容器年龄超时限制，结束观察时主动取消。真正挂死且不能
响应取消的 runner 需要运维检查后定向回收。这是明确的可用性取舍：容器年龄或
控制面离线记录不能安全证明任务已结束，也不保证恶意任务会配合退出；资源限制
仍然生效。管理程序重启时仍先对账旧资源。
配置了排干窗口时，停止是自动的：先停止补建，容器连续两次探测都没有 job worker
的槽位会在删除容器前先撤销 GitHub 注册；只有注册删除被接受，GitHub 才不再给
该 runner 分配任务，这也正是最后一次空闲探测到 `docker rm -f` 之间窗口的封口。
撤注册被拒绝——busy、限流或结果无法确认——时保留容器继续排干并重新计时空闲窗口，
只有排干截止时间才会强制收口。已分配的任务自行跑完；超出窗口的任务由截止时间
兜底，而不是空闲判定。GitHub 将 JIT 注册标签视为只读，不能通过摘除调度标签来
排空，排空的机制是撤销注册。部署时记录实际安装的提交及 manager 校验值。

容器删除失败时停止对应槽位；GitHub 注册清理失败时记录并重试，不继续无限
申请新身份。宿主机故障期间无法即时清理，恢复后必须先回收再接新任务。

只有每次重试仍能触达待回收资源时，重试才是安全的。2026-11-08 在 hz4 实测到
两个自我永续的卡死，现已修复。其一，命令超时杀掉 `docker create` 客户端并不会
让 daemon 停止创建，容器可能在 cleanup 删除槽位状态之后才出现；cleanup 随后
拒绝处理无法确认身份的容器，而唯一能删除它的代码恰好在这道拒绝之后。现在改为
依据 `qwen.instance` 标签确认身份。单一且无歧义的本池本槽位身份走定向清理；
没有槽位状态而标签互相矛盾时，所有残留都可以证明是孤儿，整堆资源会在没有
GitHub 身份的情况下被清扫，注册则按槽位命名规则清扫——前提是每个残留都带有
本槽位的身份前缀、且 GitHub 已将该注册报告为 offline，这依赖 `poolId` 单机
唯一。外来或缺失身份标签仍会阻塞注册清扫，等待人工对账。清扫先删注册再删
资源，因此被拒绝的删除在下一周期仍然可达。其二，JIT 请求被拒绝时删除了本地槽位状态，而残留
注册仍占用同一显示名，导致每次重试都被拒绝，且能删除该注册的记录已经丢失。
如果 JIT 请求被拒绝且成功解析到 HTTP 403 或 429 响应，管理器只删除新写入的
槽位状态。本轮已对账先前的注册，新注册也使用全新的名称。其他明确的客户端请求
拒绝仍按名称对账。GitHub 拒绝删除 runner 时保留状态，交由下一次重试处理。

这类故障中进程始终存活，systemd 监管无法发现。某个槽位持续重复同一失败达到
`stallAlertSeconds`（默认 1800 秒，即 30 分钟）时，输出 `STALL ALERT`，包含
槽位、时长、次数和错误；任意一次成功或错误发生变化都会重置计时，每次停滞只告警一次。
门槛按墙钟时间计，因为失败周期采用带抖动的指数退避（10 秒到 60 秒，
限流且没有可用期限时为 30 秒到 300 秒）。JIT 注册仅在 GitHub 报告剩余配额为零、
且配额在未来两小时内重置时采用重置时间。管理器记录并忽略超出该窗口的重置时间。
重置时间与 `Retry-After` 均适用时取较晚者，并在期限后分散重试。没有限流证据的
403 使用普通退避，日志会记录已识别的 GitHub 权限说明。管理器在失败后检查停滞，
并在等待 GitHub 重试期限时每秒检查一次。
如果槽位正在等待 GitHub，告警会说明这一状态。
退避睡眠按秒切片，收到停止信号即提前结束。这是槽位不再承接任务时的运维信号，
应据此告警，而不是依据服务状态。早先按重试次数计的 `stallAlertRetries`
已不再被读取；配置里若仍保留该键不会生效，将回落到默认值。

## 最少但必要的部署边界

- 使用外部 CI 专用 ECS；不与持有长期密钥的现有 runner 共用主机。
- 不挂载宿主机 home、工作区、管理状态、凭证目录、Docker socket；不使用
  privileged、host PID 或 host network。容器内无需逐命令白名单。
- 镜像不声明持久 VOLUME，首期不创建任务卷；全部任务写入容器可写层。
- 宿主机外/容器无法修改的网络策略阻止访问管理接口、敏感内网、实例凭证和
  元数据；配置实际需要的 GitHub、npm、镜像服务出口。
- 旧可信 runner 的访问权必须在 GitHub 侧检查。标签和 PR 可修改的 YAML 都
  不是授权边界；外部 PR 不得通过修改 runs-on 绕回敏感池。
- 不因启用自托管 runner 而开放 fork secrets，也不引入执行 PR 代码的
  pull_request_target 特权流程。

## 首期路由决策

保留现有 `ubuntu_runner` 输出及其所有旧语义。非可信作者的外部 fork PR 中，
`pr_test_runner` 直接选择
`["self-hosted", "ecs-qwen-ephemeral"]`，用于 `test_build`
和 `test`。`lint_runner` 为 `lint_and_static` 和 `integration_no_ak` 选择
相同目标。可信作者和同仓库 PR 路由保持不变。

真实外部 PR run 42382582937 的第二次尝试中，仓库设置有值，运行收到的仓库
变量却为空。直接路由移除这个依赖，不需要配置中继或手动 smoke workflow。
每个宿主机二十个槽位（撰写时 hz4 为三十个）使用正式标签验收真实 CI。管理程序接受单宿主机最多 64 个槽位；
在成功率、耗时和资源占用稳定前保持保守容量，增加容量通过手动配置完成，不按队列自动扩缩容。

现有全局覆盖开关在能够读取其值的上下文中仍优先。fork 触发的运行不能依赖
这些变量回滚；应将 fork 选择器改为托管机器，部署 workflow 变更，再用该版本
触发全新 CI。按需取消已经选择执行目标的任务；重跑保存的旧 workflow 不会更新
路由，任务也不会自动迁移。使用实际 shell 选择器验证变量为空的 fork 场景、
可信和非 PR 事件的路由，以及可读取的全局覆盖开关。

`classify_pr`、`web_shell_e2e_smoke`、`integration_cli`、其他 workflow
保持当前路由。这样不把新镜像尚未验证的浏览器系统依赖一起迁入，也不改变
现有分类 job 与其他 workflow 的路由镜像关系。

2026-11-08 更新：无凭据的 Web-shell Visuals capture 任务最初迁入本池，
**仅限非可信 fork PR**；在这一阶段，同仓 PR 仍按上文的首期规则留在托管
泳道。主 CI 的
`Test (ubuntu-latest, Node 22.x)` 聚合门禁曾迁到这里、又迁了回去
（见下）。capture 任务与本池安全模型完全一致（不可信 PR 代码、只读 token、仅事件级
`GITHUB_TOKEN`），因此上面「不迁浏览器依赖」的排除对这一个任务不再适用：
它在 self-hosted 前置检查后复用镜像自带 Node，先过按本泳道标定的磁盘
水位门禁（剩余 ≥8 GiB 且已用 <85%——共享的 2 GiB 默认值曾放行一个
剩余 14.6 GB、已用 89% 的槽位，几分钟后 pnpm 即 ENOSPC），渲染钉住
`--workers=2`（不钉的话会按宿主核数在 4 CPU 容器里起 Chromium，实测把
runner 进程本身饿到失联），超时按路由取池上 90 分钟 / 托管 45 分钟
（实测单次 head 安装 22 分 18 秒、36 分 48 秒时 Chromium 仍在下载），并在
运行时尽力安装 DejaVu 字体基线和 ffmpeg——apt 出口与 Debian 归档仍是硬性前提
（前面的 `playwright install --with-deps` 步骤依赖同一归档）；best-effort 仅
覆盖这一步自身额外字体/ffmpeg 安装失败的情况，降级为回退字体和仅 .webm
录制，而不是让预览失败；apt 调用带时限，安装后校验字体基线。首次完整
池上渲染仍需验收字体度量与端到端耗时。在这一阶段，同仓 PR 始终留在托管
泳道。fork 触发的 run 收到的仓库
变量为空（见上文 fork 一节），开关回退不到它们，fork 路径的真正逃生
通道是改 `main` 上的 selector，而不是这个开关。E2E OpenTUI 泳道刻意留在托管：它注入长期模型
secrets，本池边界禁止，需等独立受信池。

2026-11-09 更新：聚合门禁不再使用本池。它是 `pull_request`/`push`/
`merge_group` 的必需检查，钉在手工扩缩的池上曾以空 runner 排队 110 分钟
（job 128729488158），而兄弟任务约 3 分钟即被接走——`timeout-minutes`
不覆盖排队时间，舰队级 kill-switch 又够不到 fork run。它现在与兄弟聚合
任务同形，直接跟随分类器的 `ubuntu_runner`：受信事件走持久舰队、不可信
fork 走托管，kill-switch 经分类器在所有路径上生效。

2026-11-11 更新：GitHub-hosted 并发成为瓶颈，而 hz4/hz5 一次性 runner 池
仍有可用容量。Web-shell Visuals capture 现在对所有 PR 使用
`ecs-qwen-ephemeral`，无凭据的 Managed Host Build 也在 PR 事件中使用该池。
两者都只以只读 token 执行 PR 代码，不持有长期 secrets。Managed Host 的
push 和手动运行仍走 GitHub-hosted；带 OSS 凭据和 `CI_BOT_PAT` 的 Visuals
发布任务也继续走 GitHub-hosted。Managed Host 泳道复用镜像内 Node，执行相同
的 8 GiB / 85% 磁盘门禁，并为池上任务设置 90 分钟上限，同时保留托管任务
20 分钟上限。在仓库变量可见的上下文中，设置
`MAINTAINER_ECS_RUNNER_DISABLED=true` 会让这两个 PR 任务回退到
GitHub-hosted。fork 运行仍看不到该变量，因此其逃生路径仍是在 `main` 修改
workflow selector 后触发全新事件。

两条泳道都刻意只在托管分支恢复 pnpm store。池槽位是没有 store 的全新容器，
因此每次池上运行都要付一次冷安装：Managed Host 泳道实测安装 2 分 45 秒、
构建 4 分 07 秒（合计 6 分 52 秒，job 130475867804），capture 泳道的单次 head
安装实测 22 分 18 秒。90 分钟上限买的就是这段时间，这里选择接受而不是优化：
在本池上恢复 GitHub Actions 缓存意味着要经槽位的出网代理访问缓存服务，
而从随任务销毁的容器里存回缓存只有上传成本、没有收益。池上 store 缓存是
独立决策，与 #16514 的容量工作一并跟踪。

槽位出网同样是已声明的暴露面，而不是新增门禁。本次路由改动的首次池上 capture
在一个连不上 github.com 的 hz5 槽位上失败于 `Checkout PR head`
（run 42998471929），而同一次运行中 hz4 上的 Managed Host 任务正常 checkout
并构建成功。当前接受这一风险并按需重跑：capture 产出的是可选预览、不是必需
检查，坏槽位让该 PR 失去截图而不是失去合并资格，而 GitHub Actions 也不提供
任务级重试。同仓 PR 还可以使用 `MAINTAINER_ECS_RUNNER_DISABLED=true`；按泳道
的出网预检应与 #16514 的池网络工作一起做，不属于本次路由改动。

把超时写成表达式还有第二项已接受的代价：PR 阶段预算门禁把非数字的
`timeout-minutes` 记为「无固定超时」，因此 `.ci-budget` 中 Managed Host 泳道
现在是 `1 0 1`，门禁不再约束它托管的 20 分钟上限。capture 泳道的上限改成
表达式时已经付过同样的代价。要让托管上限继续可见，需要门禁本身理解按路由
取值的表达式，那是独立的改动。

上文首期的验收项（「首次完整池上渲染仍需验收」）在两次完整跑上已闭环耗时
部分，字体度量仍未验收。2026-11-11 镜像上有两次完整的池上 capture 在 90 分钟
上限内跑完：run 43005736229 用 74 分 44 秒、run 42987806994 用 84 分 13 秒，
after 渲染、merge-base 渲染与合成都成功。余量很薄——较快那次 15 分 16 秒、
较慢那次 5 分 47 秒——而且大部分时间在下载（Chromium 22 分钟，较快那次两次
冷装 12 分 30 秒和 11 分钟、较慢那次 14 分 33 秒和 13 分 51 秒）。归档或镜像
更慢仍会耗尽上限，合并后的 head 上已经发生：run 43027483078（job
130545811798，`ecs-qwen-hz5-ephemeral-09`）装依赖用 17 分 27 秒、下载 Chromium
用 60 分 49 秒，capture 测试在任务开始后 83 分 31 秒才开始，90 分 21 秒被取消
时 104 个用例完成 76 个，merge-base 渲染与合成都未执行。这属于上文已记录的
同一个出网暴露面，不是新增风险；处置是按需重跑 capture，代价是一个槽位，且
该泳道不是必需检查。字体度量
仍未验收：还没有人把池上截图与托管基线做过比对，而 best-effort 的 apt 步骤仍
可能降级到回退字体、同时任务保持绿色。

池满时的容量是不对称的，本次改动放大了这一点：池现在同时服务同仓 PR 和没有
托管回退的 fork 任务。GitHub 按到达顺序排队、没有优先级，因此一批同仓 PR 会
挤占无处可去的 fork PR。在当前固定容量下接受这一点，并保留两个手段：
`MAINTAINER_ECS_RUNNER_DISABLED=true` 让同仓泳道回到托管、把池让给 fork；
容量通过手动配置调整。排队深度观测和任何优先级方案仍归 #16514。

2026-11-15 更新：上文记录的不对称现在用容量路由解决，而不是引入优先级方案。
两条泳道不再把「是 PR」等同于「该进一次性池」：Managed loop 泳道和无凭据的
Managed Host Build 泳道，按 Linux CI 泳道已在用的同一套信任规则拆分 PR 事件。
head 位于本仓库、或作者关联为 OWNER/MEMBER/COLLABORATOR 的 PR，进入它其余 CI
本来就在跑的常驻 x64 机群；其余 PR 继续使用 `ecs-qwen-ephemeral`，它仍是不可信
fork 唯一能到达的自托管落点。push 与手动运行不变，仓库级开关仍能把所有受影响
的 PR 任务退回 GitHub-hosted。

这是容量拆分，不是新的信任边界。两条分支本来就无凭据、只有只读 token，把受信
PR 移到常驻机群不会扩大 PR 代码能触及的范围，同时消除了「一批维护者 PR 挤占
无处可去的 fork PR」这种排队。Managed Host 的上限随之只描述它对应的那条分支：
90 分钟买的是一次冷容器安装，只适用于一次性池分支；常驻机群有热 store，沿用与
push、手动运行相同的 20 分钟上限。该表达式逐字重复 selector 自己的信任条件，
因为求值上限时拿不到 runner 自身的环境；路由测试用同一组替换同时建模这两个
表达式，一旦二者写法漂移，先失败的是测试而不是线上任务。

加入常驻机群也意味着继承它的工作区复用。一次性池每个任务都从全新容器开始；
常驻机群的工作区在任务之间保留，前一条泳道可能留下 root 属主的文件让
`git clean` 失败，或留下稀疏索引让 checkout 的 `sparse-checkout disable`
中止、`.github/actions/` 不在盘上。因此两条改道泳道都采用机群标准的
checkout 前两步——先恢复工作区属主，再删除 `.git` 让 checkout 全新克隆——
并登记进 `scripts/tests/qwen-runner-checkout-workflow.test.js` 的 checkout
矩阵。首次实跑证明了必要性：loop 的 kernel 分支在脏工作区上死于 checkout
的重建路径；同一天两个 pull request 的 tui-parity checkout 又因残留稀疏索引
丢失。该泳道本就在机群上，有属主修复但缺元数据重置，因此本次一并补上重置。

Web-shell Visuals capture 刻意保留所有 PR（含同仓 PR）都进池。它的 capture 任务
被自身测试和上文决策钉在这个行为上，而且它正是出网暴露面已被接受的那条泳道，
因此不纳入本次改动。（已于 2026-11-29 推翻，见下文更新。）

池自身容量同时从十五槽位提到每台二十槽位（hz4、hz5），这属于宿主机配置而非
workflow 改动。扩缩容要付一个排空窗口：第一次尝试同时排空两台，池空了约二十五
分钟；随后第二台单独排空、第一台保持满编，这才是应保留的操作顺序。扩容期间对
Linux 单测泳道的宿主机 load 门禁做了采样，没有一次触发，因此更高的槽位数不需要
回调。槽位数只在 manager 启动时读取一次，因此后续任何扩缩容仍要付一个排空
窗口；在同一宿主机上以独立池标识和状态目录再起一个 manager 实例是零空窗路径，
仍是 #16514 下未实现的工作。

池标签为 `ecs-qwen-ephemeral`，首期部署注册了十个 ARM64 runner，
2026-11-08 实时查询显示 hz4 上有 22 个在线槽位注册。只注册
`self-hosted` 和这个专用标签，不注册通用 Linux、ARM64 标签，避免其他宽泛
ARM64 选择器将无关任务送入本池。完整 PR CI 在新镜像上仍需验证。
已记录的宿主机、网络和 runner 授权限制仍待解决，更换标签不会消除它们。

2026-11-29 更新：上文对 Visuals 的排除被推翻——capture 现在采用与 managed 泳道
相同的受信 PR 拆分。触发原因是池已死，而不是新的容量偏好。
`MAINTAINER_ECS_RUNNER_DISABLED` 于 2026-11-24T07:26:20Z 被设为 `false`，而
`ecs-qwen-ephemeral` 当前注册 runner 数为零（实时查询全仓 196 个在线 runner，
无一携带该标签）。从该次翻转到本次改动之间的每一次 capture 都永久排队：354 次
运行、零次成功，其中 282 次是被下一次 push 的 `cancel-in-progress` 取消的。最后一次
绿色 capture（run 45346315830，创建于 07:13:23Z，早于翻转十三分钟）跑在
`ubuntu-latest` 上——这条泳道一直靠托管回退活着，所以关掉开关就把它送到了一个
没有任何 runner 声明的标签上。

受信 PR——head 位于本仓库，或作者关联为 OWNER/MEMBER/COLLABORATOR——现在进入
常驻 `ecs-qwen` 机群；不可信 fork PR 仍走 `ecs-qwen-ephemeral`，不变。两条分支
保持同一条无凭据边界（`contents: read`，除事件 token 外无任何 secret），因此这
是容量拆分，不是放大的信任边界。它**不**修复 fork 分支：池为空时 fork capture
仍然排队，`ci.yml` 的 `pr_test_runner`、managed-host 与 managed-loop 的 fork
分支同样如此。恢复池仍是 #16514 下的独立工作。机群级 kill-switch 在这里也不是
可用手段——它会把其余所有 ECS 泳道一并赶回托管。

加入常驻机群带来三件事：

- 上限**不**按信任拆分，这点与 managed-host 不同。只有池镜像烘焙了 Chromium 并
  设置 `PLAYWRIGHT_BROWSERS_PATH`，因此机群渲染可能要在同样的两遍渲染之外，额外
  付池所跳过的浏览器下载。当时的两条自托管分支使用 90、托管保持 45。后续捕获预算调整仅将自托管提高到 120，托管仍为 45。首轮机群运行的数据按当时的 90 分钟口径衡量（实测见下）。
- capture 继承机群的工作区复用，因此采用标准的 checkout 前两步并登记进
  checkout 矩阵。新增该行暴露了共享守卫的一个缺口：它只钉住 heal 步骤的
  **名字**、没钉它的 `if`，因此一个门控在 `github-hosted` 上的 heal——在它为之
  存在的机群上永不执行——能让每一行都保持绿色。守卫现在也钉住门控，这同时覆盖
  managed 与 tui-parity 各行。
- `RUNNER_TEMP` 同样跨 job 存活，而两遍渲染都写在它下面的**固定**路径
  （`web-shell-visuals/`、`web-shell-before/`）。修复 `$GITHUB_WORKSPACE` 覆盖不到
  它们。若不清理，落到上一轮 capture 用过的 runner 上的这次 capture，会把本 head
  与那一轮的基线做 diff，并把那一轮的截图、GIF 与录屏当作本 PR 的预览上传：after
  步是 `continue-on-error`，before 步在 merge-base 解析或 base checkout/install
  失败时被跳过，而 compose 步没有 `if:`，因此下游没有任何一环会拒绝继承来的产物
  集。这条泳道现在在两遍渲染之前无条件清理这两个目录——`serve-ab.yml` 早已因同样
  理由采用同一形状。改动前它跑的两条分支都没有这种暴露面（全新容器、全新虚拟机），
  这正是此前不存在清理步的原因。路由套件从 capture 自己的
  `WEB_SHELL_VISUALS_OUTPUT_DIR` 推导目录集合，而不是写死一对名字，因此改名或新增
  产物目录都逃不过这条清理。

字体度量仍未验收，与此前完全一致——本次路由既没有修好它，也没有让它更糟。池自身
的宿主机同样是 ARM64，所以 aarch64 渲染对这条泳道并不新鲜；常驻机群的 runner
也同时声明 `X64` 与 `ARM64`（杭州 ecs.g8y 宿主机是 aarch64），因此按 `x64` 标签
调度在那里同样会落到 aarch64。机群并非没有字体——
`install-qwen-font-baseline.sh` 会预置 DejaVu，ci.yml 也在运行时校验它——但无论
是它还是这条泳道尽力而为的 apt 步骤，都不构成与托管渲染的逐像素一致，而 apt
步骤仍可能退化成回退字体、任务保持绿色。

首轮机群实测——run 46266832914、job 141358577155，落在 `ecs-qwen-hz9-17`，正是
本次改动在自己身上触发的那一轮：从 run 创建到拿到 runner 用 4 秒，而 11-24 以来
每一轮都是无界排队。`Install Playwright Chromium` 只花 9 秒，因为该 runner 的
`~/.cache/ms-playwright` 已经是热的：机群没有烘焙 Chromium，其 provisioning 也
没有任何地方设置 `PLAYWRIGHT_BROWSERS_PATH`，因此该步走 `else` 分支，
`playwright install --with-deps chromium` 发现所需文件均已在位。所以那次下载只在
所需 revision 缺失时才付——从未渲染过的 runner，或 Playwright 版本升级后的任何
runner——而不是每次机群 capture 都要付。head 安装 17m34s、after
渲染 13m34s、base 安装 15m20s、base 渲染 12m28s：整个任务以 `success` 结束，耗时
61m31s（13:19:26Z–14:20:57Z），是这条泳道自 2026-11-24 以来第一次完整 capture。
这远超托管的 45 分钟上限，因此按信任拆分上限会把这一轮本身取消掉；当时的 90 分钟上限在这个实测形态下还留有 28m29s
余量；这是历史测量，并不表示后来仍将捕获上限固定为 90。

## 捕获时限更新（2026-12-01）

本次将视觉捕获的两条自托管分支的时限从 90 提升到 120 分钟。上游仓库
（`QwenLM/qwen-code`）的 maintainer kill-switch 托管回退仍为 45 分钟。
Managed Host 的独立上限、runner 选择、凭据和失败判定均不变。此前的数值
——原 90 分钟策略和首轮 61m31s 机群运行——是历史实测，不是被重写成的
当前预算。

#18703 的两次 [run 46587695887](https://github.com/QwenLM/qwen-code/actions/runs/46587695887)
尝试都完成了 head 捕获和 base 安装，随后在 base 捕获中撞上旧的 90 分钟
上限而被取消。提高且仍有界的时限，是让真实的两阶段测量能完成，而不是
重复同一个取消；验收仍包括对比与发布，不能把真实捕获失败隐藏掉。这也
不能保证未来所有负载都必然在 120 分钟内完成。CI 预算命令把表达式形式
的时限计为无固定上限，因此 `PR-stage CI budget holds` 并不能验证这里的
具体数值；路由回归测试和真实 workflow 运行才提供相关证据。

上述 45 分钟回退，特指上游仓库的 maintainer kill-switch 路径，并不是
外部副本通用的 hosted 回退。捕获 job 以
`if: github.repository == 'QwenLM/qwen-code'` 为边界，因此其他仓库直接运行
该 workflow 副本时会跳过该 job，而不是选择 `ubuntu-latest` 并获得 120
分钟。这个 job 级仓库 guard，而不是一种实际运行中的 fork 变量不对称，才是
这里需要保留的兼容边界。时限表达式自身没有仓库判断，因此该 guard 承担
了阻止其他仓库选择宽松上限的作用；本次不改变它。未来若放宽仓库准入，必须
重新核对 runner 和时限的配对，不能沿用先前的说法。上游两条自托管分支均为
120 分钟，只有上游 maintainer kill-switch 路径落到 hosted 45 分钟。

另有一个已有会话列表场景沿用了过时的历史契约：当前 base 已渲染触控
Action Sheet 和非 inline Pin 的布局，不再是旧的 inline/menu 断言。
staging 仅在 base 已具有匹配的布局契约，且本 PR 除 e2e、捕获 recipe、
其元测试和配套 runner 设计说明、README 之外没有生产或
运行时差异，包括 Web Shell 包外的别名渲染依赖，才把这项修正同步到 base；
否则仍保留原始 before
场景。联动 e2e 输入在任何注入之前校验：除移动场景的单点修正（可随新增 exec 场景一同出现）外，其余多文件变化只能新增受支持场景/helper 路径下的文件。修改过的或未知的 e2e 依赖不会把 head 场景注入不匹配的旧 helper 中，即使该场景在 base 中缺失，也会保留原始 base 文件。兼容回填的目标仍限于这一个移动场景；上游新增的 exec-tool-code-view.spec.ts 仅在 base 缺失时注入，配合当前 main 的 before-capture。兼容判断只接受该移动场景的单点修正，或它与这个新增场景的组合，其它 e2e 联动 helper 变更仍保留 base 文件。head 删除该移动场景时仍保留 base 中的历史场景。
这是经过 80 个使用独立浅克隆 base 的 Linux 用例验证的定向兼容修正，
不是全局覆盖历史场景，也没有删除布局或交互断言。这些用例还验证了每项
capture recipe 排除规则都实际承重，并以“新宽度加旧 inline Pin”的混合夹具
独立检查该布局判定。同时验证 spec 与依赖 helper 的完整注入（含 `sessionListDensityFixture.ts` 已存在时同时新增 `mobile-session-list.spec.ts` 与 `exec-tool-code-view.spec.ts` 的双新增组合）和临时文件清理。额外场景覆盖等价紧凑 CSS（含同一单行 coarse 块内的多条规则及无前导空白的 `}@media`）、历史过渡基线的 `@media (hover: none) and (pointer: coarse)`（两种特征顺序）及裸 `@media (hover: none)` 拒收、coarse 内非 85% 覆盖与 coarse 后根级覆盖、指向 `.sidebar` 的单行/多行分组选择器、侧栏规则内嵌 `@media`、严格的 inline-action 精确数组字面量与唯一匹配校验、未知布局的显式安全跳过（涵盖保留基线与新增注入两种形态）、悬空软链目标拒绝、合法成组 helper 注入，以及 e2e 与剩余 runtime 比较失败。
目录或悬空软链等不适用的注入目标只发出一次告警并停止该组操作，不继续后续回填；既有目录内容与悬空软链本身不被删除或覆盖，本轮新增文件与暂存文件均会清理。

before 捕获分别读取 staging 上报的布局与菜单能力签名。宽度证据只来自识别到的 `.sidebar` 或 `.sidebar.mobileOpen` 的直接 `width`/`min-width` 声明，并在单遍源码顺序扫描中统一判定（`!important` 与逻辑属性 `inline-size`/`min-inline-size` 一律 fail-closed 为 `unknown`）。条件式当前宽度仅取自根层级纯 `@media(pointer:coarse)` 块或历史过渡期根层级 `@media(hover:none)and(pointer:coarse)`（两种特征顺序均可），合法的单行或多行形式都可识别，同一紧凑行内的多条规则也会分别解析；裸 `@media(hover:none)` 仍保持 `unknown`。已识别 coarse 块中若声明非 85% 宽度，或在 coarse 85% 块之后出现根级侧栏宽度声明，均 fail-closed 为 `unknown`；其他 selector 或属性中的相同数值不会单独充当布局证据。根级选择器上确认的 70% 或 85% 宽度不会因为样式表其它位置存在无关 media 规则而被隐藏，而根级同时出现 70% 与 85% 仍保持 `unknown`。主选择器指向 `.sidebar` 的单行/多行选择器列表或其他未支持选择器形态、目标选择器处在未知嵌套查询或条件中，以及侧栏规则内嵌 `@media` 块，均使布局保持 unknown；指向 `.sidebar` 后代子元素的规则既不提供也不伪造侧栏宽度。额外的视口或媒体约束、`@supports`、`@container`、`@layer`、pointer 嵌套，以及无法明确的宽度和 inline action 组合（含缺失或重复的 `DEFAULT_INLINE_ACTION_ITEMS:` 匹配、缺少 `=` 或非数组字面量初始化），同样保持 unknown。确认的当前布局在没有 inline Pin 时保留 85% 与 Action Sheet 检查；确认的历史 70% 加 inline Pin 布局保留旧版宽度和 inline Pin 检查。桌面会话标题宽度断言在 current 和 after 布局上仍保持 `>120`，仅在确认的 `LEGACY_BASE_LAYOUT` 捕获上采用显式的 `>100` 兼容下限（对应带 inline Pin 的历史基线 `39f15664e3a`，其实测桌面标题宽度为 108px）。注释和引号内容不会作为布局声明。当前宽度遇到不确定的 Pin 状态，或者布局无法识别时，一律上报 `unknown`，而不是把它猜成 legacy。具有明确当前布局但未接入触控 Action Sheet 的 base 保留 legacy menu 及当前宽度。

before 命令仅在 `baseIncludeSessionList=1` 时选择移动会话场景：布局必须明确为 `0` 或 `1`，对应场景也必须是已暂存的普通文件。当前布局下，最终暂存的 spec 必须确实声明支持 base 布局能力协议；仅把不支持该协议的版本复制过来并不足够。若降级保留了不支持该协议的旧 spec，仅跳过该场景的 before 捕获，而不运行它不兼容的断言。unknown 或缺少输出只排除这一个 before 场景，包括 base 已带旧 spec 的情况；其它 before 场景和全部 after 捕获继续。选择在 staging 完成后计算，兼容的新增场景能被选中，缺失或已回滚的场景则不会执行。这样即使 base 仍是旧 spec，也不依赖新 spec 内部的跳过守卫先运行。

新增场景/helper 先复制到同级临时文件，再开始改名。任一必需复制、改名失败或目标形态异常时，该组只回滚本轮新增文件并清理临时文件，不删除既有 base 文件或目录内容；此后不尝试 compatible backport，避免形成新的不完整文件集合。仍可兼容的单场景回填独立保留原子的同级替换。目录目标给出一项告警，不重复尝试这次已知失败的替换。fetch、比较或复制失败均保留 warning，staging 按 best-effort 继续，已生成的 after 预览不被丢弃。

staging helper 从 head 检出执行，而不是从旧 base 检出执行，因此历史
base 无需包含该 helper。

base 是独立的浅检出，不与 head 共享对象库。因此比较前会在 base 本地获取
PR head 的对象，不能把对象缺失误认为没有产品差异。在注入或覆盖移动场景之前还要验证整体 runtime 是否兼容；存在真实生产/runtime 差异时，缺失的场景必须继续缺失，不能先注入再选择。回归夹具同样使用完整的
head 仓库和从其创建的独立浅克隆 base，而不是依赖共享对象的 worktree。

## 依据

- [GitHub ephemeral runner 语义与清理责任](https://docs.github.com/en/actions/reference/runners/self-hosted-runners#ephemeral-runners-for-autoscaling)
- [GitHub 仓库级 JIT API](https://docs.github.com/en/rest/actions/self-hosted-runners#create-configuration-for-a-just-in-time-runner-for-a-repository)
- [Docker 的 daemon 与内核安全边界](https://docs.docker.com/engine/security/)

本设计采用的事实已在本次讨论中核对官方文档；部署时再次确认实际 runner
版本、GitHub 账户能力、API 权限和 ECS 网络配置。
