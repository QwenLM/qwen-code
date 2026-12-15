# Issue Follow-up Bot 凭据隔离（Batch 3 —— 切片 2）

[English](2026-12-15-issue-followup-credential-isolation.md) | [简体中文](2026-12-15-issue-followup-credential-isolation.zh-CN.md)

状态：已实现（#19346 Batch 3 切片 2；对应 #20563）
日期：2026-12-15

## 问题背景

`.github/workflows/qwen-issue-followup-bot.yml` 此前在工作流顶层声明 `BOT_GITHUB_TOKEN: '${{ secrets.QWEN_CODE_BOT_TOKEN || secrets.CI_BOT_PAT }}'` 并申请工作流级 `issues: write`，同时将写 PAT 与明文 `secrets.OPENAI_API_KEY` 直接传入分析不可信外部 GitHub issue 文本的 LLM 步骤。

## 目标与范围边界

### 本次范围

- 移除工作流顶层 `BOT_GITHUB_TOKEN`，将工作流与规划作业权限收窄为只读（`contents: read`、`issues: read`）。
- 让 LLM 规划作业（`follow-up-issues`）保持严格只读：仅持只读 `GITHUB_TOKEN` 与只读 `safe_gh`（仅放行 `gh issue view`、`gh issue list`、`gh label list`），并通过本机 loopback `.github/scripts/ci/review-openai-proxy.cjs` 代理模型请求，使 agent 进程仅可见单次运行有效的临时 bearer token。
- 将所有 GitHub 写操作（`gh issue edit --add-label`、`gh issue comment`）迁移到独立的无 LLM 作业 `publish-followup`，由 `.github/scripts/ci/issue-followup-publish.mjs` 执行 fail-closed 的 JSON 结构、隐藏标记、仓库标签存在性、密钥防泄漏及幂等校验。
- 补充工作流隔离与发布器单元测试。

### 范围外

- 其余 Batch 3 工作流（`qwen-ci-flaky-rerun.yml`、`qwen-code-pr-review.yml` 的 `resolve-pr` 及 `qwen-autofix.yml`）：由 #20563 按独立小 PR 推进。
- 用专用 GitHub App 替换 `QWEN_CODE_BOT_TOKEN` / `CI_BOT_PAT`：在 #19346 仓库级凭据层统一推进。

## 设计决策

1. **不可信只读规划作业（`follow-up-issues`）**：从 `github.sha` 稀疏检出 `.github/scripts/ci/review-openai-proxy.cjs`，在 `127.0.0.1` 启动 loopback 代理（`0600` 密钥文件在拉起 `qwen` 前立即删除），`unset UPSTREAM_OPENAI_API_KEY` 与 `UPSTREAM_OPENAI_BASE_URL`；对 `qwen` 清除 `HTTP(S)_PROXY` 而在只读 `safe_gh` 内恢复 runner 出站代理，最终产出 `followup-plan.json` 产物。
2. **可信发布作业（`publish-followup`）**：运行在一次性 `ubuntu-latest`，仅从 `github.sha` 稀疏检出 `.github/scripts/ci/issue-followup-publish.mjs`，下载 `issue-followup-plan` 后对每条动作做 fail-closed 校验（结构、数量上限、`workflow_dispatch` 指定 `issue_number` 绑定、标签存在性、`<!-- qwen-issue-bot:* -->` 标记前缀、防密钥泄漏、issue 仍为 `OPEN` 及防重复标记评论），再通过无 shell 的 `execFileSync('gh', ...)` 执行写入。

## 验证与验收标准

- `node --test .github/scripts/qwen-triage-workflow.test.mjs` 按更新后的只读规划器契约通过。
- `npx vitest run scripts/tests/qwen-issue-followup-bot-workflow.test.js scripts/tests/workflow-size.test.js` 全部通过。
- `follow-up-issues` 作业中不含 `CI_BOT_PAT`、`QWEN_CODE_BOT_TOKEN`、`BOT_GITHUB_TOKEN` 或明文 `OPENAI_API_KEY`。
- `publish-followup` 不运行任何 LLM 或仓库构建/测试代码，仅在校验与发布步骤中持有写 token。
