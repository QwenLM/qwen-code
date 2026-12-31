# Finalize Release 与 Java SDK 发布凭据隔离设计（Batch 4 — Slice 2）

[English](2026-12-30-batch4-finalize-and-java-sdk-isolation.md) | [简体中文](2026-12-30-batch4-finalize-and-java-sdk-isolation.zh-CN.md)

状态：已实现（#19346 Batch 4 Slice 2；承接 #22242；关联 #20564）
日期：2026-12-30

## 问题背景

在 Batch 4 Slice 1（#22242）将 TypeScript 与 Python SDK 的构建与 `production-release` 发布拆分后，仍有两条高价值发布工作流把不可信依赖安装、构建/测试或 LLM 调用与生产发布凭据混在同一个作业中：

1. **`.github/workflows/finalize-release.yml`** 将 `pnpm install` / `npm run postinstall` / `npm run generate`、AI Release Notes 生成（持 `OPENAI_API_KEY` 处理外部 PR 标题与正文）以及 `CHANGELOG.md` 重生成，与持有 `CI_BOT_PAT`、`CI_REVIEW_BOT_PAT`、`CI_DEV_BOT_PAT` 的 `production-release` 发布步骤留在同一个作业里。
2. **`.github/workflows/release-sdk-java.yml`** 将 Maven 验证、`corepack pnpm install`（含工作区生命周期脚本）、`npm run build`、`npm run bundle` 与 Java daemon E2E 套件全部放在进入 `production-release` 并持有 `MAVEN_GPG_PRIVATE_KEY`、`MAVEN_GPG_PASSPHRASE`、`CENTRAL_USERNAME`、`CENTRAL_PASSWORD` 和 `contents: write` 的单个 `release` 作业中执行。

## 目标与范围边界

### 范围内

- 将 **`.github/workflows/finalize-release.yml`** 拆分为三个托管 `ubuntu-latest` 作业，同时原样保留触发门控与并发组：
  - **`prepare`**（零 checkout、无 `production-release`、零 bot PAT、零 `OPENAI_API_KEY`）：校验稳定版 `vX.Y.Z` tag，通过 GitHub API 解析不可变 `release_sha` 与 `previous_tag`，仅使用 `GITHUB_TOKEN` 预拉取 GitHub 自动生成的 release notes（全流程唯一因 `POST /releases/generate-notes` 接口要求声明 `contents: write` 的作业，零仓库代码执行），生成 `SHA256SUMS` 并上传 `finalize-release-input`。
  - **`draft`**（`permissions: contents: read` + `pull-requests: read`、无 `production-release`、零 bot PAT）：检出 `release_sha`（`persist-credentials: false`）并核验 `HEAD == release_sha`，执行 `--ignore-scripts` 依赖安装与 root `postinstall`/`generate`，校验 `finalize-release-input` 摘要，以只读 `GITHUB_TOKEN` + `OPENAI_API_KEY` 运行 `scripts/generate-release-notes.js --generated-notes-file=...`，提取 squash-merge PR 编号（`released-prs.txt`），使用 `scripts/generate-changelog.js --override-tag=... --override-notes-file=...` 渲染 `CHANGELOG.md`，写入 `SHA256SUMS` 并上传 `finalize-release-artifacts`。
  - **`publish`**（`environment: production-release`、零 `actions/checkout`、零 Node/npm/LLM 执行、零 `OPENAI_API_KEY`）：fail-closed 校验候选元数据与 `SHA256SUMS`（拒绝额外文件、软链接与非数字 PR 编号），更新 GitHub Release 说明、幂等发表 PR 发布版本评论、仅在 `CHANGELOG.md` 变更时在禁用 hooks 的临时浅克隆中校验 `release_sha` 并推送（兼容重跑失败作业的幂等检查），再使用隔离 `GH_CONFIG_DIR` 的既有 bot PAT 创建、批准并开启发布 PR 自动合并。
- 为 `scripts/generate-release-notes.js` 新增向后兼容参数 `--generated-notes-file`，为 `scripts/generate-changelog.js` 新增向后兼容参数 `--override-tag` / `--override-notes-file`。
- 将 **`.github/workflows/release-sdk-java.yml`** 拆分为 `prepare -> java_checks -> verify_release -> publish`：
  - **`verify_release`**（`permissions: contents: read`、无 `production-release`、零 Maven Central / GPG 密钥）：检出并核验 `release_sha`，执行 `mvn clean verify -Dgpg.skip=true`、`corepack pnpm install`、`npm run build`、`npm run bundle`、`npx tsx scripts/run-java-daemon-sdk-e2e.ts` 与干净工作区检查，并上传覆盖 `pom.xml` 及已验证 JAR/sources/javadoc 产物的 SHA-256 清单。
  - **`publish`**（`if: ${{ !inputs.dry_run }}`、`environment: production-release`、`permissions: contents: write`、零 Node/pnpm/E2E/单测执行）：校验候选 SHA 与产物清单摘要，确认检出 `pom.xml` 与已验证清单逐字节一致，复核 tag 未被篡改，以 `core.hooksPath=/dev/null` 与 `--no-verify` 推送附注 tag，运行 `mvn -DskipTests -Dcheckstyle.skip=true -Djacoco.skip=true deploy` 完成签名与 Maven Central 发布，轮询可用性并创建 GitHub Release。
- 遵循当前部署约束（无法使用 GitHub App），继续沿用既有 bot PAT（`CI_BOT_PAT`、`CI_REVIEW_BOT_PAT`、`CI_DEV_BOT_PAT`）并通过严格作业边界实现隔离。
- 扩展 `scripts/tests/release-sdk-credential-isolation.test.js`（结构化隔离断言、真实 bash fail-closed 摘要/软链/非法 PR 编号测试、真实 `git` 推送 `CHANGELOG.md` 测试以及脚本参数单测），同步更新既有工作流契约测试与 `.github/workflows/.size-baseline`。

### 范围外

- Desktop 与 Live Host 签名证书从构建作业剥离（`desktop-release.yml`、`live-host-release.yml`）：作为 Batch 4 Slice 3 在 #20564 下推进。
- `release.yml` / companion / Chrome 扩展摘要绑定以及 preview 与 production 的独立 GitHub Environment 与云 IAM 角色隔离：作为 Batch 4 Slice 4 在 #20564 下推进。

## 设计决策与依据

1. **`finalize-release.yml` 采用三作业拆分以保持 `draft` 不含任何写权限**：GitHub REST 接口 `POST /repos/{owner}/{repo}/releases/generate-notes` 虽然只渲染文本却强制要求 `contents: write`。将该单次调用隔离到零 checkout 的 `prepare` 作业中，使运行依赖安装和 LLM 总结外部 PR 文本的 `draft` 作业保持只读且零 bot PAT。因此 `draft` 声明 `contents: read` 以及 `generate-release-notes.js` 通过 GraphQL 读取 PR 描述与标签所必需的 `pull-requests: read`：base 版本通过不受作业 `permissions` 约束的 `CI_BOT_PAT` 获得该读取能力，若省略该权限则步骤失败，且因其为 `continue-on-error` 会静默丢失 AI release notes。
2. **`generate-changelog.js` 支持内存级 Release Notes 覆盖**：此前 `generate-changelog.js` 必须排在 `gh release edit` 之后才能从 GitHub Releases API 读回刚更新的 AI Release Notes。新增 `--override-tag` / `--override-notes-file` 后，`draft` 无需写 GitHub 也不需持有 `CI_BOT_PAT` 即可渲染完全一致的 `CHANGELOG.md`，同时兼容旧分支回退。
3. **`finalize-release.yml` 的零 checkout `publish`**：`publish` 通过作业级 `GH_REPO` 调用全部 `gh` 命令，仅在 `changelog_changed == 'true'` 时临时创建禁用 hooks 的浅克隆并核验 `HEAD == release_sha`（失败重跑时允许已落地的同内容 changelog 提交），使用一次性主机限定 credential helper 执行 `--no-verify` 推送。
4. **`release-sdk-java.yml` 中 dry-run 永不进入 `production-release`**：将 Maven verify、pnpm 安装、CLI 构建打包和 Java daemon E2E 移入只读 `verify_release` 后，`dry_run: true` 可在不触达 `production-release` 和 Maven Central / GPG 密钥的情况下完成全部验证，与 Batch 4 Slice 1（#22242）保持一致。

## 约束与残余风险

- `finalize-release.yml` 的 `publish` 信任 `draft` 产出的已校验 `release-notes.md`、`CHANGELOG.md` 和纯数字 PR 编号；若 `draft` 被攻破可能影响文案内容，但无法读取或滥用 `CI_BOT_PAT`、`CI_REVIEW_BOT_PAT` 或 `CI_DEV_BOT_PAT`。
- `release-sdk-java.yml` 的 `publish` 仍需调用 `mvn deploy` 通过 `maven-gpg-plugin` 与 `central-publishing-maven-plugin` 对受保护 `main` 上的 `release_sha` 执行签名和发布，但已彻底将 Node/pnpm/E2E/单元测试移出签名 VM。

## 验证计划与验收标准

- `scripts/tests/release-sdk-credential-isolation.test.js` 覆盖 TypeScript SDK、Python SDK、`finalize-release.yml` 与 `release-sdk-java.yml`，包括真实 bash fail-closed 摘要/软链/非法 PR 编号测试、真实 `git` changelog 推送测试，以及 `--generated-notes-file` 和 `applyReleaseNotesOverride` 单元测试。
- 既有测试套件（`ai-release-notes-workflow.test.js`、`release-sdk-workflow.test.js`、`downstream-release-runners.test.js`、`sdk-java-workflow.test.js`、`release-concurrency-groups.test.js`、`generate-release-notes.test.js`、`workflow-size.test.js`）全部通过。
- `actionlint`、`yamllint`、`.github/scripts/check-workflow-size.sh`、`.github/scripts/check-ci-budget.mjs` 与 `.github/scripts/check-reusable-workflow-permissions.test.mjs` 全部通过。
