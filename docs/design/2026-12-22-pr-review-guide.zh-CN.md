# 按需 AI PR 评审导览（Review Guide）

[English Version](./2026-12-22-pr-review-guide.md)

状态：已在本地分支 `feat/pr-panel-review-guide` 完成实现。

## 背景与动机

Web Shell 已具备右侧栏 PR 面板（`PrPanelView`，基于 `workspace_github_pr_decision`、`workspace_github_pr_actions` 与 `workspace_github_pr_discussion`），支持桌面停靠分栏与手机抽屉内查看 PR 元数据、CI 状态、完整讨论与扁平文件清单。

但面对中大型 PR——尤其在手机端窄屏环境下——从扁平文件清单开始评审依然效率偏低：评审者需要自己拼出阅读顺序、定位高风险决策点，并手动跳过锁文件、快照和生成产物。

按需触发的 **Review Guide（AI 导览式评审）** 将 PR 整理为按阅读顺序组织的若干评审站，同时严守 token 成本、工作区隔离与 GitHub API 配额纪律。

## 目标

1. **结构化导览 Schema 与确定性校验归一化（`packages/core`）**：
   - 定义精简清晰的导览结构：`headSha`、`baseSha?`、`generatedAt`、`model?`、`summary`、按阅读顺序排列的 `stops`（含 `id`、`title`、`summary`、`files`、`changes`、可选 `lookClosely` 风险/决策标注、可选 `questions`）、`mechanicalFiles`、`totalFiles` 与 `filesTruncated?`。
   - 确定性识别机械改动文件（锁文件、快照、生成/压缩产物、零行差纯重命名）并自动折叠出主导览。
   - 对模型输出实施严格归一化与边界裁剪：去重、过滤幻觉路径、用 GitHub 权威数据回填文件状态与增删行数，并**兜底 100% 变更文件覆盖**（模型漏掉的任何真实变更文件都会自动补齐，绝不静默丢文件）。
2. **Daemon 工作区级生成、单飞去重与按 `headSha` 持久化缓存（`packages/serve/src`）**：
   - 直接复用本仓现有工作区无状态生成通道（`runtime.bridge.generateWorkspaceContent`），严格控制 Prompt UTF-8 字节预算（`<= 28,000` 字节，稳低于 `GENERATION_MAX_PROMPT_BYTES = 32 KiB`）；复用现有 GitHub CLI 辅助函数（`resolveWorkspacePullRequestUrl`、`ghHostDispatch`、`runGhRaw`）拉取有界 PR 元数据与分页补丁（最多 3 页 / 300 文件，单文件补丁截断，严禁在无界内存中缓存全量 diff）。
   - 同一 `(workspaceId, host, repo, prNumber, headSha)` 的并发 `POST` 请求通过引用计数**单飞合并**（in-flight dedup）。
   - 按 `(workspaceId, host, repo, prNumber)` 将导览结果持久化至 `<runtime.sessionRuntimeBaseDir>/serve/pr-review-guides/`（目录权限 `0700`，文件权限 `0600` 且原子 `noFollow` 写入，单 PR 与总文件数均设上限），按 `headSha` 索引。
   - 当 PR 推送新 commit（`headSha` 变化）时明确标识过期（`status: 'stale', stale: true`），同时保留旧导览可读，由用户手动点击重新生成。
3. **SDK 与 Web Shell PR 面板集成（`packages/sdk-typescript`、`packages/web-shell`）**：
   - 宣告条件能力 `workspace_github_pr_review_guide`（绑定至 `workspaceGenerationOptionsAvailable`，并在 `capability-parity.ts` 登记为 `NO_MANAGED_EQUIVALENT`）。
   - 在 `PrPanelView` 分段切换中新增按需 **导览（Guide）** 视图（与 `Summary` / `Changes` 并列）。切换进入时仅读取缓存（`GET`，零 token 消耗）；生成必须由用户显式点击触发（`POST`）。
   - 逐站展示导览、高亮 `Look closely` 关键决策点、展示改动要点与可点击跳转对应 diff 的文件行、默认折叠机械改动、展示过期横幅与重新生成按钮，并复用 `pr-add-to-chat.ts` 提供每站一键 **Ask about this stop**（将站点上下文写入当前会话输入框，不自动发送）。

## 非目标

- 不引入 SQLite 表或新的持久化引擎。
- 不引入临时 `git checkout` / worktree 子进程；优先复用 GitHub PR 元数据与有界 REST 文件补丁。
- 不做复杂的 Stacked PR 自动探测（留待后续迭代）。
- 不在打开 PR 或推送新 commit 时自动消耗模型额度。
- 不向 GitHub 写入任何评论或评审。
- 不创建额外聊天会话，也不修改会话历史记录。

## 架构与关键决策

### 1. 路由所有权与安全边界

两条路由均挂载在既有懒加载 GitHub PR 路由包（`/workspaces/:workspace/github/prs/...`）内，严格归属 **`selected-runtime`（工作区作用域）**：

| 路由                                                     | 方法   | 门禁                                  | 用途                                                                                                               |
| -------------------------------------------------------- | ------ | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `/workspaces/:workspace/github/prs/:number/review-guide` | `GET`  | 只读（`applyReadHeaders`）            | 读取缓存状态（`ready` / `stale` / `empty`）与 `inFlight` 状态，零模型调用。                                        |
| `/workspaces/:workspace/github/prs/:number/review-guide` | `POST` | `mutate()`（非 strict，仅涉模型成本） | 拉取权威 PR 元数据与有界补丁，按 `(workspaceId, host, repo, prNumber, headSha)` 单飞合并并生成、归一化、落盘返回。 |

每次请求严格校验以下边界：

- `resolveWorkspaceRuntimeFromParam`：未知、已移除、启动中或排空中的工作区按标准错误语义失败，**绝不回退到主运行时**。
- `requireTrustedWorkspaceRuntime`：未受信任工作区直接拒绝（`403`）。
- `runtime.generationGuard?.assertOpen()`：已关闭 generation 直接返回 `503`。
- `resolveSessionManagedGitCwdForRoute`：可选 `cwd` / `sessionId` 参数必须落在已解析工作区边界内。
- `isAllowedPrSelectorHost`：显式 `[host/]owner/repo` 与解析出的 GitHub host 在触发 `gh api` 前均须通过工作区主机白名单校验。
- `POST` 校验 `runtime.bridge.generateWorkspaceContent !== undefined`（缺失时返回 `501 workspace_pr_review_guide_unavailable`）。

### 2. 持久化缓存与单飞合并

- **落盘目录**：`<runtime.sessionRuntimeBaseDir>/serve/pr-review-guides/`（按 runtime 隔离，权限 `0700`）。
- **文件命名**：`sha256("${workspaceId}\0${host}\0${repo}\0${prNumber}").json`（权限 `0600`，复用 `atomicWriteJSON` 并开启 `forceMode: true` 与 `noFollow: true`）。
- **有界淘汰**：单个 PR 文件最多保留最近 3 个 `headSha` 快照；单个 runtime 缓存目录最多保留 200 个 PR 文件（写入时按 mtime 淘汰最旧文件）。
- **缓存读取语义（`GET`）**：
  - 当调用方传入已校验的 `repo` 与合法 40 位十六进制 `headSha` 时，直接查询磁盘缓存，零 GitHub API 消耗。
  - 否则先经 `gh` 拉取规范化 PR 元数据（含权威 `headSha`）。
  - 精确命中 `headSha` 返回 `status: 'ready', stale: false, cached: true`。
  - 未命中当前 `headSha` 但存在历史缓存返回 `status: 'stale', stale: true, cached: true, guide: latestCachedGuide`。
  - 无任何缓存返回 `status: 'empty', stale: false, cached: false, guide: null`。
- **并发单飞合并（`POST`）**：
  - `POST` 始终先从 GitHub 拉取权威 PR 元数据（含最新 `headSha`），不盲信客户端传入的 `headSha`。
  - 当 `force !== true` 且磁盘已有该 `headSha` 缓存时直接返回缓存，零模型消耗。
  - 否则以 `("${workspaceId}\0${host}\0${repo}\0${prNumber}\0${headSha}")` 作为单飞键合并并发请求；采用订阅者引用计数，仅当全部并发请求均取消或工作区 generation 关闭时才中止底层模型调用。失败结果绝不入缓存并在 `finally` 中立即清理。

### 3. 归一化与 100% 文件覆盖兜底

1. 严格解析模型输出的 JSON（兼容外层 ```json 代码围栏）；若无法解析或非对象则直接报错返回 `502`，不将损坏内容写入缓存。
2. 将 `stops` 与 `mechanicalFiles` 中的全部文件路径与权威 GitHub 文件表对账（兼容 `./`、`a/`、`b/` 前缀规范化），剔除模型捏造路径、用 GitHub 权威元数据覆盖文件状态与增删行数，并全局去重保证每个文件至多出现一次。
3. 严格裁剪数量与文本长度上限（最多 12 站、每站最多 6 条改动要点、最多 4 条追问，标题/摘要/批注均有界）。
4. 计算未覆盖文件集合 `uncovered = authoritativeFiles - seenPaths`：
   - 命中确定性机械文件规则的文件（`lockfile`、`snapshot`、`generated`、`rename_only`）自动补入 `mechanicalFiles`。
   - 其余未覆盖的非机械文件自动归入末尾兜底站（`id: 'other-changes'`，`title: 'Other changed files'`），确保已拉取的所有 PR 变更文件 100% 覆盖。

### 4. Web Shell 空间控制与零 daemon 隔离

- 新增独立组件 `PrReviewGuideSection.tsx` 与 `PrReviewGuideSection.module.css`，使 `PrPanelView.tsx` 保持在 2,000 行软门禁以内，同时 `server.ts` 保持零净增。
- `pr-add-to-chat.ts`、`pr-link.ts` 与 `pr-tab-persistence.ts` 不引入 daemon 运行时依赖，保证 `managed-host` 与 `transcript` 产物零 daemon 泄漏。
- 全部新增 UI 文案补齐至 `pr-panel-messages.ts` 的 6 种语言（`en`、`zh-CN`、`zh-TW`、`ja`、`ru`、`ar`），保持 transcript stub 同步；服务端确定性兜底站（`other-changes*`）的标题与摘要由 Web Shell 按当前语言展示。

## 验收标准

- Core 纯逻辑单测覆盖：JSON 提取、去重、幻觉路径过滤、机械文件分类、Prompt UTF-8 字节预算（`<= 28,000` 字节）及 100% 文件覆盖兜底。
- Daemon 路由单测覆盖：`GET` 缓存命中/过期/空态、`POST` 生成与持久化、`headSha` 变更后的过期提示与重生成、N 路并发单飞合并（仅触发 1 次模型调用）、单路断连不中断同组订阅者、未受信任/未知/已关闭/跨工作区拒绝且不回退主运行时、非法 host 拒绝。
- SDK 单测覆盖：请求/响应运行时守卫校验与能力注册。
- Web Shell 单测覆盖：按需空态（不自动发 `POST`）、手动生成、过期横幅与重生成、逐站切换、`Look closely` 渲染、机械改动折叠展开、点击文件跳转至 `Changes` 并过滤定位，以及 **Ask about this stop** 写入输入框且不自动发送。
- 受影响包构建、typecheck、lint/format、`managed-host` 构建与 `ts-file-size-ratchet` 全部通过。
