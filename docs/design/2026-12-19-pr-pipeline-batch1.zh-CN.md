# 大批量 PR 维护流水线设计文档（第一批：S1–S3）

[English](2026-12-19-pr-pipeline-batch1.md) | [简体中文](2026-12-19-pr-pipeline-batch1.zh-CN.md)

**状态：** 已实现（本地集成验证中，待授权发布）
**日期：** 2026-12-19

## 问题背景

在 `qwen serve`（Daemon + Web Shell）中高频并行推进数十个 PR 时，日常工作呈现高度重复的流水线形态：找出冲突、CI 报错、沙箱验证报错和待处理评论，切换到高性价比便宜模型（如多渠道 `deepseek-v4.1-flash`）反复修复，待其达到 `APPROVED` 且绿灯后合并。

对本机 4170 Daemon 近 48 小时运行数据的实测（`qwen-code` 与 `qwen-code-x1` 共 478 个活跃会话、125 个独立 PR）暴露出 5 类核心断点：

1. **缺少修复模型池与多渠道故障转移**：仅 `serve.autofixPr.audit` 支持 `modelServiceId` 与 `fallbackModelServiceIds`，而真正承接大部分轮次的修复入口（`AutofixCentralDriver`、`/autofix-pr/start`、Inbox `dispatch_playbook`）既没有独立便宜模型池，也没有同族多渠道冷却容灾与连续失败自动升档机制。
2. **沙箱验证失败在 PR 分诊与自动化链路中失明**：`prAttention.ts` 虽已算出 `hasFailingVerification`，但 `pr-watch-evaluator.ts`、`pr-watch-observation.ts`、`pr-suggestions.ts`、`watch-fleet-model.ts` 和 `github-prs-filter-model.ts` 均未将其作为一等阻塞或触发修复的事件处理。
3. **Watch Fleet `Ready to Merge` 桶缺少就地合并与批量合并**：后端已具备工作区级 `/merge` 与 `/auto-merge` 接口，但 Watch Fleet 仅展示状态标签，用户仍需逐条点进单会话或详情页合并。
4. **长循环修复上下文滚雪球**：`autofixPr.autoCompressContextRatio` 仅向模型发文本建议，未在轮次边界自动检查并触发静默压缩。
5. **PR 自动化中央调度配置藏在 JSON 中**：`serve.autofixPr` 与 `autofixPr` 缺少 Web Shell 设置页的操作员级可视化配置卡片。

## 目标与范围边界

### 本批范围（第一批：S1–S3）

- **S1 — PR 修复模型池与按角色路由**：新增 `serve.autofixPr.repair`（`modelServiceId`、最多 8 个 `fallbackModelServiceIds`、`escalationModelServiceId`、`escalateAfterConsecutiveFailures`、`cooldownMs`）、有状态路由器 `PrRepairModelRouter`，并接入 `AutofixCentralDriver`、`/autofix-pr/start` 和 Inbox Copilot `dispatch_playbook`。
- **S2 — 验证失败一等信号与 Watch Fleet 批量合并**：将当前 head 的 `verification` 失败信号贯通 `pr-watch-evaluator.ts`、`pr-watch-observation.ts`、`pr-watch-store.ts`、`pr-watch-drain.ts`、`pr-suggestions.ts`、`watch-fleet-model.ts`、`AutofixPrFleetBar.tsx` 与 `github-prs-filter-model.ts`；在 Watch Fleet 的 `Ready to Merge` 桶复用工作区级合并接口实现单行与串行批量 Merge / Auto-Merge。
- **S3 — 轮次边界自动预压缩与 Autofix PR 设置卡片**：新增 `autofixPr.autoCompressBeforeRound`，实现有界 fail-open 预压缩守卫 `autofix-round-precompress.ts` 并接入 `AutofixCentralDriver`；在 `workspace-settings.ts` 补齐操作员级校验与 workspace 拒写；在 Web Shell 设置页新增 `AutofixPrSettingsCard.tsx`。

### 非本批范围（留待第二批）

- Session Overview 按 PR 阻塞类型筛选与批量派发修复指令。
- Event Inbox `pr_merged_cleanup` 自动归档与 Inbox Copilot 三段式剧本预设。
- 基于碰撞组的合并排序与合后级联重基调度。

## 架构设计

### 1. PR 修复模型池与自动升档（S1）

- **配置模型（`serve.autofixPr.repair`，仅操作员作用域生效）**：
  - `modelServiceId`：PR 修复主模型（为空时不主动切模，兼容既有行为）。
  - `fallbackModelServiceIds`：最多 8 个有序故障转移渠道，用于同族多渠道抗 403/429/5xx/未注册。
  - `escalationModelServiceId` 与 `escalateAfterConsecutiveFailures`（`1..10`，默认 `2`）：同一 PR 连续修复失败达到阈值时自动将升档强模型置于候选首位，修复成功后清零计数。
  - `cooldownMs`（`5_000..3_600_000`，默认 `120_000`）：失败渠道进入冷却窗口，后续轮次优先跳过；若全部渠道均在冷却中则按最早过期顺序 fail-open 尝试，不永久锁死。
- **瞬态会话切模**：全部通过 `applySessionModelTransient`（`persistDefault: false`）执行，不污染工作区默认编码模型。
- **三条接入入口**：
  - `AutofixCentralDriver.executeBoundedRound` 在修复轮发 prompt 前应用修复模型池（显式排除 `merged` 通知和只读审计子会话），并在轮次结束后回写每 PR 成功/失败结果。
  - `POST .../autofix-pr/start` 支持可选 `modelServiceId`（最长 256 字符、禁控制字符），在 OS pidfile 锁外通过 `switchingPrKeys` 串行切模后再进入短临界区准入。
  - `POST /daemon/inbox/agent/execute`（`dispatch_playbook`）支持可选 `modelServiceId` 或回退默认修复池；切模失败按条目 fail-closed 报错，防止静默误用昂贵模型。

### 2. 验证失败一等信号与 Watch Fleet 批量合并（S2）

- **后端观测与防重**：
  - `pr-watch-evaluator.ts` 跟踪 `evalState.verification`（大小写无关 7–64 位 hex 前缀匹配当前 head），当前 head 验证转为失败时仅产出一次 `{ kind: 'verification-failed', headSha, summary? }`。
  - `pr-watch-store.ts`（`parseEvalState`）校验并持久化 `evalState.verification`，确保防重状态跨 Daemon 重启不丢失。
  - `pr-watch-observation.ts` 向 `evaluatePrWatch` 传入 `observation.verification`，并将 `verification-failed` 映射为带独立键 `verification:<headSha>` 的 `ci_failure` 过渡，直接复用现有 `AutofixCentralDriver` 与 `pr-watch-drain.ts` 调度链路。
- **Web Shell 全链路展示与筛选**：
  - `watch-fleet-model.ts` 将当前 head 验证失败归入 `needs_human`，并在验证失败/运行中/无法判定/未完成时保守阻塞 `ready_to_merge`；`AutofixPrFleetBar.tsx` 渲染验证失败徽章。
  - `pr-suggestions.ts` 与 `pr-messages.ts` 新增 `verification` 修复建议芯片，并将其计入多阻塞 `all` / `deep` 建议。
  - `github-prs-filter-model.ts` 扩展 `isPrNeedsAttention`（补齐冲突、未解决评审线程、验证失败），并新增 `ready_to_merge` 快速筛选器。
- **Watch Fleet 单行与串行批量合并**：
  - `watch-fleet-batch-merge.ts` 严格过滤 `bucket === 'ready_to_merge'` 且具备 `workspaceCwd` + `prNumber` 的条目；串行执行时每条先调用 `getWorkspaceGitHubPrMergeInfo` 复核 `headSha`、`mergeable` 与 `mergeStateStatus`（遇 `draft`/`unknown`/`dirty`/`blocked` 均 fail-closed），再执行 `mergeWorkspaceGitHubPr` 或按勾选回退 `enableWorkspaceGitHubPrAutoMerge`（带 `mergeMethod`），单条失败不中断其余条目并支持重试失败项。
  - `WatchFleetBatchMergeDialog.tsx` 要求人工显式二次确认，合并完成后刷新 Watch Fleet 列表。

### 3. 轮次边界自动预压缩与设置可视化（S3）

- **自动预压缩守卫（`autofix-round-precompress.ts`）**：
  - 新增热生效开关 `autofixPr.autoCompressBeforeRound`（默认 `false`），与已有 `autofixPr.autoCompressContextRatio`（`0.2..0.95`，默认 `0.65`）配合。
  - `createCentralDriverPrecompressHook` 每次轮次前热读操作员用户配置，在开关关闭、会话忙碌、低于阈值或处于冷却期（默认 `300_000 ms`，有界 Map 防内存增长）时安全跳过；达标时读取 `bridge.getSessionContextUsageStatus` 并派发 `/compress` 等待收敛，带超时与严格 fail-open，绝不阻断后续修复轮。
- **设置持久化与 Web Shell 卡片**：
  - `workspace-settings.ts` 放开操作员（`user` 作用域）读写 `serve.autofixPr` 与 `autofixPr.*`，对数值范围、控制字符和原型污染键做严格校验，同时对 `workspace` 作用域写入显式拒绝（`workspace_restricted_setting`），防止不受信任仓库劫持模型路由或自动化指令。
  - `AutofixPrSettingsCard.tsx` 挂载于 Settings → Daemon，集中提供中央调度、修复/审计模型池（含 `max` 推理强度）、合后自动收尾、三段式指令一键预设和预压缩开关；切换到 workspace 作用域时自动置只读并引导切回 User 设置。

## 关键设计决策与权衡

1. **在 `pr-watch-observation.ts` 中将 `verification-failed` 映射为独立 key 的 `ci_failure` 过渡**：可直接复用既有订阅策略、中央驱动自动修复与修后严审闭环，避免引入破坏性事件枚举漂移。
2. **修复切模 fail-closed，轮次预压缩 fail-open**：切便宜模型失败时宁可延后也不静默烧贵模型；预压缩超时或瞬时报错时绝不拖垮本轮 PR 修复。
3. **复用既有工作区级 GitHub PR 合并路由**：不重复造后端合并接口，完整继承既有信任边界与运行时隔离语义。

## 约束与风险

- **文件体积棘轮**：所有既有大文件（`AutofixPrWatchesDialog.tsx`、`SettingsMessage.tsx`、`workspace-settings.ts`、`pr-watch-deps.ts`、`autofix-central-driver.ts`）均将核心逻辑抽离至新建模块，严格满足 `scripts/ts-file-size-ratchet.mjs` 约束。
- **操作员安全边界**：全部 `serve.autofixPr.*` 与 `autofixPr.*` 键均为操作员级配置，仓库内 `.qwen/settings.json` 无法覆盖。
- **重启与热生效边界**：`serve.autofixPr.*` 改动需重启 Daemon（UI 明确标注）；`autofixPr.*` 轮次策略（含 `autoCompressBeforeRound` 与 `autoCompressContextRatio`）下一轮直接热生效。

## 验证计划与验收标准

1. 整仓 `npm run build` 与 `npm run typecheck` 零报错通过。
2. S1、S2、S3 及跨片联调全部单元测试通过（覆盖 `packages/cli`、`packages/web-shell`、`packages/sdk-typescript`），含 `i18n` 一致性与 `raw-px-font-size-ratchet`。
3. `node scripts/ts-file-size-ratchet.mjs --base d023b9507b74f2c6d50252d6e5949d99c942c23d` 全部改动生产文件通过。
4. 在打包后的 Web Shell 产物上使用无头 Chromium（桌面 `1280x720` 与手机 `390x844`）目视验收 `WatchFleetBatchMergeDialog`、验证失败徽章与 `AutofixPrSettingsCard`（User 可编辑 vs Workspace 只读守卫）。
