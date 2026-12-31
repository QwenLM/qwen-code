# Managed PR Worker 启动

[English](2026-12-30-managed-pr-worker-startup.md) | [简体中文](2026-12-30-managed-pr-worker-startup.zh-CN.md)

## 问题与决策

由于 `managed-workspace-github.ts` 的两处静态导入，新建的 GitHub Worker 过去会在首次 Git 探测前加载 HTTP PR 路由图和 PR 监控观测图：一处是从 `routes/workspace-github-prs.ts` 导入的 `sanitizeGitHubPrErrorMessage`，另一处是从 `server/pr-watch-gh-hosts.ts` 导入的 `isAllowedPrSelectorHost`。使用令牌的 `preview` 和 `listVerified` 并不使用这两组图。特别是 `pr-watch-gh-hosts.ts` 只为 `normalizeWatchHost` 导入了 3,600 行的 `pr-watch-observation.ts`，后者拉入数千个无关模块。

本 PR 较早一版曾用动态 `await import()` 推迟这两处导入。这降低了 Worker 启动耗时，但把 Vite 的冷模块转换移进了测试脱敏和本地 gh 主机选择的单元测试体内，导致 5 个测试超过默认 15 秒上限，并使 `scrubError` 变成异步。

改为将纯错误消息脱敏函数移入 `server/github-pr-error-message.ts`，将一行的 `normalizeWatchHost` 移入 `server/pr-watch-host.ts`（由 `pr-watch-observation.ts` 重新导出）。`pr-watch-gh-hosts.ts` 改从小型叶子模块导入 `normalizeWatchHost`，`workspace-github-prs.ts` 重新导出 `sanitizeGitHubPrErrorMessage`，因此现有路由导入不变。`managed-workspace-github.ts` 静态导入这些轻量辅助模块，`scrubError` 保持同步。

## 约束与验证

保留原有主机检查和错误脱敏，包括列表、文件和批量刷新错误。覆盖预览、列表、文件、刷新和 resolve 的回归测试在静态或动态加载 HTTP 路由或 `pr-watch-observation` 时失败；脱敏测试覆盖列表、文件和批量错误上的 token、工作区、二进制及绝对路径擦除。不改变授权、身份探测、查询、分页、CI、超时或缓存。在原有超时配置下运行相关测试套件，并在相同模拟 gh 延迟下对照基线包比较冷读与手动刷新。仅在两个端点中位延迟都下降且结果与进程数不变时接受。

## 验证状态

12 个文件的 398 项测试在原有超时配置下通过。默认超时为 15 秒，`managed/ssh-worktree.test.ts` 中有两项测试原本就使用 60 秒超时。本次改动未新增超时设置。

GitHub Worker chunk 的静态依赖闭包从 546 个文件（约 10.44 MB）降到 30 个文件（约 1.05 MB）。对照基线 `4d23c38715` 的回环 HTTP A/B（基线 n=16，head n=3、实测于 `9994304c`，模拟 gh 800 ms）：预览冷读 1597/1773 → 1116/1202 ms，预览刷新 1591/1777 → 1122/1155 ms，列表冷读 1588/1750 → 1125/1160 ms，列表刷新 1588/1714 → 1121/1159 ms（中位数/最近秩最大值）；主 Worker 到首次 Git 探测 575–585 → 110–114 ms，结果与 Worker/Git/gh 进程数不变。已在本地运行根 `npm run build` 与 `npm run typecheck`：根构建失败于 Harness 的用量类型测试错误，根类型检查报告 `serve` 之外的陈旧或缺失声明；以 PR 干净树上的 CI 为准。此处未测公网 GitHub 延迟、并发负载或 UI 渲染耗时。
