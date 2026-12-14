# Repo Hygiene Patrol 凭据隔离（Batch 3 —— 切片 1）

[English](2026-12-14-repo-hygiene-credential-isolation.md) | [简体中文](2026-12-14-repo-hygiene-credential-isolation.zh-CN.md)

状态：已实现（#19346 Batch 3 切片 1；对应 #20563）
日期：2026-12-14

## 问题背景

`.github/workflows/repo-hygiene.yml` 此前在其不可信 AI/代码执行作业中存在两处凭据暴露边界：

1. `scan` 与 `fix` 直接把明文 `secrets.AUTOFIX_OPENAI_API_KEY` 注入 `OPENAI_API_KEY`，使运行在 Docker 沙箱内的 agent 进程可以直接读取上游模型密钥。
2. `scan` 与 `fix` 在执行 agent 编辑和验证命令的同一作业中持有 `secrets.CI_DEV_BOT_PAT`，用于凭据检查、只读的开放 PR 去重查询，以及（在 `fix` 中）推送分支、创建 PR 和提交 report-only issue。

## 目标与范围边界

### 本次范围

- 将 `CI_DEV_BOT_PAT` 从 `scan` 和 `fix` 作业中彻底移除。
- 将前置 bot 凭据检查移至不检出代码的 `dedup` 作业，并将只读开放 PR 去重查询（`gh pr list`）改为使用只读 `secrets.GITHUB_TOKEN`（`pull-requests: read`）。
- 通过可复用的 `.github/scripts/ci/run-with-openai-proxy.sh` 封装，将 Docker 沙箱内 `scan` 和 `fix` 的模型流量经由宿主机 `.github/scripts/ci/review-openai-proxy.cjs` 代理，使 agent 仅可见单次运行有效的随机临时 bearer token。
- 为 `review-openai-proxy.cjs` 新增 fail-closed 的 `OPENAI_PROXY_BIND_HOST` 选项（默认 `127.0.0.1`；仅允许回环地址或 RFC 1918 内网 IPv4，如 Docker `bridge` 网关 IP，拒绝通配符和公网地址）。
- 将 GitHub 写操作（`git push`、`gh pr create`、PR 打标与评论、report-only issue 提交）拆至独立的可信 `publish` 作业；该作业不检出任何仓库代码，并在推送前严格校验分支命名、base/head SHA 与 git bundle 产物。

### 范围外

- 其余 Batch 3 自动化 Bot 工作流（`qwen-issue-followup-bot.yml`、`qwen-ci-flaky-rerun.yml`、`qwen-code-pr-review.yml` 的 `resolve-pr` 以及 `qwen-autofix.yml`）：由 #20563 按独立小 PR 逐个推进，复用 `.github/scripts/ci/run-with-openai-proxy.sh`。
- 用专用 GitHub App 安装 token 替换 `CI_DEV_BOT_PAT`：在 #19346 / #20564 的仓库级凭据层统一推进。

## 设计方案与关键决策

### 1. 跨越 Docker 沙箱边界的宿主机模型代理

`repo-hygiene.yml` 使用 `"tools": { "sandbox": "docker" }` 启动 Qwen Code，CLI 会带 `--add-host host.docker.internal:host-gateway` 启动容器，并仅将 `OPENAI_API_KEY` 与 `OPENAI_BASE_URL` 透传进容器。

- `.github/scripts/ci/review-openai-proxy.cjs` 支持 `OPENAI_PROXY_BIND_HOST`（默认 `127.0.0.1`），并采用 fail-closed 校验：仅放行 `127.0.0.1` 或 RFC 1918 私有 IPv4（`10.0.0.0/8`、`172.16.0.0/12`、`192.168.0.0/16`）。IPv6 字面量一律拒绝：封装脚本会把绑定地址不加方括号地拼进 `http://` URL。
- `.github/scripts/ci/run-with-openai-proxy.sh` 将 `UPSTREAM_OPENAI_API_KEY` 写入 `0600` 临时文件并立即 `unset UPSTREAM_OPENAI_API_KEY` 和 `UPSTREAM_OPENAI_BASE_URL`，按模式在 Docker `bridge` 网关 IP（`docker-bridge` 模式）或 `127.0.0.1`（`loopback` 模式）启动代理，确认 `/__health` 健康后在拉起子命令前删除密钥文件，仅导出随机临时 `PROXY_TOKEN` 作为 `OPENAI_API_KEY` 及 `http://host.docker.internal:<port>` 作为 `OPENAI_BASE_URL`，并在退出时清理代理进程与临时目录。
- 由于代理运行在宿主机而 agent 运行在 Docker 容器中，agent 无法通过环境变量、文件系统或 `/proc` 读取上游密钥。

### 2. 不可信 `fix` -> 产物 -> 可信 `publish` 拆分

- `fix` 在校验通过后将分支打包为 `${WORKDIR}/hygiene.bundle`（`git bundle create "${WORKDIR}/hygiene.bundle" "${BASE_SHA}..${BRANCH}"`），并随 `fix-artifacts` 上传，同时通过作业 outputs 传递 `branch`、`base_sha`、`head_sha`、`gate_result`、`verify_result` 与 `has_bundle`。
- `publish` 依赖 `['dedup', 'fix']`，不执行 `actions/checkout`，下载 `fix-artifacts` 后校验 `BRANCH` 匹配 `^hygiene/[0-9]{8}-[0-9]{4}$` 且 `BASE_SHA`/`EXPECTED_HEAD_SHA` 匹配 `^[0-9a-f]{40}$`；在隔离全局/系统 git 配置（`GIT_CONFIG_GLOBAL=/dev/null`、`GIT_CONFIG_SYSTEM=/dev/null`）的全新裸仓库中浅拉取 `BASE_SHA`，运行 `git bundle verify`，从 bundle 拉取目标分支并核对解析出的 SHA 与 `EXPECTED_HEAD_SHA` 一致后，以 `--no-verify` 推送分支。
- report-only issue 提交同样仅在 `publish` 作业内执行。

## 约束、风险与验证

- **风险**：在非标准 Docker 宿主机上若 `bridge` 网络无 IPv4 网关或宿主防火墙拦截桥接访问，`docker-bridge` 模式会在代理启动或健康检查阶段 fail-closed。
  - **缓解**：`repo-hygiene.yml` 的 `fix` 作业已限定 `runner.environment == 'github-hosted'`（`ubuntu-latest`），默认 Docker `bridge` 网关（`172.17.0.1`）可通过 `host.docker.internal` 正常可达。
- **验证**：
  - `node --test .github/scripts/ci/review-openai-proxy.test.mjs` 覆盖不安全绑定地址拒绝，以及 `run-with-openai-proxy.sh` 剥离上游密钥并代理子进程请求的端到端行为。
  - `npx vitest run scripts/tests/qwen-repo-hygiene-workflow.test.js scripts/tests/workflow-size.test.js` 校验 `scan`/`fix` 零 `CI_DEV_BOT_PAT`、双 agent 步骤走代理、`publish` 零检出，以及真实的本地 git bundle 传输与裸仓推送流程。

## 验收标准

- `scan` 与 `fix` 作业中均不包含 `CI_DEV_BOT_PAT`，也不向 agent 步骤直接注入明文 `OPENAI_API_KEY`。
- `scan` 与 `fix` 均通过 `.github/scripts/ci/run-with-openai-proxy.sh`（`docker-bridge` 模式）运行 agent。
- `publish` 为独立作业，不检出仓库代码，对分支名/SHA/bundle 执行 fail-closed 校验并负责所有 PR 与 issue 写入。
- 代理单元测试与 repo-hygiene 工作流元测试全部通过。
