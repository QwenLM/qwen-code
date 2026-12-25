# 跨工作流冗余构建去重

[English](2026-12-25-ci-workflow-build-dedup.md) | [简体中文](2026-12-25-ci-workflow-build-dedup.zh-CN.md)

状态：已实现

## 问题背景

针对最近 119 个 PR 的实证 CI 审计表明，多个并行的 GitHub Actions 工作流在重复执行全量 TypeScript 与 CLI 打包构建，成倍放大了共享 ECS 池上的 Runner 耗时和 CPU/内存争用：

1. **`.github/workflows/sdk-java.yml`**：在每次 `full` 档运行中（经由 `managed-agent-gate.yml` 的维护者审批、每日定时任务、手动触发以及 `release-sdk-java.yml`），共有 **10 个并发作业执行**各自独立运行未设置 `QWEN_SKIP_PREPARE=1` 的 `corepack pnpm install --frozen-lockfile --prefer-offline --reporter=append-only`，从而触发 10 次全仓库 `prepare` 构建（`npm run build && npm run bundle`）：
   - `mysql-integration` × 4（`unit-1`、`unit-2`、`integration`、`persistence`）
   - `hosted-harness-mysql` × 4（`workspace`、`runtime-relay`、`workflow-extensions`、`public-workspace`）
   - `hosted-failover-e2e` × 1
   - `event-transport-multi-node` × 1
2. **`.github/workflows/web-shell-managed-host.yml`**：在 `origin/main` 上，该工作流的 `paths` 触发规则已经排除了 `**/*.md`、`**/*.test.*`、`**/*.spec.*`、`**/__tests__/**` 与 `**/__snapshots__/**`；但只要 PR 修改了 `packages/web-shell/client/**`，它仍然会从零重新构建 `@qwen-code/qwen-code-core`、`@qwen-code/acp-bridge`、`@qwen-code/sdk-protocol` 与 `@qwen-code/sdk`，即便这 4 个上游工作区相对 `main` 毫无变动且已被 `ci.yml` 缓存。
3. **`.github/workflows/harness-ci.yml`**：当前对 `packages/serve/**` 或 `packages/settings/**` 下的任意修改都会触发构建与测试，其中包括 1,343 个单元测试、spec、快照与 Markdown 文件——这些文件不会被 `@qwen-code/qwen-code-next` 导入，且已由 `ci.yml` 的 `full` 档完成构建、类型检查与测试。

## 目标与非目标

### 目标

- 在 `sdk-java.yml` 的每次 `full` 档运行中，只构建**一次**工作区 `dist/` 产物与 `dist/cli.js`（从 10 次降为 1 次），同时保持 `fast` 档完全不受影响。
- 在 `sdk-java.yml` 的 `build-cli-bundle` 作业以及 `web-shell-managed-host.yml` 的非 `push` 事件中，以只读方式复用 `ci.yml` 已有的内容寻址构建缓存（`qwen-dist-v1-*` 与 `qwen-build-v4-*`），在哈希不匹配、哨兵产物缺失或缓存损坏时严格 fail-closed 回退到本地完整构建。
- 在 `harness-ci.yml` 中仅排除 `packages/serve/**` 与 `packages/settings/**` 下的非运行时测试、快照与 Markdown 路径，绝不削弱 `packages/qwen/**` 与 `packages/harness/**` 的校验覆盖。
- 完整保留所有工作流权限、ECS Runner 路由规则、检出前清理、CI 预算与既有元测试契约，仅同步上调大小棘轮要求本 PR 更新的那一条 `.size-baseline` 记录（见风险章节）。

### 非目标

- 不修改 `.github/workflows/ci.yml`、`.github/workflows/managed-agent-gate.yml`、PR 分类脚本或 `packages/web-shell/*`（由同批其他 CI 优化 PR 负责）。
- 不改动 `.github/workflows/.ci-budget`；除棘轮要求在同一 PR 内同步上调的那一行 `sdk-java.yml` 记录外，不改动 `.github/workflows/.size-baseline` 的任何其他条目。
- 不从 `sdk-java.yml` 或 `web-shell-managed-host.yml` 回写 `ci.yml` 的构建缓存（两者均只调用只读的 `actions/cache/restore`）。

## 设计方案

### 1. 在 `sdk-java.yml` 中引入统一上游作业 `build-cli-bundle`

- 新增 `build-cli-bundle` 作业，条件为 `if: "${{ inputs.tier != 'fast' }}"`，沿用与其他 `full` 档作业完全一致的 ECS 池路由表达式、`DISK_FLOOR_MIN_FREE_KB: '8388608'`、检出前环境清理（`*sdk_java_restore_workspace`、`*sdk_java_clean_stale_qwen`、`Recreate runner Git metadata`）以及 `actions/checkout` ref 固定策略。
- `test` 与 `flyway-migrations` 不依赖 `build-cli-bundle`，因此 `tier == 'fast'` 不增加任何作业或延迟。
- `build-cli-bundle` 内部流程：
  1. 以 `QWEN_SKIP_PREPARE: '1'` 和既有 3 次瞬态重试循环运行 `corepack pnpm install --frozen-lockfile --prefer-offline --reporter=append-only`。
  2. 检测当前检出提交是否存在 `.github/scripts/ci/build-cache-key.sh` 与 `scripts/ci-build-cache.mjs`（以兼容 `release-sdk-java.yml` 检出的旧版不可变发布 tag）。存在时只读恢复 `ci.yml` 的拆分缓存（`qwen-dist-v1-*`）与整树缓存（`qwen-build-v4-*`），再执行 `node scripts/ci-build-cache.mjs build .qwen-build-cache`；不存在时回退执行 `npm run build && npm run bundle`。
  3. 校验 `dist/cli.js` 非空，将构建产物打包为 `${RUNNER_TEMP}/sdk-java-built-tree.tar.xz`（优先使用 `node scripts/ci-build-cache.mjs paths`，旧 tag 回退使用 `git ls-files`），并上传为 `sdk-java-built-tree` 制品（`compression-level: 0`、`retention-days: 1`）。
- 4 个下游消费作业（`mysql-integration`、`hosted-harness-mysql`、`hosted-failover-e2e`、`event-transport-multi-node`）统一声明 `needs: ['build-cli-bundle']`，下载并解压 `sdk-java-built-tree`（同时校验 `test -s dist/cli.js`）：
  - `mysql-integration`、`hosted-harness-mysql` 与 `hosted-failover-e2e` 因运行时需要 `tsx`/`vitest`，仍保留 `corepack pnpm install`，但改为设置 `QWEN_SKIP_PREPARE: '1'`（约 30 秒替代约 5 分钟）。
  - `event-transport-multi-node` 仅启动 `node dist/cli.js` 并运行零外部依赖脚本（`choose-rocketmq-ports.mjs`、`check-failsafe-reports.js`），因此完全移除 `pnpm install`。
  - 由于 `sdk-java-built-tree` 打包了完整工作区 `dist/` 树（`dist/`、`packages/core/dist`、`packages/serve/dist`、`packages/cli/dist`、`packages/channels/email/dist` 等），所有跨包消费者（`run-managed-pr-watch-e2e.mjs`、`run-managed-local-smoke.mjs`、`hosted-channel-fault-driver.ts`、`HostedDeliverableEndToEndTest` 以及 `tool-v3-interop-server.mjs`）都能直接获得所需产物。
- 工作流权限保持 `permissions: { contents: 'read' }` 不变。

### 2. 在 `web-shell-managed-host.yml` 中 Fail-Closed 复用上游构建缓存

- 实证审计确认 `origin/main` 上的 `web-shell-managed-host.yml` 已经排除了 `**/*.md`、`**/*.test.*`、`**/*.spec.*`、`**/__tests__/**` 与 `**/__snapshots__/**`。
- 在 `github.event_name != 'push'` 条件下，在 4 个上游 `Build ...` 步骤前新增只读缓存恢复步骤：
  1. 运行 `.github/scripts/ci/build-cache-key.sh`（不触发额外 `BASE_SHA` fetch）计算 `parts`、`key` 与 `fallback`。
  2. 从 `qwen-dist-v1-${{ runner.os }}-core-<hash>` 恢复 `packages/core/dist`，并从 `qwen-build-v4-*` 恢复 `.qwen-build-cache`。
  3. 运行 `.github/scripts/ci/restore-workspace-dists.mjs .qwen-build-cache`：复用 `scripts/ci-build-cache.mjs` 的 `hashWorkspaces()` 重算包含传递依赖在内的精确 SHA-256 哈希，校验归档路径安全性，仅解压哈希精确匹配的上游 `dist/` 目录（`acp-bridge`、`sdk-protocol`、`sdk-typescript` 以及辅助的 `acp-protocol` 与 `network-policy`），检查非空哨兵文件（`index.js` / `index.d.ts` / `daemon/index.js` / `index.mjs`），并向 `GITHUB_OUTPUT` 写入 `core_hit`、`acp_bridge_hit`、`sdk_protocol_hit` 与 `sdk_hit`。
  4. 为 4 个既有上游 `Build ...` 步骤分别加上 `steps.cached_dists.outputs.<key> != 'true'` 条件，保留原有步骤名、命令、构建顺序与产物校验逻辑（无需改动 `scripts/tests/web-shell-managed-host-workflow.test.js` 即可完全兼容通过）。
- 在 `push: main` 事件中跳过缓存恢复，使全部输出为空（满足 `!= 'true'`），确保合入后的主干见证始终全量干净构建。
- 任意哈希不匹配、哨兵缺失、路径穿越条目或归档损坏都会由 `restore-workspace-dists.mjs` 输出告警、清理半成品目录并返回 `false`，回退至原 `pnpm --filter ... build` 步骤。

### 3. 在 `harness-ci.yml` 中按目录精确排除测试与文档路径

- 在 `on.pull_request.paths` 末尾追加严格限定在 `packages/serve/**` 与 `packages/settings/**` 下的有序排除规则：
  - `!packages/serve/**/*.md`、`!packages/serve/**/*.test.*`、`!packages/serve/**/*.spec.*`、`!packages/serve/**/__tests__/**`、`!packages/serve/**/__snapshots__/**`
  - `!packages/settings/**/*.md`、`!packages/settings/**/*.test.*`、`!packages/settings/**/*.spec.*`、`!packages/settings/**/__tests__/**`、`!packages/settings/**/__snapshots__/**`
- 静态检索已证实 `packages/serve/` 与 `packages/settings/` 中不存在非测试代码导入测试/spec/快照文件或读取 `.md` 文件的情况。
- 刻意**不对** `packages/qwen/**` 与 `packages/harness/**` 添加排除规则：一方面 `ci.yml` 对 `harness_only` PR 会跳过 TS 构建与测试（`harness-ci.yml` 是它们唯一的测试与类型检查门禁），另一方面 `packages/harness/core/src/skills/builtin/*/SKILL.md` 属于运行时内置资产。

## 风险与缓解

| 风险                                                                        | 缓解措施                                                                                                                                                                                                                                           |
| --------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `release-sdk-java.yml` 检出的历史发布 tag 尚无 `scripts/ci-build-cache.mjs` | `build-cli-bundle` 先探测脚本存在性，不存在时回退为 `npm run build && npm run bundle` 及基于 `git ls-files` 的打包列表。                                                                                                                           |
| `web-shell-managed-host.yml` 命中过期或损坏缓存导致跳过必要构建             | `restore-workspace-dists.mjs` 逐包比对传递依赖 SHA-256 哈希、拒绝危险归档路径、检查非空哨兵文件，遇异常一律 fail-closed 输出 `false`。                                                                                                             |
| `hosted-harness-mysql` 失败阻塞 `hosted-failover-e2e`                       | `hosted-failover-e2e` 仅依赖 `build-cli-bundle`，不依赖 `hosted-harness-mysql`（已由 `scripts/tests/hosted-process-ci.test.js` 锁定）。                                                                                                            |
| 触发工作流大小棘轮或 PR CI 预算门禁                                         | `sdk-java.yml` 超出其记录基线 6,833 B，越过棘轮 +4,096 B 裕量，因此本 PR 同步更新它在 `.size-baseline` 中的那一行（177,512 → 184,345）；`harness-ci.yml`（+969 B）与 `web-shell-managed-host.yml`（+3,534 B）仍在裕量之内，`.ci-budget` 未作修改。 |

## 验证计划与验收标准

- 纯 Node 单元测试与工作流契约测试全部通过：
  - `node --test .github/scripts/ci/restore-workspace-dists.test.mjs`
  - `node --test .github/scripts/check-reusable-workflow-permissions.test.mjs`
  - `node --test .github/scripts/ci-runner-routing.test.mjs`
  - `node --test .github/scripts/ci-runner-routing.harness-pnpm-smoke.test.mjs`
  - `node --test .github/scripts/harness-skip-parity.test.mjs`
  - `node --test .github/scripts/check-ci-budget.test.mjs`
- 工作流静态检查与守卫全部通过：
  - `bash .github/scripts/check-workflow-size.sh`
  - `node .github/scripts/check-ci-budget.mjs`
  - `node .github/scripts/check-test-file-size.mjs --base origin/main --head HEAD`
  - 对所有变更工作流、脚本与测试文件运行 `actionlint`、`yamllint` 与 `node --check`
- 更新后的 Vitest 工作流元测试（`sdk-java-workflow.test.js`、`hosted-process-ci.test.js`、`qwen-runner-checkout-workflow.test.js`）保持契约同步并通过语法检查，且 `web-shell-managed-host-workflow.test.js` 保持未改动并完全兼容。
