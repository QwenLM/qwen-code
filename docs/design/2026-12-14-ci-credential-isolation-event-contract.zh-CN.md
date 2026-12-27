# CI/CD 凭据隔离 —— Batch 0 事件契约与单写者所有权规范

[English](2026-12-14-ci-credential-isolation-event-contract.md) | [简体中文](2026-12-14-ci-credential-isolation-event-contract.zh-CN.md)

状态：已实现（#19346 Batch 0；对应 #20561）
日期：2026-12-14

## 问题背景

发布工作流中的若干静态检查、构建、类型检查与单元测试作业虽然从未调用上游模型 API，但仍通过共享 YAML 锚点或历史测试模板继承了 `OPENAI_API_KEY`、`OPENAI_BASE_URL` 和 `OPENAI_MODEL`。与此同时，GitHub 写能力（创建 issue、创建 PR、发布 review）分散在多个工作流中，缺乏一份冻结的单写者所有权契约，供后续批次（Batch 2、Batch 3 与 Batch 4）统一遵循。

## 目标与范围边界

### 本次范围（Batch 0）

- 从 `.github/workflows/release.yml` 与 `.github/workflows/release-vscode-companion.yml` 中的静态检查、构建、类型检查、单元测试与脚本测试作业中移除未使用的上游模型凭据（`OPENAI_API_KEY`、`OPENAI_BASE_URL`、`OPENAI_MODEL`）。
- 冻结 GitHub Actions 工作流中 issue 创建、PR 创建与 review 发布的单写者所有权及“不可信执行 vs. 可信发布者”事件契约。
- 补充工作流回归测试，防止后续变更将模型凭据重新引入这些非集成测试作业。

### 范围外（由同级批次 / issue 跟踪）

- SDK 发布免凭据集成测试（`.github/workflows/release-sdk.yml`、`.github/workflows/release-sdk-python.yml`）：由 PR #18909 跟踪。
- `tui-parity.yml` 的 `noflicker` 作业：`QWEN_API_KEY` 在同仓 PR 上实际用于真实模型会话校验（fork PR 缺失时自动回退离线流测试），不属于无用凭据。
- Batch 2（verify 与 fork 执行边界、一次性 runner）：由 #16514、#17311 及 #20562 跟踪。
- Batch 3（`repo-hygiene.yml`、`qwen-autofix.yml`、`qwen-issue-followup-bot.yml`、`qwen-ci-flaky-rerun.yml` 与 `resolve-pr` 的不可信/发布者拆分及 loopback 模型代理接入）：由 #20563 跟踪。
- Batch 4（生产发布构建与签名/发布分离，以及预览与生产环境 IAM 隔离）：由 #20564 跟踪。

## 设计决策与单写者事件契约

### 1. 静态、构建与单元测试作业零模型密钥原则

仅执行 lint、build、typecheck、单元测试或脚本元测试的作业，不得注入上游模型密钥（`OPENAI_API_KEY`、`AUTOFIX_OPENAI_API_KEY`、`REVIEW_OPENAI_API_KEY`）或长效 GitHub 写 PAT（`CI_BOT_PAT`、`CI_DEV_BOT_PAT`、`CI_REVIEW_BOT_PAT`）。

在 `.github/workflows/release.yml` 中：

- `quality_static`、`quality_build`、`quality_typecheck`、`workspace_tests` 与 `quality_scripts` 移除 `&release_test_env` / `*release_test_env`。
- `&release_test_env` 直接定义在 `integration_none` 上，且仅由 `integration_docker` 复用。

在 `.github/workflows/release-vscode-companion.yml` 中：

- `prepare`（`Run Tests`，在 `packages/vscode-ide-companion` 中运行 `npm run test:ci`）不再注入 `OPENAI_API_KEY`、`OPENAI_BASE_URL` 或 `OPENAI_MODEL`。

### 2. 单写者所有权矩阵

下表列出的每个 GitHub 写入面都有唯一指定的发布者职责；Batch 0 只冻结本表列出的写入面。不可信执行作业（任何执行 PR 代码、运行依赖生命周期脚本，或基于仓库/外部文本运行 LLM agent 的作业）不得持有写 PAT，也不得持有明文上游模型密钥，但 §1 要求保留密钥的在线模型集成作业（`integration_none`、`integration_docker`）除外；它们仅产出结构化产物，由独立的可信发布者作业校验后再执行写入。

| 写入面                            | 权威写者作业                                                                                                                                                                          | 执行 / 产制作业                                                                         | 产物 / 交接边界                                             | 目标凭据边界                                                                                                                                 |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- | ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| PR 评审评论与结论                 | `qwen-code-pr-review.yml`（`publish-review`、`fallback-comment`）                                                                                                                     | `review-pr`（fork 通道走 loopback 代理 + 非特权 UID）                                   | 结构化评审载荷产物；fork 通道仅允许 `COMMENT`               | 写 token 仅在发布者作业；执行侧仅持只读 job token 与 loopback 代理                                                                           |
| PR 分诊、verify 与 tmux 报告      | `qwen-triage.yml`（`publish-triage`、`publish-verify`、`publish-tmux`）、`qwen-triage-finalize.yml`                                                                                   | `triage`、`verify`、`tmux-testing`                                                      | 草稿 markdown 与 verdict 产物                               | 执行步清空 `GH_TOKEN`/`GITHUB_TOKEN` 并走 loopback 代理；Batch 2 继续剥离 `verify`/`tmux-testing` 前置步的 PAT 读取                          |
| 视觉 / A-B 基准 PR 评论           | `serve-ab-publish.yml`、`web-shell-visuals-publish.yml`                                                                                                                               | `serve-ab.yml`、`web-shell-visuals.yml`                                                 | `workflow_run` 产物包                                       | 产制侧仅用只读 `GITHUB_TOKEN`；写 token 仅存在于 `workflow_run` 发布者                                                                       |
| 主干 CI 失败 issue 与 PR 失败报告 | `main-ci-failure-issue.yml`（`file_issue`、`report_pr`）、`main-ci-failure-resolve.yml`（`resolve`）                                                                                  | `ci.yml`（`workflow_run` 完成事件）                                                     | 工作流运行元数据与日志                                      | 专用 issue 与 PR 报告写者；不执行 PR 代码                                                                                                    |
| 发布失败 issue 与自动关闭         | `release.yml`（`notify_failure`、`reconcile_failure`）及下游 `report-failure` / `reconcile-failure`                                                                                   | 发布构建/发布作业                                                                       | `needs.<job>.result` 与 `RELEASE_VERSION` 输出              | 作业级最小权限 `GITHUB_TOKEN`（`issues: write`）；不泄漏到构建作业                                                                           |
| 自动化 Bot 创建 PR 与推送分支     | `repo-hygiene.yml`（Batch 3）、`qwen-autofix.yml`（Batch 3）、`qwen-code-pr-review.yml`（`publish-resolution`）中的专用发布作业                                                       | 沙箱 agent 与验证作业（`scan`、`fix`、`issue-autofix`、`review-address`、`resolve-pr`） | 经验证的 git bundle / patch 与结构化标题/正文/findings 产物 | agent 作业零 `CI_DEV_BOT_PAT` / `CI_BOT_PAT`；模型请求经宿主机 `review-openai-proxy.cjs` 转发；发布者严格校验分支命名与 SHA 且不执行仓库代码 |
| 自动化 Bot 创建 issue 与跟进评论  | `repo-hygiene.yml`、`qwen-issue-followup-bot.yml`、`qwen-ci-flaky-rerun.yml`（`act`）中的专用发布作业                                                                                 | 只读 / 沙箱分类作业                                                                     | 经校验的 JSON / markdown 决策产物                           | 写 PAT / 最小权限 GitHub App token 严格限定在发布者作业                                                                                      |
| 生产发布 tag、制品包与发布 PR     | 发布作业（`release.yml` `publish`、`finalize-release.yml`、`desktop-release.yml`、`live-host-release.yml`、`release-vscode-companion.yml` `publish`、`release-chrome-extension.yml`） | 构建与验证作业                                                                          | 经校验的发布制品与候选 SHA 绑定                             | Batch 4 拆分构建与签名/发布作业，并隔离预览与生产环境密钥/IAM                                                                                |

### 3. 发布者校验不变量

任何遵循本契约的可信发布者作业必须满足：

1. **禁止执行不可信代码**：发布者作业不得运行 `pnpm install`、`npm run build`、仓库 git hooks（推送需带 `--no-verify` 并清空 `GIT_CONFIG_GLOBAL=/dev/null` 与 `GIT_CONFIG_SYSTEM=/dev/null`）或 agent 生成的脚本。
2. **结构化输入 fail-closed 校验**：在任何写 API 调用前严格校验分支名、issue/PR 编号、commit SHA 与产物结构。
3. **最小权限 token**：只读查询（`gh pr list`、`gh issue view`、`gh pr view`）统一使用只读 `secrets.GITHUB_TOKEN`，不消耗写 PAT。

## 约束与风险

- **风险**：`release.yml`（`workspace_tests` 或 `quality_scripts`）或 `release-vscode-companion.yml` 中某个单元测试可能在运行时隐式依赖 `OPENAI_API_KEY`。
  - **缓解**：静态排查确认 `packages/vscode-ide-companion` 测试仅使用硬编码桩值（`sk-old`、`sk-openai`、`manual-key`）；`release.yml` 的 5 个非集成作业仅跑 lint/build/typecheck/单测/脚本测；真实集成测试作业（`integration_none`、`integration_docker`）仍保留 `&release_test_env`。
- **约束**：`scripts/tests/release-workflow.test.js` 与 `scripts/tests/release-fanout-workflows.test.js` 中的既有元测试必须全部通过。§1 边界中的模型密钥一半由 `scripts/tests/release-workflow.batch0-credentials.test.js`（`release.yml` 的全部作业 + 工作流级 `env`）与 `scripts/tests/release-fanout-workflows.test.js` 中的 `release-vscode-companion credential scoping (Batch 0)` 用例锁定；两者只扫描 `OPENAI_API_KEY`、`OPENAI_BASE_URL` 与 `OPENAI_MODEL`。§1 的写 PAT 禁令在 Batch 0 是人工核查结论而非测试结论（`release.yml` 中只有 `publish` 持有 `CI_BOT_PAT`，5 个质量作业不持有任何 secret）。要把它做成 fail-closed，需要改用发布者白名单而非当前的作业枚举，归入 Batch 3 / Batch 4。

## 验证计划与验收标准

- 运行 `npx vitest run scripts/tests/release-workflow.batch0-credentials.test.js scripts/tests/release-fanout-workflows.test.js scripts/tests/release-workflow.test.js`。
- 确认 `.github/workflows/release.yml` 中除 `integration_none` 与 `integration_docker` 之外的每个作业都不含 `OPENAI_API_KEY`、`OPENAI_BASE_URL` 或 `OPENAI_MODEL`，且这两个作业仍保留全部三项。
- 确认 `.github/workflows/release-vscode-companion.yml` 中没有任何作业引用 `OPENAI_API_KEY`、`OPENAI_BASE_URL` 或 `OPENAI_MODEL`。
- 确认中英文设计文档均已创建、互链有效且章节内容一致。

## 后续工作

- Batch 2（#20562）：剥离 `verify`/`tmux-testing` 不可信作业前置步骤中的 `CI_BOT_PAT` 读取，并配合一次性 runner 完成边界隔离（#16514、#17311）。
- Batch 3（#20563）：将 `repo-hygiene.yml`、`qwen-autofix.yml`、`qwen-issue-followup-bot.yml`、`qwen-ci-flaky-rerun.yml` 与 `resolve-pr` 迁移到“不可信执行 + 可信发布者 + `review-openai-proxy.cjs`”架构。
- Batch 4（#20564）：拆分生产发布构建与签名/发布作业，用最小权限 GitHub App 与隔离 IAM 角色替换长效发布 PAT。
