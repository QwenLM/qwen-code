# 将 Harness CI 与 pnpm Worktree Smoke 迁至自建 ECS Runner

[English](2026-12-14-harness-and-pnpm-smoke-ecs-routing.md) | [简体中文](2026-12-14-harness-and-pnpm-smoke-ecs-routing.zh-CN.md)

**状态：** 已在本 PR 实现（本地门禁与 `actionlint` 均已通过；真 ARM64 `ecs-qwen` 线上执行已在 PR #20515 的 `ecs-qwen-hz18-17` 与 `ecs-qwen-hz14-3` 实测通过）
**日期：** 2026-12-14

## 问题背景

`QwenLM/qwen-code` 当前每日合入 100+ PR，GitHub-hosted runner 资源持续紧张，有写权限维护者的 PR 经常排队等待数分钟才开始执行。对 `origin/main` 的审计表明，`ci.yml`（`classify_pr` 与 `pick_runner`）已正确将受信任作者（`OWNER`、`MEMBER`、`COLLABORATOR`）、同仓 PR、`push` 与 `merge_group` 路由至自建 ECS runner；但若干无凭据的 PR workflow 从未接入 ECS 池：

- `.github/workflows/harness-ci.yml`（`build-and-test`）始终固定在 `ubuntu-latest`（约 14 次/天）；且由于 `ci.yml` 将 `harness_only` PR 映射为 `github_ci_only`，只改 Harness/qwen 的维护者 PR 将全部构建、类型检查、单测与无头 E2E 算力都消耗在 hosted runner 上。
- `.github/workflows/pnpm-worktree-smoke.yml`（`install` 矩阵）的 `ubuntu-latest` 腿始终跑在 GitHub-hosted runner 上（PR 与 `main` 推送合计约 67–69 次/天）。

## 目标与范围边界

### 目标

- 将受信任的 `harness-ci.yml` 任务以及 `pnpm-worktree-smoke.yml` 的受信任 Linux（`ubuntu-latest`）腿迁至持久池 `["self-hosted", "linux", "x64", "ecs-qwen"]`，预计每日减少约 80–85 个 hosted Linux job。
- 为非受信任 fork PR、fork 仓库自身运行（`github.repository != 'QwenLM/qwen-code'`）以及 `vars.MAINTAINER_ECS_RUNNER_DISABLED == 'true'` 紧急开关保留 hosted 回退。
- 落实持久池卫生护栏：每 run 隔离 `HOME` 与 `COREPACK_HOME`、单 runner 共享 `XDG_DATA_HOME`、checkout 前属主修复与 Git 元数据重置、磁盘底线门禁，以及任务结束后的 Husky hooks 与隔离目录清理。
- 保持既有检查名（`Install (ubuntu-latest)`）、`scripts/tests/package-scripts.test.js` 锁定的 `pnpm-worktree-smoke.yml` 矩阵/并发组/路径过滤契约，以及 `.github/workflows/.ci-budget`（两个 workflow 维持 `1 20 0`）不变。

### 明确不在范围内

- **`ECS_RELEASE_HOST_RUNNER_ENABLED`（保持 `false`）**：仓库级 runner 普查（286 台）显示 `ecs-qwen-release-host` 为 0 台（组织级 runner API 因缺 `admin:org` 返回 `HTTP 403`，PR #20375 亦独立确认当前在线数为 0）。开启该开关会导致发布 OSS 任务无限排队；复用到 `ecs-qwen` 则违反 `docs/design/2026-10-16-release-jobs-off-hosted-pool.md` 规定的凭据隔离边界。
- **`.github/workflows/verify-landlock-helper.yml` 与 `.github/workflows/verify-session-scan-helper.yml`**：线上 runner 标签普查证实 240+ 台在线 `ecs-qwen-hz7..23` 节点的只读真实 CPU 架构均为 `ARM64`（`X64` 为人工添加的自定义标签）。将原生 `x64` 二进制校验发往 `["self-hosted", "linux", "x64", "ecs-qwen"]` 会落到 ARM64 机器上无法执行；且 `verify-landlock-helper.yml` 会执行 `sudo apt-get install` 与 `sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0`，不适合裸跑在共享持久节点上。
- **`.github/workflows/ci.yml` 路由逻辑**：对 PR #20271 的 `Classify PR` 完整日志（job `151450554454`）核查确认，其落到 hosted 源于显式传入 `DISPATCH_LINUX_RUNNER: hosted`，并非路由回归；改动 `ci.yml` 路由对日均 hosted 消耗减负为 0。本 PR 对 `.github/workflows/ci.yml` 的唯一改动仅是在 `HELPER_TESTS` 注册新拆出的兄弟路由测试文件。
- **`pnpm-worktree-smoke.yml` 的 macOS 与 Windows 腿**：继续保留在 `macos-latest` 与 `windows-latest`，因为仓库无 macOS ECS 池且当前在线 `ecs-win` 为 0 台。

## 实施方案

### 1. `.github/workflows/harness-ci.yml`

- 将 `build-and-test` 静态 `runs-on: 'ubuntu-latest'` 替换为本仓标准的受信任 PR ECS 表达式：
  - `github.repository == 'QwenLM/qwen-code'`
  - `vars.MAINTAINER_ECS_RUNNER_DISABLED != 'true'`
  - `github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository || contains(fromJSON('["OWNER","MEMBER","COLLABORATOR"]'), github.event.pull_request.author_association)`
  - 满足时解析为 `["self-hosted", "linux", "x64", "ecs-qwen"]`，否则回退 `["ubuntu-latest"]`。
- 保持 `timeout-minutes: 20` 不变（不触碰 `.ci-budget`）。
- 增加 `defaults.run.shell: 'bash'` 与自托管前后置步骤：
  1. `Isolate runner HOME (self-hosted)`：将 `HOME` 与 `USERPROFILE` 指向 `${RUNNER_TEMP}/qwen-harness-home-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}`，将 `COREPACK_HOME` 置于该每 run 目录内，并将 `XDG_DATA_HOME` 指向 `${RUNNER_TOOL_CACHE}/qwen-ci-data`。
  2. `Restore workspace ownership`：恢复 UID/GID 属主与写权限，并在每 run gitconfig 中登记 `$GITHUB_WORKSPACE` 为 `safe.directory`。
  3. `Recreate runner Git metadata`：紧接 `actions/checkout`（`persist-credentials: false`）前删除 `$GITHUB_WORKSPACE/.git`。
  4. Node 选择：`actions/setup-node` 仅在 `runner.environment == 'github-hosted'` 运行；`./.github/actions/self-hosted-node` 仅在 `runner.environment == 'self-hosted'` 运行。
  5. `Disk floor gate (self-hosted)`：运行 `bash .github/scripts/check-disk-floor.sh "${GITHUB_WORKSPACE}" "${RUNNER_TEMP:-/tmp}"`。
  6. `Install dependencies`：使用 `corepack pnpm install --frozen-lockfile --prefer-offline --reporter=append-only`。
  7. `Clean isolated HOME (self-hosted)`：`always() && runner.environment == 'self-hosted'` 调用 `.github/scripts/ci/reap-isolated-home.sh` 并带 `rm -rf` 回退。

### 2. `.github/workflows/pnpm-worktree-smoke.yml`

- 保持 `strategy.matrix.os`（`['ubuntu-latest', 'macos-latest', 'windows-latest']`）、`name: 'Install (${{ matrix.os }})'`、`concurrency`、`on.*.paths`、`timeout-minutes: 20` 以及三步 smoke 校验完全不变，确保 `scripts/tests/package-scripts.test.js` 的全部断言持续成立。
- 在 `runs-on` 中以 `matrix.os == 'ubuntu-latest'` 叠加上游仓库、紧急开关与受信任作者条件，其余场景（`macos-latest`、`windows-latest`、非受信任 fork PR、fork 仓库、开关关闭）全部回退至 `matrix.os`。
- 因三 OS 矩阵无 job 级默认 shell，为每个新增的 self-hosted `run:` 步骤显式声明 `shell: 'bash'`。
- 加入与上述一致的 checkout 前隔离、属主修复、Git 元数据重置、`persist-credentials: false` checkout、Node 分流与磁盘底线门禁。
- 在 `Ensure bootstrap keeps the worktree clean` 之后新增 `Clean isolated HOME and Husky hook config (self-hosted)`（`if: "${{ always() && runner.environment == 'self-hosted' }}"`）：清除 `$GITHUB_WORKSPACE/.git/config` 中的本地 `core.hooksPath`、删除 `$GITHUB_WORKSPACE/.husky/_`，并回收/删除每 run 隔离 `HOME`。

## 设计决策与依据

- **吞吐量策略而非安全边界**：在 `pull_request` 事件下，GitHub 执行的是 PR 自身分支的 workflow 文件。`author_association` 与 `head.repo.full_name` 条件用于将受信任负载导流到持久池并让非受信任 fork 默认留在 hosted，与 `ci.yml`、`tui-parity.yml`、`serve-ab.yml` 一致；两个 workflow 均无 secrets（`permissions: contents: read`）。
- **选择 `["self-hosted", "linux", "x64", "ecs-qwen"]` 而非 `["self-hosted", "linux", "arm64"]`**：`hz12`/`hz13` 上有 5 台在线机器仅带 `ARM64` 与 `ecs-review` 标签而不含 `ecs-qwen`。显式请求 `ecs-qwen` 可避免 PR 构建抢占专用审查机，并与同类受信任 PR 车道保持一致。
- **每 run `HOME` + `COREPACK_HOME` 搭配单 runner `XDG_DATA_HOME`**：`pnpm-store.yml` 已记录共享 `$HOME/.cache/node/corepack` 残留不完整缓存会触发 `MODULE_NOT_FOUND` 瞬死，且 `packages/qwen/src/legacy-transcript/legacy-paths.ts` 默认读取 `os.homedir()`。每 run 隔离 `HOME`/`COREPACK_HOME` 同时将 `XDG_DATA_HOME` 指向 `${RUNNER_TOOL_CACHE}/qwen-ci-data`（已由 `ci.yml` 的 `lint_and_static` 在各 runner 持续预热），既杜绝 corepack 损坏，又避免冷拉 2376 个包。
- **裸机 ECS 上不额外注入 `NODE_USE_ENV_PROXY=1`**：本机 Node v22.23.4 实测 `corepack` 通过 `globalThis.fetch` 下载，未设 `NODE_USE_ENV_PROXY=1` 时忽略 `HTTP_PROXY` 直连，与 `ci.yml` `lint_and_static` 在裸机 ECS（如 `lint-hz17` 约 1.5s 完成 corepack 解析）的行为一致。对于已预置 `NODE_USE_ENV_PROXY=1` 的机器（`hz21`/`hz23`），本机在 Node v22.23.4 + 代理环境变量 + `NODE_USE_ENV_PROXY=1` 下实跑 `harness-ci.yml` 全部构建、类型检查、单测与无头 E2E 均通过，因为 `packages/qwen/e2e/helpers/sandbox.ts` 白名单仅继承 `INHERITED_ENV = ['PATH', 'LANG', 'LC_ALL', 'TERM']` 并剥离了 `NODE_USE_ENV_PROXY`。
- **`pnpm-worktree-smoke.yml` 显式清理 Husky hooks**：在干净仓库执行 `node scripts/setup-worktree.js` 会将 `core.hooksPath = .husky/_` 写入 `.git/config` 并生成 `.husky/_/*`。如 `scripts/tests/trusted-workflow-run-runners.test.js` 所述，持久池残留的 Git hooks 配置会危及未清 `.git` 的后续作业；在 porcelain 干净校验之后以 `always()` 步骤清理该残留，既不削弱 smoke 测试，又切断跨作业污染。
- **不接入 `ecs-qwen-ephemeral` 且不为 hosted 腿加 `pnpm-store-cache`**：非受信任 fork PR 留在 `ubuntu-latest`，避免挤占仅 14 槽位的 ephemeral 池，也避免把 `timeout-minutes` 改为表达式导致 `.ci-budget` 增长；hosted 腿不加 `pnpm-store-cache`，避免把 `pnpm-store-triage-*` 挤出 10 GB 仓库 cache 上限。

## 约束与风险

- **受信任 Linux 运行的架构与缓存语义变化**：由于在线 `ecs-qwen` 节点物理架构为 ARM64，`Install (ubuntu-latest)` 与 `harness-ci.yml` 在受信任场景下实际运行于 Linux ARM64（与 `LINUX_RUNNER_FLEET=arm64` 的主 `ci.yml` 一致）。当 `pnpm-lock.yaml` 未变动时，`setup-worktree.js` 通过 `--offline` 命中单 runner 热 store 而不再全量冷下载；当 `pnpm-lock.yaml` 新增依赖时则依次覆盖 `--offline` 与 `--prefer-offline` 回退路径。全量冷装与 x64 覆盖仍由 hosted macOS、Windows 与非受信任 fork PR 保持。
- **回滚方式**：将仓库变量 `MAINTAINER_ECS_RUNNER_DISABLED` 设为 `true` 即可在不改代码的情况下立即将两条 workflow 全部回退到 `ubuntu-latest`。
- **Workflow 体积棘轮**：补齐持久池卫生护栏后，`pnpm-worktree-smoke.yml` 增至 `7060` 字节（超过 `2489 + 4096` 容差），`harness-ci.yml` 增至 `5358` 字节；本 PR 同步更新 `.github/workflows/.size-baseline` 中这两项记录。

## 涉及文件

- `.github/workflows/harness-ci.yml`
- `.github/workflows/pnpm-worktree-smoke.yml`
- `.github/workflows/ci.yml`
- `.github/workflows/.size-baseline`
- `.github/scripts/ci-runner-routing.harness-pnpm-smoke.test.mjs`
- `scripts/tests/qwen-runner-checkout-workflow.test.js`
- `docs/design/2026-12-14-harness-and-pnpm-smoke-ecs-routing.md`
- `docs/design/2026-12-14-harness-and-pnpm-smoke-ecs-routing.zh-CN.md`

## 验证计划与验收标准

### 验收标准

1. 在 `QwenLM/qwen-code` 上，受信任 `pull_request`（同仓 head 或 `OWNER`/`MEMBER`/`COLLABORATOR`）、`push`（`pnpm-worktree-smoke.yml`）与 `workflow_dispatch` 均将 `harness-ci.yml` 及 `pnpm-worktree-smoke.yml` 的 `ubuntu-latest` 腿解析至 `["self-hosted", "linux", "x64", "ecs-qwen"]`。
2. 非受信任 fork PR、fork 仓库及 `MAINTAINER_ECS_RUNNER_DISABLED=true` 均回退至 `ubuntu-latest`；`pnpm-worktree-smoke.yml` 的 `macos-latest` 与 `windows-latest` 在任意条件下均保持 `macos-latest` 与 `windows-latest`。
3. 两条作业均满足 `Isolate runner HOME` → `Restore workspace ownership` → `Recreate runner Git metadata` → `Checkout (persist-credentials: false)` → 互斥 Node 设置 → `Disk floor gate` → 业务步骤 → `always()` 清理的顺序，且 `pnpm-worktree-smoke.yml` 每个新增 self-hosted bash 步骤均显式声明 `shell: 'bash'`。
4. `pnpm-worktree-smoke.yml` 的清理步骤在成功与失败路径下均清除 `core.hooksPath`、`.husky/_` 与隔离 `HOME`，在 `.git` 不存在时仍幂等返回退出码 `0`。
5. 全部 workflow 契约、路由、checkout 卫生、预算、体积棘轮与格式化门禁在本地与 PR CI 均通过。

### 验证步骤

- `actionlint .github/workflows/harness-ci.yml .github/workflows/pnpm-worktree-smoke.yml .github/workflows/ci.yml`
- `node .github/scripts/check-ci-budget.mjs`
- `bash .github/scripts/check-workflow-size.sh`
- 对 `77b7fea67ec6..HEAD` 运行 `.github/scripts/check-test-file-size.mjs` 的 `measure` / `evaluateTestFileSizes`
- `node --test .github/scripts/ci-runner-routing.harness-pnpm-smoke.test.mjs`
- `node --test .github/scripts/check-test-file-size.test.mjs .github/scripts/check-lint-gate-freshness.test.mjs .github/scripts/check-ci-budget.test.mjs .github/scripts/harness-skip-parity.test.mjs .github/scripts/check-reusable-workflow-permissions.test.mjs`
- `npx vitest run --config ./scripts/tests/vitest.config.ts --coverage.enabled=false scripts/tests/qwen-runner-checkout-workflow.test.js scripts/tests/ci-platform-lanes.test.js scripts/tests/package-scripts.test.js scripts/tests/workflow-size.test.js scripts/tests/trusted-workflow-run-runners.test.js`
- 对全部改动文件运行 `npx prettier --check` 与 `npx eslint`
- PR CI 上实时验证 `harness-ci.yml` 与 `pnpm-worktree-smoke.yml` 在在线 ARM64 `ecs-qwen` 节点跑通

## 后续工作

- 若后续需将 `verify-landlock-helper.yml` / `verify-session-scan-helper.yml` 的 `x64` 腿迁离 hosted，需先配备真 x64 Linux runner（或容器化且免改宿主机 `sysctl` 的执行方案）；`verify-session-scan-helper.yml` 的 `arm64-linux` 单腿（约 99 次/天）可在确认持久 ECS 上 Rust 工具链隔离方案后独立评估。
- 在开启 `ECS_RELEASE_HOST_RUNNER_ENABLED` 前需先上线 `ecs-qwen-release-host` 专用 runner；另需处理当前零在线 `ecs-win` 池导致夜间 Windows CI 持续排队卡死的问题。
