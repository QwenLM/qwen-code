# Triage / Tmux / Verify 容器 `apt` 镜像与重试加固

[English](2026-12-12-triage-container-apt-resilience.md) | [简体中文](2026-12-12-triage-container-apt-resilience.zh-CN.md)

状态：已实现。范围：`.github/workflows/qwen-triage.yml` 中的三条
`node:22-bookworm` 容器 job（`triage`、`tmux-testing`、`verify`）。

每条 job 都在检出代码前从裸 `node:22-bookworm` 镜像安装系统工具。本文承载容器
`apt` 镜像探测、代理直连绕过、重试包装器与回退策略的设计理由，使 workflow 体积
保持在仓库 470,000 字节门禁之下。

## 1. 阿里云内网 Debian 镜像探测与 `DIRECT` 代理绕过

在 ECS runner 机群上，容器 job 会继承指向宿主机 Docker 出口网桥
（`172.17.0.1:7890`）的 `HTTP_PROXY`/`http_proxy`，将 `deb.debian.org`
（Fastly CDN）经香港代理跨境转发。该链路执行一次 `apt-get update` 约需 9 秒，
且会遭遇瞬时上游/代理 `502 Bad Gateway`（例如 `verify` run `48911213830` /
job `150426877445`：`bookworm-security` 的 `bsdutils` 返回 502，160 ms 后同源
其余 11 个包全部拉取成功）。

在每条容器 job 的首次 `apt-get` 调用之前：

- 写入 `/etc/apt/apt.conf.d/99-qwen-ci`，配置 `Acquire::http::Timeout "30";`、
  `Acquire::https::Timeout "30";`、`Acquire::Retries "3";` 与
  `Acquire::http::Pipeline-Depth "0";`（消除经 HTTP 代理的 HTTP/1.1 管线化抖动，
  并将卡死连接的超时从 apt 默认 120 秒收窄到 30 秒）。
- 用 `curl --noproxy '*' --connect-timeout 2 --max-time 4 --range 0-255` 直接
  探测 `http://mirrors.cloud.aliyuncs.com` 的
  `debian/dists/bookworm/InRelease` 与
  `debian-security/dists/bookworm-security/InRelease` **两个**索引头，要求两者
  均包含 `BEGIN PGP SIGNED MESSAGE`（拒绝劫持页或 HTML 200 错误页）；若第一个
  探针失败则短路跳过第二个，确保非 VPC runner（例如触发 triage kill-switch 时
  的 `ubuntu-latest` 或外部主机）最多只付出一次 2 秒连接超时。
- 当两个探针均通过且 `/etc/apt/sources.list.d/debian.sources` 匹配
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

## 2. 为何仅靠 `Acquire::Retries` 不够，以及 `qwen-apt-retry` 的回退机制

在 `node:22-bookworm` 容器内对本地模拟 HTTP `502 Bad Gateway` 服务实测证实：
Debian bookworm 的 `apt` 将 HTTP 502 视为非瞬时错误，即便配置了
`Acquire::Retries "3"`，拉取 `.deb` 也只发起 **1 次**请求即以 exit 100 退出。
单加 `Acquire::Retries` 无法挡住 job `150426877445` 遇到的 502。

因此每条容器 job 安装 `/usr/local/bin/qwen-apt-retry`（root 属主 `0755`，在各
`apt-get` 调用点显式调用，不覆盖/劫持 `/usr/bin/apt-get`）：

1. 校验 `$1 == 'apt-get'`，解析前置 `apt-get` 选项（含带参数的 `-o`、`-c`、`-t`、
   `--option`、`--config-file`、`--target-release`）以准确识别子命令是否为
   `update`。
2. 最多执行 3 次，显式捕获真实退出码（`rc=0; apt-get "$@" || rc=$?`），在耗尽后
   原样返回 `$rc`（fail-closed）。
3. 第 2 次等待 2 秒后直接重试，不轻易放弃高速内网镜像；`apt` 会复用
   `/var/cache/apt/archives/` 中已下载的包，单包瞬时 502 可在 1 秒内恢复。
4. 第 3 次之前（连续两次失败后）：
   - 若 `/etc/apt/debian.sources.orig` 存在，输出 `::warning::` 并用 `mv -f` 恢复
     默认 `deb.debian.org`。对于非 `update` 调用（如 `install`），先刷新索引
     （`apt-get update || { sleep "$delay"; apt-get update; }`），因为
     `/var/lib/apt/lists/` 按仓库主机名索引，切换回 `deb.debian.org` 时其列表文件
     尚未生成。
   - 若原本就处于默认 `deb.debian.org`（无 `.orig`）且为非 `update` 调用，则在第
     3 次前执行 `apt-get update || true` 以兼容索引过期导致的 404。

三条 job 中下载 `githubcli-archive-keyring.gpg` 的 `curl` 调用也一并加上
`--retry 3 --retry-delay 2 --max-time 30`。

## 3. 检出前内联位置、安全边界与超时预算

- **检出前内联引导**：工具安装发生在仓库检出（以及 `git` 安装）之前，此时常驻
  runner 工作区里仍残留上一轮的不可信代码树，因此不能加载检出后的
  `.github/scripts/` 脚本；引导代码直接内联在 workflow 中，仅写入容器内 root 属主
  的 `/etc/apt/` 与 `/usr/local/bin/`，不读取 `$GITHUB_WORKSPACE`。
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
  POST 认领说明，以及 `2026-11-30-verify-publish-report-recovery.md` §1 的
  `::stop-commands::` 说明），并将 `.github/workflows/.size-baseline` 下调至实测
  新体积（467,857 字节）。
