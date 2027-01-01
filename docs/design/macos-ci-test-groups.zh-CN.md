# 在有界任务内完成 macOS 全量 CI

[English](./macos-ci-test-groups.md)

## 问题

工作流 40885875352 的 macOS Node 任务两次超过 60 分钟限制。第二次安装约耗时 13 分钟，测试一直推进到被取消。CLI 套件尚未结束，后续 workspace 和脚本套件没有执行。另有一项 hook 超时；分组不代表这个独立问题已修复。

## 决策

保留 60 分钟限制和全部原有断言。CLI 使用三个 Vitest 分片，core 使用两个，其余 workspace 套件合为一组，standalone/runtime 与根目录脚本测试合为一组。关闭矩阵 fail-fast，避免一个分组失败取消其他组。原有 portable process smoke 在脚本组执行一次。

其余 workspace 组从 npm 的 workspace 元数据中读取全部已声明的 `test:ci`，只排除 CLI 和 core。因此新增 workspace 测试会自动纳入。大套件按路径选择 workspace，避免将 CLI 与同名根包混淆。各组均不使用测试过滤、`--if-present` 或 `--passWithNoTests`。

## 失败处理

保留原检查名 `Test (macos-latest, Node 22.x)` 作为汇总检查。只有整个矩阵成功才通过；失败、跳过或取消都不能产生绿色汇总。脚本组执行 standalone 和 helper 两套测试，并保留任一失败。workspace 发现失败或其余分组为空时直接失败。

将新增的五分钟汇总任务计入工作流预算（九个任务定义，声明的超时合计 305 分钟）。该预算统计任务定义，不展开矩阵；每个 macOS 执行组仍保留原有的 60 分钟上限。

## 验证与限制

CI 契约检查约束完整分片、自动纳入新 workspace、失败传递和汇总结果。未运行本地测试或构建。需要完整工作流证明所有分组在原有限制内结束；此前的 hook 超时若再次出现，仍须继续排查。七次安装会增加 runner 总耗时，以重复准备换取完整执行和独立失败报告。原有触发条件、权限和 checkout 规则保持不变。

首次完整分组执行暴露了此前在 macOS 尚未执行到的工作流夹具问题。保留断言，使被测 shell 路径兼容系统 Bash 3.2：读取失败任务 ID 时不依赖 `mapfile`，在 `nounset` 下安全遍历空的 issue 家族数组，并在 OSS 凭据缺失时明确退出。issue 路由状态断言同时输出 shell stderr。这些修改仍需远程验证；不能据此声称其余 CLI 和 Windows 失败已解决。

## 2026-12-29 更新：macOS 与 Windows 使用相同分组

### 问题

Windows 任务仍在单个任务中运行全部测试，已经无法跑完：2026-12-25 至 12-28 每晚的 nightly 都在 120 分钟限制处被取消。在运行 52367219499 中，core 用了 37 分钟，serve 运行 61 分钟后只完成一半。Web Shell、各 channel 包、脚本测试、安装程序测试和 Hosted 进程套件都没有开始。CLI 的 `test:ci` 带有 `--bail=1`，遇到第一个失败就停止，因此 1,215 个文件只运行了 61 个。

macOS 也接近同样的状态。在同样的几晚中，其余 workspace 分组在 60 分钟处被取消，因为仅 Web Shell 在那里就需要 30 分钟以上。在该次运行中，最慢的 CLI 分组（同时运行 serve）用了 58 分钟，而出现失败的 CLI 分片在 405 个文件中只运行了 125 个就停止。

### 决策

两个平台通过同一个脚本运行相同的分组：CLI 两个分片，serve 三个，core 两个，Web Shell 两个，其余 workspace 一组，脚本一组。这取代了上文的 macOS 分组列表。每个分组仍保留 60 分钟限制。按该次运行（目前最慢的一次）的速度估算，最长的分组连同准备时间在 macOS 上应不超过 50 分钟，在 Windows 上应不超过 40 分钟。

CLI 分组运行该包的 `test` 脚本，即不带 bail 的 `test:ci`。Linux CI 和发布流程仍使用 `test:ci`，因此[它们的失败策略](./hosted-harness-settle-budget.zh-CN.md)不变。

`Test (windows-latest, Node 22.x)` 改为汇总检查，规则与 macOS 的汇总检查相同。

### Windows 上的失败

Windows 套件仍有已知失败，因此套件失败时与之前一样只留下警告。Windows 分组在准备步骤失败或达到时间限制时失败。脚本分组在安装程序测试或 Hosted 进程套件失败时也会失败。某个套件在 Windows 上全部通过后，可以把它的警告改为失败。

在 Windows runner 上，serve 使用与 macOS 相同的 60 秒测试和 hook 超时上限。在最慢的一次运行中，有三个测试超时，而它们在其他夜晚都能通过。

### 成本

Windows 的安装和构建次数从一次变为十一次，macOS 从七次变为十一次。工作流预算中展开后的任务数从 25 增加到 40。两个平台的任务只在 nightly、合并队列或手动触发时运行。
