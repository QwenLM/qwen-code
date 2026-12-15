# Issue Follow-up Bot 凭据隔离（Batch 3 —— 切片 2）

[English](2026-12-15-issue-followup-credential-isolation.md) | [简体中文](2026-12-15-issue-followup-credential-isolation.zh-CN.md)

规划器在清空后的工作目录中写入计划。只有规划成功才上传，缺少计划时任务失败。演练发布只使用任务的只读令牌，仅明确开启真实写入时才使用写入 PAT。

状态：已实现（#19346 Batch 3 切片 2；对应 #20563）
日期：2026-12-15

## 问题背景

`.github/workflows/qwen-issue-followup-bot.yml` 此前在工作流顶层声明 `BOT_GITHUB_TOKEN: '${{ secrets.QWEN_CODE_BOT_TOKEN || secrets.CI_BOT_PAT }}'` 并申请工作流级 `issues: write`，同时将写 PAT 与明文 `secrets.OPENAI_API_KEY` 直接传入分析不可信外部 GitHub issue 文本的 LLM 步骤。

## 目标与范围边界

### 本次范围

- 移除工作流顶层 `BOT_GITHUB_TOKEN`，将工作流与规划作业权限收窄为只读（`contents: read`、`issues: read`）。
- 让 LLM 规划作业（`follow-up-issues`）保持严格只读：仅持只读 `GITHUB_TOKEN` 与只读 `safe_gh`（仅放行 `gh issue view`、`gh issue list`、`gh label list`），并通过本机 loopback `.github/scripts/ci/review-openai-proxy.cjs` 代理模型请求，使 agent 进程仅可见单次运行有效的临时 bearer token。
- 将所有 GitHub 写操作（`gh issue edit --add-label`、`gh issue comment`）迁移到独立的无 LLM 作业 `publish-followup`，由 `.github/scripts/ci/issue-followup-publish.mjs` 执行 fail-closed 的 JSON 结构、隐藏标记、仓库标签存在性、密钥防泄漏及幂等校验。
- 保留隔离前工作流在提示词中执行的准入规则——跳过已分配 issue、跳过已有 Bot 标记的 issue、把 issue 内容视为不可信数据——方式为在规划器提示词中重新声明，并在可信发布器中强制生效。
- 补充工作流隔离与发布器单元测试。

### 范围外

- 其余 Batch 3 工作流（`qwen-ci-flaky-rerun.yml`、`qwen-code-pr-review.yml` 的 `resolve-pr` 及 `qwen-autofix.yml`）：由 #20563 按独立小 PR 推进。
- 用专用 GitHub App 替换 `QWEN_CODE_BOT_TOKEN` / `CI_BOT_PAT`：在 #19346 仓库级凭据层统一推进。
- 让规划器运行在专用非特权 UID 或容器中（即 `qwen-code-pr-review.yml` 对不可信 fork PR 使用的 `runuser -u review-agent` 边界）属于计划级改动，由 #19346 / #20563 统一推进，不在单个切片内完成。

## 设计决策

1. **不可信只读规划作业（`follow-up-issues`）**：从 `github.sha` 稀疏检出 `.github/scripts/ci/review-openai-proxy.cjs`。独立的凭据暂存步骤把 `OPENAI_API_KEY` 与 `OPENAI_BASE_URL` 写入 `0700` 的 `mktemp -d` 目录后随即退出；agent 步骤从该目录在 `127.0.0.1` 启动 loopback 代理，自身不接收任何明文密钥。密钥文件在拉起 `qwen` 前立即删除，并由一个 `if: always()` 步骤清扫暂存目录，避免两步之间失败时把明文密钥留在常驻 ECS 池上。暂存必须独立成步，因为在 Linux 上 `unset` 不构成边界：exec 时刻的环境块在进程整个生命周期内都可通过 `/proc/<shell-pid>/environ` 读取，而规划器在 `--approval-mode yolo` 下以同一 UID 运行 `run_shell_command`，被提示注入的 issue 正文因此可以从自己的祖先进程 shell 中取回明文密钥。agent 步骤对 `qwen` 清除 `HTTP(S)_PROXY`，而在只读 `safe_gh` 内恢复 runner 出站代理，最终产出 `followup-plan.json` 产物。
2. **可信发布作业（`publish-followup`）**：运行在一次性 `ubuntu-latest`，仅从 `github.sha` 稀疏检出 `.github/scripts/ci/issue-followup-publish.mjs`，下载 `issue-followup-plan` 后对每条动作做 fail-closed 校验（结构、数量上限、`workflow_dispatch` 指定 `issue_number` 绑定、标签存在性、`<!-- qwen-issue-bot:* -->` 标记前缀、防密钥泄漏、issue 仍为 `OPEN` 及防重复标记评论），再通过无 shell 的 `execFileSync('gh', ...)` 执行写入。存在任何 assignee 的 issue 直接跳过；已带 `<!-- qwen-issue-bot:` 或 `<!-- qwen-maintain:` 标记的 issue 整条动作作废（含标签，而不只是评论），除非维护者以 `workflow_dispatch` 指定了该 issue 编号。
3. **残余暴露面**：规划器与代理进程仍共享同一 UID，密钥存在于代理进程内存中。要取到它需要对非子孙进程做 ptrace 级访问（`/proc/<proxy-pid>/mem`），门槛远高于读取祖先进程的 `environ`；彻底消除需依赖范围外所列的独立 UID 方案。

## 验证与验收标准

- `node --test .github/scripts/qwen-triage-workflow.test.mjs` 按更新后的只读规划器契约通过。
- `npx vitest run scripts/tests/qwen-issue-followup-bot-workflow.test.js scripts/tests/workflow-size.test.js` 全部通过。
- `Run Qwen issue follow-up` 步骤中不含 `CI_BOT_PAT`、`QWEN_CODE_BOT_TOKEN`、`BOT_GITHUB_TOKEN`、`secrets.OPENAI_API_KEY` 或 `secrets.OPENAI_BASE_URL` 的任何引用；该步骤导出的唯一模型凭据是单次运行有效的 loopback 代理 token，此外只有只读 `GITHUB_TOKEN`。`follow-up-issues` 作业仅在暂存步骤引用明文模型凭据，而该步骤在 agent 启动前已退出。
- `publish-followup` 不运行任何 LLM 或仓库构建/测试代码，仅在校验与发布步骤中持有写 token。
