# main 分支 macOS CI 夜间调度

[English](2026-12-21-overnight-platform-ci.md) | [简体中文](2026-12-21-overnight-platform-ci.zh-CN.md)

## 策略与时段

[#15783](https://github.com/QwenLM/qwen-code/issues/15783) 将重复运行的常规平台验证改为对 `main` 的夜间快照验证。保留符合条件的 PR、符合条件的 Managed Agent 审批及推送的即时 Linux 验证，包括 E2E 针对每个 main 推送 SHA 的独立运行。Managed Agent 审批的 full 层仅在 Linux 上运行，但仍执行完整 Linux 套件，包括独立的 Linux 集成作业。保留检查名称，同一 PR 的同一审批层仍可按 head 复用；其结果不作为跨平台验证的证据。Java 可复用工作流的 full 层仍默认覆盖所有平台，包括发布调用、手动运行和定时运行。Java 和 worktree smoke 的 Windows 检查采用同样的调度策略。Live Host 的未签名应用打包依赖 macOS，完整保留现有构建和断言，不新增 Linux 替代检查。发布工作流不变。特别是，修改 Live Host 本身或其发布工作流的 PR 仍可能因路径过滤触发 macOS 发布演练；它验证的是发布流程，而非常规 Live Host CI。

| Asia/Shanghai | 工作流                             | 该时段的原生 runner 分配 |
| ------------- | ---------------------------------- | ------------------------ |
| 00:00         | Desktop Checks（不变）             | 现有打包矩阵             |
| 00:29         | pnpm Worktree Smoke                | 1 个 macOS，1 个 Windows |
| 01:43         | Qwen Live Host CI                  | 1 个 macOS               |
| 02:23         | E2E Tests                          | 2 个 macOS 分片          |
| 03:17         | Qwen Code CI 和 tui-parity（不变） | 现有原生作业             |
| 03:47         | SDK Java（不变）                   | 1 个 macOS，1 个 Windows |
| 06:13         | Nightly Platform Health            | 仅 Linux 监测            |

每个新增的原生时段单次运行最多安排两个 Mac 作业。这只错开请求时间；runner 排队或前一作业耗时较长时，工作流仍可能重叠。各触发类型使用独立并发组，运行记录的 `head_sha` 精确标识实际验证的提交。紧急验证可通过 Actions 对指定分支或标签使用 `workflow_dispatch`（如需验证某个提交，选择指向该提交的 ref 并核对运行的 SHA）。作业不会占用 runner 等待夜间时段，也不会在夜间自动补跑白天积压的作业。

## 失败可见性与上线验收

Live Host 和 worktree smoke 的完成事件接入现有 main CI 失败报告与恢复流程。Linux-only 推送成功不能关闭涉及未运行的原生作业的失败。独立的健康检查在夜间窗口查找每条 main 定时运行；若某条未出现或 API 无法查询，会在 Actions 中显式失败。排队的运行代表已调度，不代表执行通过。健康检查本身也依赖 GitHub 尽力而为的 cron；整个调度器不可用时，定时工作流不能保证发出告警，因此上线期间还应确认健康检查自身已运行。

合并后，按 Asia/Shanghai 日期连续观察七天。逐条记录计划与实际运行、准确 SHA、作业状态与平台、已执行的测试步骤、runner 分钟数、排队时长、失败以及漏跑情况。仅统计已分配且具备相应时间戳的作业；跳过、未分配和漏跑单独记录。确认定时失败会创建或更新现有失败 issue，且后续绿色运行只关闭其实际覆盖的失败作业。检查普通 PR、审批和 main 推送是否保留 Linux 覆盖且不分配已迁移的 macOS runner，并对指定 ref 验证手动和发布覆盖。不要根据历史截图推断排队收益，也不要在观察和托管验证完成前关闭跟踪 issue。
