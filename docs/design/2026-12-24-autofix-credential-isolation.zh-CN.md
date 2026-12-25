# Autofix 凭证隔离设计（Batch 3 — Slice 5a 及 Repair Clean-Child 加固）

[English](2026-12-24-autofix-credential-isolation.md) | [简体中文](2026-12-24-autofix-credential-isolation.zh-CN.md)

状态：已实现（Batch 3 Slice 5a 已通过 #22033 合并；本 PR 补齐合并后审查指出的 repair clean-child 加固；关联 #20563 与 #19346）
日期：2026-12-24

## 问题背景

`.github/workflows/qwen-autofix.yml` 此前将 `secrets.AUTOFIX_OPENAI_API_KEY` 作为 `OPENAI_API_KEY` 直接注入全部四个沙箱 agent 步骤（`Assess candidates`、`Develop fix`、`Triage and address` 和 `Repair deterministic rejection`），并将 `secrets.CI_DEV_BOT_PAT` 传入 `Find candidate issues` 与 `Assess candidates`；同时，`Repair deterministic rejection` 在 `Verification gate` 于宿主机执行完 PR 分支构建/测试代码后，仍直接在宿主机外层 shell 中启动。在这种拓扑下：

- Docker 沙箱内运行的不可信分支或 issue 影响代码可直接从 `OPENAI_API_KEY` 读取原始上游模型密钥。
- 只读的候选 issue 扫描与评估步骤不必要地持有具备写权限的 `CI_DEV_BOT_PAT`。
- `Verification gate` 期间若通过 `$GITHUB_ENV` 注入 `BASH_FUNC_<cmd>%%` 函数或篡改 `WORKDIR`、`HOME`、`GITHUB_WORKSPACE`、`PR`、`ISSUE`、`HTTPS_PROXY`，即可在代理 wrapper 启动前劫持 `Repair deterministic rejection` 中的命令词，导致 `UPSTREAM_OPENAI_API_KEY` 泄露。

## 目标与范围边界

### 范围内

- 将全部四个 autofix agent 步骤（`assess`、`develop`、`address`、`repair`）路由至暂存的 `docker-bridge` OpenAI 代理（`.github/scripts/ci/run-with-openai-proxy.sh` 与 `.github/scripts/ci/review-openai-proxy.cjs`），在 PR 分支检出前的可信基线阶段完成暂存并记录 SHA-256 摘要，启动前逐一校验。
- 从 `Assess candidates` 移除 `CI_DEV_BOT_PAT`，并将 `Find candidate issues` 降级为只读 `secrets.GITHUB_TOKEN`，同时授予最小只读权限（`contents: read`、`issues: read`、`pull-requests: read`），并在可复用工作流调用方 `.github/workflows/qwen-autofix-pr.yml` 同步对齐权限。
- 针对 `Verification gate` 可能遗留的 `$GITHUB_ENV` 启动通道与函数导入投毒，对 `Repair deterministic rejection` 做完整 clean-child 加固：
  - 在 step 级从可信表达式上下文固定 `BASH_ENV`、`SHELLOPTS`、`LD_PRELOAD`、`LD_AUDIT`、`LD_LIBRARY_PATH`、`RUNNER_TEMP`、`WORKDIR`、`HOME`、`GITHUB_WORKSPACE`、`TRUSTED_PATH`、`TRUSTED_HTTP_PROXY`、`TRUSTED_HTTPS_PROXY`、`PR` 与 `ISSUE`。
  - 通过 `/usr/bin/env -i ... /bin/bash --norc -e -o pipefail -s <<'REPAIR_CLEAN_CHILD'` 白名单子进程执行整个 `repair` 步骤主体，确保任何 `BASH_FUNC_*` 导入或不可信 `$GITHUB_ENV` 变量都无法进入前置整理命令或 `run-with-openai-proxy.sh`。
  - 在 `review-address` 的检出前 `stage` 步骤捕获 `trusted_http_proxy` 与 `trusted_https_proxy`，使依赖宿主机出网代理的 ECS runner 在 `env -i` 下仍可正常访问上游 API，同时避免信任 `Verification gate` 之后被 `$GITHUB_ENV` 篡改的代理变量。
- 更新 `.github/workflows/qwen-autofix.md#af-126`，准确反映代理隔离边界与真实残余风险。
- 在 `scripts/tests/qwen-autofix-token-isolation.test.js` 中补充结构化断言与真实 bash 投毒行为回归测试。

### 范围外

- 将 `issue-autofix` 的 agent 后置 `Publish PR` / `Withdraw claim on failure` 拆分为独立可信发布 job：作为 Batch 3 Slice 5b 在 #20563 下单独推进。
- 宿主机验证门控的一次性隔离 runner 改造：在 Batch 2（#20562 / #16514 / #17311）下单独跟进。
- 使用独立 GitHub App 替代 `CI_DEV_BOT_PAT`：在 #19346 仓库级凭证治理层统一推进。

## 设计决策与依据

1. **可信基线暂存 + 启动前 SHA-256 校验**：`issue-autofix` 与 `review-address` 均在 `stage` 阶段（`review-address` 的 `prepare` 检出 PR 分支之前）从可信基线复制 `.github/scripts/ci/review-openai-proxy.cjs` 与 `.github/scripts/ci/run-with-openai-proxy.sh` 到 `${RUNNER_TEMP}/autofix-openai-proxy/` 并记录 SHA-256 摘要；每个 agent 步骤启动前使用 `/usr/bin/sha256sum -c` 校验两个文件。
2. **每轮临时 `docker-bridge` 代理令牌**：`run-with-openai-proxy.sh` 将 `UPSTREAM_OPENAI_API_KEY` 写入 `0600` 临时文件、`unset UPSTREAM_OPENAI_*`，随后以 `NODE_USE_ENV_PROXY=1` 在 Docker bridge 网关地址启动 `review-openai-proxy.cjs`，通过 `/__health` 探活后立即删除密钥文件，仅向 `run-agent.mjs` 及 Docker 沙箱导出临时 bearer token 与 `http://host.docker.internal:<port>`。
3. **`Repair deterministic rejection` 整步 `env -i` clean child**：由于 `Verification gate` 在 `repair` 之前于宿主机执行 PR 分支构建/测试代码，仅靠 step 级 `BASH_ENV`/`SHELLOPTS`/`LD_*` 无法阻断 bash 导入 `$GITHUB_ENV` 注入的 `BASH_FUNC_<name>%%` 函数。将整个 `repair` 主体直接放入 `LD_PRELOAD= LD_AUDIT= LD_LIBRARY_PATH= /usr/bin/env -i ... /bin/bash --norc -e -o pipefail -s <<'REPAIR_CLEAN_CHILD'` 启动，可在首条内部命令执行前清除全部 `$GITHUB_ENV` 项与导出函数，与工作流内 `verify`、`verify_repair`、`finalize` 的 clean-child 纪律完全一致。
4. **ECS runner 阶段捕获代理转发**：在 PR 检出前的 `stage` 步骤捕获 `HTTP_PROXY`/`HTTPS_PROXY`，并在 `repair` clean child 内仅于非空时还原导出，既保证 ECS 宿主机经企业代理访问上游模型 API 不回归，又彻底阻断 gate 后 `$GITHUB_ENV` 代理劫持 `UPSTREAM_OPENAI_API_KEY`。

## 约束与残余风险

- **工作流体积上限**：`.github/workflows/qwen-autofix.yml` 必须低于 `.github/scripts/check-workflow-size.sh` 强制的 470,000 字节上限，并在同一 PR 更新 `.github/workflows/.size-baseline`。
- **沙箱内代理时窗残余风险**：Docker 沙箱内的分支可控代码在 agent 步骤退出、代理关闭前仍可通过临时代理令牌发起模型推理请求；因此仍需保持 `AUTOFIX_OPENAI_API_KEY` 为低权限、带配额上限且可轮换的密钥。
- **同 UID 宿主机文件系统**：在自托管 runner 上，同一 job 内不同步骤共享同 UID 可写的 `RUNNER_TEMP` 与 `HOME`；彻底的宿主机文件系统隔离依赖一次性 runner 改造（#20562）。

## 验证与验收标准

- `scripts/tests/qwen-autofix-token-isolation.test.js` 通过，覆盖全部四个 agent 步骤结构校验、step 级固定变量、`stage` 阶段代理捕获、`repair` 逐词 `env -i` clean-child 启动链，以及注入 `BASH_FUNC_echo%%`、`BASH_FUNC_node%%` 与恶意 `HTTPS_PROXY` 的真实 bash 行为测试（证明命令不被劫持且 `UPSTREAM_OPENAI_API_KEY` 不泄露）。
- 既有 autofix 工作流测试套件（`qwen-autofix-verification-contracts-workflow.test.js`、`qwen-autofix-workflow.test.js`、`qwen-autofix-runner-workflow.test.js`、`workflow-size.test.js`）保持通过。
- `.github/scripts/check-workflow-size.sh`、`.github/scripts/check-ci-budget.mjs`、`.github/scripts/check-reusable-workflow-permissions.test.mjs` 与 `actionlint` 全部通过。
