# Main CI 瞬态 Maven 传输故障分类

[English](2026-12-26-main-ci-maven-transfer-failures.md) | [简体中文](2026-12-26-main-ci-maven-transfer-failures.zh-CN.md)

## 问题背景

当 `main` 分支上被监控的 Java 工作流（`SDK Java` 或 `Managed Agent gate`）在 `run:` 步骤中遭遇 Maven 上游仓库瞬态网络故障（例如 HTTP `503`、`429`、`502`、`504`、`Read timed out`、`Connection reset` 或响应体截断）时，GitHub Actions 只会产出通用的退出码注释（`Process completed with exit code 1.`），在自托管 `sdk-java.yml` 分支上则额外附带延迟退出套件标记（`Maven suite '<stage>' failed with status 1`）。

在 `.github/workflows/main-ci-failure-issue.yml` 中，`Detect infrastructure-only failures` 步骤目前只用 `INFRA_FAILURE_SIGNATURES` 匹配 check-run 注释（外加一条 E2E 产物下载重试超时特判）。Maven 的错误输出不会进入注释，因此 `infra_only` 始终为 `false`，工作流会对一次瞬态网络抖动创建 bug/autofix issue，而不是走既有的一次性重跑路径。

## 目标与非目标

### 目标

- 将第 1 次尝试中仅因瞬态 Maven 构件或元数据下载故障而失败的 job 识别为 `infra_only=true`，使 `main-ci-failure-issue.yml` 将其路由到既有的 `rerun_infra` 作业。
- 保持所有失败即关闭（fail-closed）不变量：第 2 次及之后尝试、混合失败（一个瞬态下载故障加一个真实代码/测试失败）、确定性 HTTP `400`/`401`/`403`/`404` 响应、编译/测试/Checkstyle/SpotBugs 失败以及日志缺失都必须继续返回 `infra_only=false`。
- 保持 `INFRA_FAILURE_SIGNATURES` 与 `.github/workflows/qwen-autofix.yml` 逐字节一致，且不增加额外 GitHub API 调用，也不在 `rerun_infra` 中执行仓库代码。

### 非目标

- 放宽 `main-ci-failure-issue.yml` 与 `qwen-autofix.yml` 共用的 `INFRA_FAILURE_SIGNATURES` 列表。
- 在 Java 工作流步骤内增加盲目的 Maven 重试循环（那样也会拖慢确定性编译失败的反馈）。
- 在未固定版本的 Maven 车道上依赖 `MAVEN_ARGS` 重试参数。

## 设计决策与依据

### 复用已下载的 job 日志（`actions/jobs/<id>/logs`）

`Download failed job logs` 步骤在 `Detect infrastructure-only failures` 之前已经把每个失败 job 的完整日志写入 `${RUNNER_TEMP}/failed-logs/${job_id}.log`。直接复用该文件避免了在每次普通失败上额外执行 `gh run view --log-failed` 下载，也消除了子进程继承分类 `while` 循环标准输入的风险。

对本仓库真实 Java job 的 `actions/jobs/<id>/logs` 实测得到的线上格式事实如下：

- 真实日志不包含 `##[section]` 标记；`gh run view --job <id> --log-failed` 会把每一行都标为 `UNKNOWN STEP`，且同样返回整份 job 日志。
- 真实日志不仅在首字节携带 UTF-8 BOM（`\uFEFF`），在长日志的约 1 MiB 分块边界处也会再次出现 BOM。
- 多行 action `with:` 参数（如 `actions/setup-java` 的 `cache-dependency-path` 和 `actions/upload-artifact` 的 `path`）没有前导 ISO-8601 时间戳。
- 自托管 `sdk-java.yml` 步骤会将退出推迟到 Maven 缓存回写之后，在 `##[error]Process completed with exit code <N>.` 前紧邻输出 `##[error]Maven suite '<stage>' failed with status <N>`，且同一份日志尾部还包含 `if: always()` 上传/收尾步骤。

### 失败即关闭分类器契约（`.github/scripts/ci/maven-transfer-failure.mjs`）

分类器为无第三方依赖的 Node 辅助脚本（仅使用 `node:fs` 与 `node:url`），在 `Detect infrastructure-only failures` 中先以 `grep -aqF 'BUILD FAILURE'` 预筛（并重定向 `</dev/null`）后再调用。仅当以下条件全部成立时才返回 `true`（退出码 `0`）：

1. `job.steps` 至少包含一个 `conclusion === 'failure'` 的步骤，且没有任何 `conclusion === 'cancelled'` 或 `'timed_out'` 的步骤。
2. 剥离行尾 `\r`、行首 `\uFEFF`、ANSI 转义序列与可选 ISO 时间戳后，`##[error]Process completed with exit code <N>.` 标记的数量严格等于 `conclusion === 'failure'` 的步骤数。
3. 对每个以该退出标记结尾的失败步骤分段：
   - 分段包含 `[INFO] BUILD FAILURE` 及其之前的 `[INFO] Scanning for projects...`，且该扫描标记及之后不再出现 `[INFO] BUILD SUCCESS`。
   - 在失败的本次 Maven 调用正文（`Scanning for projects...` 至 `BUILD FAILURE`）中，不得出现任何 `##[error]` 行，也不得出现瞬态传输错误与标准 Maven 页脚之外的 `[ERROR]` 行。
   - 在 `[INFO] BUILD FAILURE` 至退出标记之间，Maven 摘要/页脚至少包含一条同时匹配 Maven 传输主语（`Could not transfer artifact`、`Could not transfer metadata` 或 `Transfer failed for http(s)://...`）与瞬态上游原因（`429`/`502`/`503`/`504`、`connect`/`connection`/`read`/`socket timed out`、`connection reset`、`premature end of ... message body`、`unexpected end of file from server`、`failed to respond` 或 `remote host closed connection`/`terminated the handshake`）的 `[ERROR]` 行，且不含非传输类 `[ERROR]` 行或 `MojoFailureException` 帮助链接。
   - Maven 3.9+（`sdk-java.yml` 固定为 `3.9.11`）会把一次解析失败拆成多行 `[ERROR]` 块，且首行不含传输主语，因此放行四种未闭合的包装行——`Failed to execute goal on project <m>: Could not resolve|collect dependencies for project <gav>`、`Plugin <gav> or one of its dependencies could not be resolved:`、`dependency: <gav> (<scope>)`、`Failed to read artifact descriptor for <gav>`。未闭合的包装行仍必须到达一条瞬态原因行；出现任何其他行都会结束该块并判定该段为拒绝，因此与 `503` 子项同块的确定性 `Could not find artifact` 子项、或 Surefire goal 包装行，仍然报告 `infra_only=false`。
   - 仅当步骤以与退出码一致的 `sdk-java.yml` `##[error]Maven suite '<stage>' failed with status <N>` 结尾时，才允许 Maven 页脚之后出现已知的缓存回写告警或锁等待状态行（绝不允许出现 `##[error]`、`[ERROR]` 或 `[INFO]` 行）。

## 风险与约束

- **偏保守的失败方向**：非常规瞬态形态（例如早于 `[INFO] BUILD FAILURE` 的父 POM 错误或未收录的代理报错文本）会返回 `false` 并继续建 issue，确保不会漏报真实回归。
- **工作流体积预算**：新增预筛 `elif` 分支仅使 `main-ci-failure-issue.yml` 增长约 400 字节，远低于 `.github/workflows/.size-baseline` 中 4,096 字节的增长容差。
- **辅助测试注册**：`.github/scripts/ci/maven-transfer-failure.test.mjs` 已同步注册到 `.github/workflows/ci.yml` 的 `HELPER_TESTS_DEP_FREE` 与 `HELPER_TESTS`。

## 验证计划与验收标准

- `.github/scripts/ci/maven-transfer-failure.test.mjs` 单元测试覆盖 Maven 3.x/4.x/镜像/Wagon 瞬态错误格式、Maven 3.9+ 多行解析块（依赖 JAR、POM descriptor、插件解析、`-T 2` 重复块）及其未闭合包装行与混合 `404` 拒绝、`sdk-java.yml` 延迟退出缓存回写尾部、分块 BOM、无时间戳多行 `with:` 输入、确定性 HTTP `401`/`403`/`404` 拒绝、编译/Surefire/混合 `-T 2` 拒绝、恢复后再失败场景以及 CLI 退出码契约。
- 同一套件把缓存回写白名单钉在 `.github/scripts/sdk-java-lock.sh` 实际输出的措辞上，因此改动该脚本文案会让 CI 变红，而不是让自托管分支上的分类静默失效。
- `scripts/tests/main-ci-failure-issue-workflow.maven-infra.test.js` 工作流元测试直接执行 `Detect infrastructure-only failures` 的真实 bash 脚本，覆盖第 1 次尝试（单行与 Maven 3.9 多行）与第 2 次尝试、混合运行、日志缺失、gate reporter 排除，以及 `INFRA_FAILURE_SIGNATURES` / `rerun_infra` 不变量。
- 既有的 `main-ci-failure-issue-workflow*.test.js` 套件、`check-workflow-size.sh`、`check-test-file-size.mjs` 以及基于真实历史 `SDK Java` job 日志的回放验证全部通过。
