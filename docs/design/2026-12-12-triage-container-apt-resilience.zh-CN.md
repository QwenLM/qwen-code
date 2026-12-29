# Triage / Tmux / Verify 容器 `apt` 镜像与重试加固

[English](2026-12-12-triage-container-apt-resilience.md) | [简体中文](2026-12-12-triage-container-apt-resilience.zh-CN.md)

状态：已实现。范围：`.github/workflows/qwen-triage.yml` 中的三条
`node:22-bookworm` 容器 job（`triage`、`tmux-testing`、`verify`）。

每条 job 都在检出代码前从裸 `node:22-bookworm` 镜像安装系统工具。本文承载容器
`apt` 镜像探测、代理直连绕过、重试包装器、回退策略的设计理由与验证标准，使
workflow 体积保持在仓库 470,000 字节门禁之下。

## 1. 阿里云内网 Debian 镜像探测与 `DIRECT` 代理绕过

在 ECS runner 机群上，容器 job 会继承指向宿主机 Docker 出口网桥
（`172.17.0.1:7890`）的 `HTTP_PROXY`/`http_proxy`，将 `deb.debian.org`
（Fastly CDN）经香港代理跨境转发。该链路执行一次 `apt-get update` 约需 9 秒，
且会遭遇瞬时上游/代理 `502 Bad Gateway`（例如 `verify` run `48911213830` /
job `150426877445`：`bookworm-security` 的 `bsdutils` 无 `Ign:` 重试行直接
返回 502，而 160 ms 后同源其余 11 个包全部拉取成功）。

在每条容器 job 的首次 `apt-get` 调用之前：

- 写入 `/etc/apt/apt.conf.d/99-qwen-ci`，配置 `Acquire::http::Timeout "30";`、
  `Acquire::https::Timeout "30";`、`Acquire::Retries "3";` 与
  `Acquire::http::Pipeline-Depth "0";`（消除经 HTTP 代理的 HTTP/1.1 管线化抖动、
  显式钉住重试下限以防镜像变动，并将卡死连接的超时从 apt 默认 120 秒收窄到
  30 秒）。
- 用 `curl --noproxy '*' --connect-timeout 2 --max-time 4 --range 0-255` 直接
  探测 `http://mirrors.cloud.aliyuncs.com` 的
  `debian/dists/bookworm/InRelease` 与
  `debian-security/dists/bookworm-security/InRelease` **两个**索引头，要求两者
  均包含 `BEGIN PGP SIGNED MESSAGE`（拒绝劫持页或 HTML 200 错误页）；若第一个
  探针失败则短路跳过第二个，确保非 VPC runner（例如触发 triage kill-switch 时
  的 `ubuntu-latest` 或外部主机）最多一次探测、上限 4 秒（`--max-time 4`；常见
  情形为一次 2 秒连接超时）。
- 当两个探针均通过且 `/etc/apt/sources.list.d/debian.sources` 存在并匹配
  `^URIs: http://deb.debian.org/` 时，用 `cp -pf` 将原文件备份到
  `/etc/apt/debian.sources.orig`（放在 `sources.list.d/` 之外以免 `apt` 产生
  忽略扩展名告警，且 `-p` 保留 `_apt` 可读的 `0644` 权限），从备份重写
  `debian.sources` 中的 `URIs:` 行，并向 `99-qwen-ci` 追加
  `Acquire::http::Proxy::mirrors.cloud.aliyuncs.com "DIRECT";`。
- 显式 `DIRECT` 规则不可或缺：已在 `hz16` 容器内将全部代理环境变量指向不可达的
  `127.0.0.1:1` 做对照实测——未配 `DIRECT` 时 `apt-get` 仍会把
  `mirrors.cloud.aliyuncs.com` 发往 `http_proxy` 并报错；配齐 `DIRECT` 后直接走
  VPC 内网拉取 `bookworm` + `bookworm-security`，速率约 9–10 MB/s（约 1 秒）。
- 软件包完整性仍由 Debian 的 `Signed-By` GPG 密钥环
  （`debian-archive-keyring.gpg`）校验，与 Debian 内置 `http://deb.debian.org`
  源的安全模型完全一致。

## 2. 外层重试与按镜像错误门控的回退（`qwen-apt-retry`）

Debian `apt` 2.3.2+（包括 bookworm 的 `apt 2.6.2`）已默认将
`Acquire::Retries` 设为 `3`，因此在 `99-qwen-ci` 写 `Acquire::Retries "3"` 是
显式下限而非 bookworm 上的新增能力。在 `node:22-bookworm` 对真实 `apt 2.6.2`
的实测表明，仅靠内置重试仍无法覆盖全部 502 失效形态：

- 对于带正文的 HTTP/1.1 502（`Content-Length: 11`），`apt 2.6.2` 会按
  `Acquire::Retries` 预算内置重试，在连续多次 502 耗尽预算后退出 100；
- 对于无正文（`Content-Length: 0`）的 502，`apt 2.6.2` 的 `http` worker 发出
  不带 `Transient-Failure: true` 的 `400 URI Failure`（`FailReason:
HttpError502`），不会消耗 `Acquire::Retries` 预算即退出 100（单次 `.deb` 拉取
  实测 1 次请求，连接重开情形至多 2 次，无论 `Acquire::Retries` 设为 `3` 还是
  `5`；线上故障 job `150426877445` 在 `Err:1` 直接退出 100，全程无 `Ign:` 行）；
- 内置重试始终停留在同一源 URI，无法在镜像降级时自动切回官方源。

因此每条容器 job 安装 `/usr/local/bin/qwen-apt-retry`（root 属主 `0755`，在各
`apt-get` 调用点显式调用，不覆盖/劫持 `/usr/bin/apt-get`）：

1. 校验 `$1 == 'apt-get'`，解析前置 `apt-get` 选项（含带参数的 `-o`、`-c`、`-t`、
   `--option`、`--config-file`、`--target-release`）以准确识别子命令是否为
   `update`。
2. 最多执行 3 轮外层尝试，通过 `apt-get "$@" 2>&1 | tee "$err_log"`（`err_log="$(mktemp)"`
   并挂 `EXIT` trap 清理）同步流式输出并落盘当次日志，显式捕获真实退出码
   （`rc=0; ... || rc=$?`），在耗尽后原样返回 `$rc`（fail-closed）。
3. 第 2 轮等待 2 秒后以新进程/新连接重试，不轻易放弃高速内网镜像；`apt` 会复用
   `/var/cache/apt/archives/` 中已下载的包，瞬时故障可快速自愈。
4. 第 3 轮之前（连续两次失败后）：
   - 仅当 `/etc/apt/debian.sources.orig` 与 `debian.sources` 均存在、
     `debian.sources` 当前指向 `mirrors.cloud.aliyuncs.com`、**且**失败当轮输出
     包含镜像错误/告警行（`^(Err:|E:|W:).*mirrors\.cloud\.aliyuncs\.com`）时，
     才打印点名 `mirrors.cloud.aliyuncs.com` 的 `::warning::`，并以 `cp -pf` 恢复
     默认源（保留 `0644` 原始备份 `/etc/apt/debian.sources.orig` 不被消耗）。因此
     外部源故障（例如 `https://cli.github.com/packages` 404/未签名而内网镜像正常
     `Hit:`）不会误伤健康内网源，也不会发出错误的镜像告警。
   - 恢复默认源后，若当前为非 `update` 调用（如 `install`），则以
     `apt-get update || { sleep "$delay"; apt-get update || true; }` 刷新索引（因
     `/var/lib/apt/lists/` 按仓库主机名索引）。末尾 `|| true` 防止无关外部仓库的
     部分刷新失败在 `set -e` 下提前中止、跳掉第 3 轮尝试；若索引确实不可用，第 3
     轮 `install` 仍会失败并传播真实退出码。
   - 若原本已在默认 `deb.debian.org`（或外部源失败而内网镜像保持健康）且为非
     `update` 调用，则在第 3 轮前执行 `apt-get update || true` 以兼容索引过期
     导致的 404。

三条 job 中下载 `githubcli-archive-keyring.gpg` 的 `curl` 调用也一并加上
`--retry 3 --retry-delay 2 --max-time 30`。

## 3. 检出前内联位置、安全边界与超时预算

- **检出前内联引导**：工具安装发生在仓库检出（以及 `git` 安装）之前，此时常驻
  runner 工作区里仍残留上一轮的不可信代码树，因此不能加载检出后的
  `.github/scripts/` 脚本；引导代码直接内联在 workflow 中，仅写入容器内 root 属主
  的 `/etc/apt/` 与 `/usr/local/bin/`，不读取 `$GITHUB_WORKSPACE`。
- **`triage` denylist 对齐**：由于 `/usr/local/bin/qwen-apt-retry` 在 `triage`
  agent 运行期仍存在于容器内，`triage` 的 `permissions.deny` 与 `apt`/`apt-get`
  并列加入了 `run_shell_command(qwen-apt-retry)` 与
  `run_shell_command(/usr/local/bin/qwen-apt-retry)`。
- **不混入 `Configure lowercase proxy aliases`**：代理别名步骤会被本地非 root
  单测直接执行，因此需要 root 权限的 `/etc/apt/` 与 `/usr/local/bin/` 写入留在
  `Install triage tools` / `Install PR resolver tools` 内（在 `verify` 中该步已有
  `timeout-minutes: 10` 兜底）。
- **保持 `verify` 预算不变**：`Install verify runner tools` 仍把
  `timeout -k 30 300` 套在 `qwen-apt-retry` **外层**，使 `util-linux zip` 安装的
  最坏耗时严格受限于预算表记录的 330 秒；其后的 Playwright `install-deps` 自动
  继承内网镜像与 `/etc/apt/apt.conf.d/99-qwen-ci`。
- **体积闸门余量**：改动前 `.github/workflows/qwen-triage.yml` 已达 469,691 字节
  （距 470,000 字节门禁仅剩 309 字节），本 PR 同步将多段较长/重复的内联说明注释
  替换为指向对应规范设计文档的单行指针（`2026-11-06-triage-ecs-token-isolation.md`
  D 节、`2026-11-29-verify-pr-on-push.md` 的取代策略 / runner 路由 / 报告噪声 /
  POST 认领说明，以及 `2026-11-30-verify-publish-report-recovery.md` §7 的
  `::stop-commands::` 说明），并将 `.github/workflows/.size-baseline` 更新至实测
  新体积（468,717 字节，较 `main` 净减 974 字节）。

## 4. 验证与验收标准

### 自动化测试套件

`scripts/tests/qwen-triage-workflow.apt-resilience.test.js` 解析
`.github/workflows/qwen-triage.yml` 并在 GitHub Actions 精确 shell 参数
（`bash --noprofile --norc -e -o pipefail`）下直接执行提取出的生产引导脚本与
`qwen-apt-retry`：

- **接线、顺序、denylist 与全 job 裸 `apt-get` 扫描**：断言 `triage`、
  `tmux-testing`、`verify` 三处引导与 helper 逐字节一致；三处 keyring `curl`
  均带 `--retry 3 --retry-delay 2 --max-time 30`；`Install PR resolver tools`
  严格早于 `Install tmux runner tools` / `Install verify runner tools`；
  `verify` 中 `timeout -k 30 300` 套在 `qwen-apt-retry` 外层；`triage` 的
  `permissions.deny` 包含 `qwen-apt-retry` 与 `/usr/local/bin/qwen-apt-retry`；
  且三条容器 job 的**全部** `run:` 步骤中无任何裸 `apt-get` 调用。
- **镜像探针矩阵**：对记录型 `curl` 桩执行真实引导脚本，覆盖 7 条臂——双 PGP
  头通过（重写两行 `URIs:`、保留 `# snapshot` 注释与 `0644` 权限、追加
  `DIRECT`）、探针 1 失败（1 次短路）、探针 1 返回 HTML 200（1 次短路）、探针 2
  失败、探针 2 返回 HTML 200、`debian.sources` 缺失（0 次调用）、以及
  `https://deb.debian.org/` 源（0 次调用）——并断言每次探针调用都携带
  `--noproxy *`、`--connect-timeout 2`、`--max-time 4` 与 `--range 0-255`。
- **重试与回退矩阵**：对有状态 `apt-get` 桩执行真实 `qwen-apt-retry`，覆盖第 2
  轮瞬时恢复、`install` 与 `-o … -qq update` 上的镜像错误回退（`cp -pf` 保留
  `0644` `.orig`）、外部源（`cli.github.com`）失败不误回退健康镜像且不发镜像
  告警、回退后二次失败不重复告警、回退期间部分刷新失败仍执行第 3 轮（`exit 0`）、
  全量刷新与安装均失败时 fail-closed（`exit 100`）、默认源第 3 轮刷新、耗尽传播
  精确 `rc=100`、以及非 `apt-get` 命令拒绝（`exit 2`）。
- **双语设计文档指针校验**：核验 `qwen-triage.yml` 引入或更新的全部指针在英文
  与 `.zh-CN.md` 中均有对应章节，且 `2026-11-30-verify-publish-report-recovery`
  §7 确实包含 `::stop-commands::` 与 `stop_token`。

本地执行命令：

```bash
npx vitest run --config ./scripts/tests/vitest.config.ts \
  scripts/tests/qwen-triage-workflow.apt-resilience.test.js \
  scripts/tests/qwen-triage-workflow.test.js \
  scripts/tests/workflow-size.test.js \
  scripts/tests/qwen-runner-checkout-workflow.test.js
node --test .github/scripts/ci/classify-profile.test.mjs
bash .github/scripts/check-workflow-size.sh
node .github/scripts/check-ci-budget.mjs
# CI 专用门禁 check-test-file-size.mjs（依赖 BASE_SHA、HEAD_SHA、
# GITHUB_REPOSITORY 与 GITHUB_TOKEN）的本地等价检查：
git diff --numstat "$(git merge-base origin/main HEAD)" -- scripts/tests/
```

### 真实容器实测与验收标准

在 `hz16` 全新 `node:22-bookworm`（`apt 2.6.2`）容器内实测通过：

1. 失效代理（`127.0.0.1:1`）A/B 对照：无 `DIRECT` 时 3 个 suite 全部失败；加
   `DIRECT` 后约 1 秒直连拉取 9.3 MB（约 9–10 MB/s）。
2. 原样提取的 `Install PR resolver tools` + `timeout -k 30 300 qwen-apt-retry
apt-get install -y --no-install-recommends util-linux zip` 在生产代理环境下
   端到端安装 `jq`、`gh`、`util-linux`、`zip` 全部通过。
3. 真实 `apt 2.6.2` 故障注入臂：无正文 `502` 与持续 502 突发均经
   `qwen-apt-retry` 恢复；镜像源故障自动回退 `deb.debian.org` 并成功，外部源
   （`cli.github.com`）故障不破坏内网镜像。

验收标准：

- 上述全部自动化套件、`check-workflow-size.sh`（`<= 470,000` 字节）、
  `check-test-file-size.mjs`、`check-ci-budget.mjs`、`classify-profile.test.mjs`、
  `actionlint`、`shellcheck`、`prettier` 与 `eslint` 全部通过。
- 针对每道宣称守卫（`DIRECT`、`rc=$?`、镜像错误门控、`cp -pf` 恢复、`|| true`
  部分刷新、`grep` 源门控、探针超时参数、步骤顺序、denylist 条目、文档指针）的
  定向变异均能打红专属测试套件。
