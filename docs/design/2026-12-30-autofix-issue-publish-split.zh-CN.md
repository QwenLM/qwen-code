# Autofix Issue 通道凭证隔离设计（Batch 3 — Slice 5b-1）

[English](2026-12-30-autofix-issue-publish-split.md) | [简体中文](2026-12-30-autofix-issue-publish-split.zh-CN.md)

状态：已实现（Batch 3 Slice 5b-1；承接 #22033 与 #22239；关联 #20563 与 #19346）
日期：2026-12-30

## 问题背景

在 Batch 3 Slice 5a（#22033）与 repair clean-child 加固（#22239）合并后，`.github/workflows/qwen-autofix.yml` 已将全部四个 agent 步骤路由到宿主机 `docker-bridge` OpenAI 代理，并移除了 agent 步骤上的 `CI_DEV_BOT_PAT`。但 issue 通道（`issue-autofix`）仍把不可信 LLM 评估（`Assess candidates`）、agent 开发（`Develop fix`）以及宿主机 PR 代码验证（`Verification gate`）与持有 `CI_DEV_BOT_PAT` 的 GitHub 写步骤（`Check bot credentials`、`Read decision`、`Claim issue`、`Publish PR`、`Withdraw claim on failure`）留在**同一个 job** 内。

此外，`.github/workflows/qwen-autofix.yml` 当时距仓库 470 KB 的工作流大小门控仅余不到 1 KB（GitHub 超过 500 KB 会静默拒绝启动运行），在原文件内直接内联拆分四个 job 会触顶失败。

## 目标与范围边界

### 范围内

- 将 issue-autofix 通道抽取为独立可复用工作流 `.github/workflows/qwen-autofix-issue.yml`，由 `qwen-autofix.yml` 的 `issue-autofix` 作业显式传入最小所需 secrets（`CI_DEV_BOT_PAT`、`AUTOFIX_OPENAI_API_KEY`、`AUTOFIX_OPENAI_BASE_URL`、`OPENAI_BASE_URL`）。
- 在调用方 `issue-autofix` 作业上原样保留 `needs`、`if` 与 `concurrency` 组（`qwen-autofix-issue-*`），保证整条 `scan -> assess -> claim -> develop -> publish` 生命周期保持原子串行，同时从 `qwen-autofix.yml` 释放约 55 KB 体积。
- 将 issue 通道拆为五个职责与信任边界清晰隔离的 job：
  - **`scan`**（GitHub 托管 `ubuntu-latest`，零仓库 checkout / 零代码执行）：快速校验 `CI_DEV_BOT_PAT` 身份，使用只读 `secrets.GITHUB_TOKEN` 执行 `Find candidate issues`，对显式 dispatch / `issues` 事件执行 `Fast-track decision`，上传 `autofix-issue-scan`。
  - **`assess`**（`ecs-autofix` 含 hosted 回退，`permissions: contents: read`，**全作业零 `CI_DEV_BOT_PAT`**）：仅在存在候选且未 fast-track 时运行；暂存并 SHA-256 校验 `docker-bridge` OpenAI 代理，运行 `Assess candidates`，上传 `autofix-issue-decision`。
  - **`claim`**（GitHub 托管 `ubuntu-latest`，零仓库 checkout / 零代码执行，持有 `CI_DEV_BOT_PAT`）：校验 `candidates.json` 与 `decision.json` 为非软链常规 JSON 文件，复核 GitHub 实时 issue 状态与标签，给永久跳过候选打 `autofix/skip`，并原子抢占 `go_issue`（添加 `autofix/in-progress`、移除 `autofix/approved`、发表认领评论）。
  - **`develop`**（`ecs-autofix` 含 hosted 回退，`permissions: contents: read`，**全作业零 `CI_DEV_BOT_PAT`**）：在暂存 `docker-bridge` 代理下运行 `Develop fix` 与 `Verification gate`，随后基于 agent 运行前暂存的 `base_sha` 打包并校验 `autofix.bundle`，输出 `base_sha` / `head_sha` / `bundle_sha256` / `has_bundle` 并上传 `autofix-issue-artifacts`。
  - **`publish`**（GitHub 托管 `ubuntu-latest`，`if: always() && needs.claim.outputs.claimed == 'true' && inputs.dry_run != 'true'`，零仓库 checkout / 零代码执行，持有 `CI_DEV_BOT_PAT`）：以 `continue-on-error: true` 下载 `autofix-issue-artifacts`，确保即便 `develop` 在上传前崩溃或被取消也能回收认领；验证成功时在全新 `git init --bare` 临时裸仓内依次 fail-closed 校验 issue/分支/SHA 格式、非软链必需文件、bundle SHA-256 摘要、`git bundle verify`、`ACTUAL_HEAD == EXPECTED_HEAD_SHA` 及祖先关系，使用一次性 credential helper 执行 `git push --no-verify` 并创建 PR 与 E2E 评论；遇到任何失败、取消、缺包或发布异常时执行 `Withdraw claim on failure`。
- 继续沿用现有 `CI_DEV_BOT_PAT` 机器人身份（当前环境无法使用 GitHub App，凭据隔离通过严格的 job/runner 边界拆分实现，而非切换 App token）。
- 在 `scripts/tests/qwen-autofix-token-isolation.test.js` 中新增结构化与真实 `git` fail-closed 行为测试，并同步更新既有工作流契约测试与 `.github/workflows/.size-baseline`。

### 范围外

- `review-address` 的拆分（`prepare -> address -> publish`、移除执行期持 PAT 的后台心跳，以及单 PR matrix 可复用工作流封装）：作为 Batch 3 Slice 5b-2 在 #20563 下单独推进。
- `Verification gate` 的一次性宿主机/runner 级隔离：在 Batch 2（#20562 / #16514 / #17311）下跟踪。

## 设计决策与依据

1. **可复用工作流调用保持并发锁原子性**：将 `scan -> assess -> claim -> develop -> publish` 封装在 `.github/workflows/qwen-autofix-issue.yml` 并由 `qwen-autofix.yml` 的 `issue-autofix` 作业调用，使既有 `qwen-autofix-issue-*` 并发组天然覆盖整条生命周期——后续定时触发不会插队到 `assess` 与 `claim` 之间，`publish` / 撤回认领也不会被共享队列顶掉。
2. **托管零 checkout 边界承载全部 PAT 作业**：`scan`、`claim` 与 `publish` 均运行在全新 `ubuntu-latest` VM 上且不执行 `actions/checkout`，彻底消除复用自托管池上的残留攻击面（被污染的 `~/.gitconfig`、`~/.config/gh` 或 `/tmp` 监听者），同时单次耗时仅约 10–20 秒；每处 `GH_CONFIG_DIR` 均带失败门控与 `EXIT` 自动清理。
3. **Agent 前置 `base_sha` + 摘要绑定 `git bundle`**：`develop` 在任何 agent 代码运行前于 `stage` 步骤记录 `base_sha`，基于该基线打包 `autofix.bundle` 并通过 job outputs 传递 `base_sha`、`head_sha` 与 `bundle_sha256`；`publish` 在干净裸仓内复验 SHA-256 摘要、`git bundle verify`、精确 head SHA 与祖先关系，通过临时 `-c credential.helper` 推送，不将 PAT 暴露在进程命令行或 git 配置文件中。
4. **可兜底的失败认领撤回**：只要 `claim` 成功抢占且非 dry-run，`publish` 以 `if: always()` 运行且下载产物设置 `continue-on-error: true`，确保即使 `develop` 崩溃、超时或提前取消，也能移除 `autofix/in-progress` 并删除认领评论。

## 约束与残余风险

- `develop` 仍产出 `autofix.bundle`、`pr-title.txt`、`pr-body.md` 与 `e2e-report.md`；若 `develop` 本身被攻破可能影响提议到 `autofix/issue-<N>` 分支的 PR 内容（仍受 `main` 上的人工与 CI 评审约束），但 `develop` 已完全接触不到 `CI_DEV_BOT_PAT`，无法直接推送、修改 issue 标签或触达其他分支。
- `review-address` 仍在同一 job 中持有 `CI_DEV_BOT_PAT`，待 Batch 3 Slice 5b-2 拆分。

## 验证计划与验收标准

- `scripts/tests/qwen-autofix-token-isolation.test.js` 验证 `assess` 与 `develop` 全作业零 `CI_DEV_BOT_PAT`、`scan`/`claim`/`publish` 托管零 checkout 隔离，以及真实 `git` 下的 bundle fail-closed 行为（正常发布、篡改摘要、head 不匹配、软链产物）。
- 全部受影响的 autofix 与工作流门控测试集通过（`qwen-autofix-workflow`、`qwen-autofix-runner-workflow`、`qwen-autofix-routing-probes-workflow`、`qwen-autofix-guardrails-workflow`、`qwen-autofix-verification-contracts-workflow`、`qwen-runner-checkout-workflow`、`workflow-size`）。
- `actionlint`、`.github/scripts/check-workflow-size.sh`、`.github/scripts/check-ci-budget.mjs` 与 `.github/scripts/check-reusable-workflow-permissions.test.mjs` 全部通过。
