# `/verify-pr` Bubblewrap（`bwrap`）轻量后端设计

[English](2026-12-01-verify-pr-bwrap-backend.md) | [简体中文](2026-12-01-verify-pr-bwrap-backend.zh-CN.md)

**状态：** 已实现（2026-12-01）
**日期：** 2026-12-01
**相关文档：** [`/verify-pr` 分级 microVM 隔离设计](2026-11-23-verify-pr-tiered-microvm.zh-CN.md)、[`/verify-pr` 本地 microVM 编排设计](2026-11-28-verify-pr-vm-local-orchestration.zh-CN.md)

## 1. 问题背景

[`/verify-pr` 分级 microVM 隔离设计](2026-11-23-verify-pr-tiered-microvm.zh-CN.md)将 PR 验证划分为两个执行级别：

- `hardware-isolated`：用于 fork、外部或未知作者、sponsored 轮次以及命中强制升级规则的高风险改动（后端为 `firecracker`、`vfkit` 或 `provider-vm`）。
- `trusted-shared-kernel`：用于经过权限核验且零强制升级命中的 `local-owner` 和 `collaborator` PR。

v1 中 `LIGHTWEIGHT_BACKENDS` 仅包含 `['container']`（Docker/OCI 容器）。在没有 Docker、受限使用 Docker 或希望降低单次调用约 288 ms 容器冷启动开销的 Linux 开发机或 ECS 上，维护者验证可信 PR 时缺少一种无凭据的原生轻量沙箱，否则只能退回显式 `--execution host` 豁免。

同时，[`/verify-pr` 分级 microVM 隔离设计](2026-11-23-verify-pr-tiered-microvm.zh-CN.md) §2.3 指出共享工作区与宿主机凭据是相互独立的风险，§D9 否决了沙箱内自证（`/.dockerenv` / `/run/.containerenv` / `boundary-gate.json`）：普通用户起一个挂 `/home` 并把 `/dev/null` 绑定到 `/.dockerenv`、同时设 `HOME=/tmp/empty-home` 的 `bwrap` 进程，可以通过 `--require-isolation` 而 `$HOST_HOME/.npmrc` 仍可读；直接只读挂载宿主机根目录（`--ro-bind / /`）同样会让宿主机 `$HOME` 与凭据文件在沙箱内可读。

## 2. 目标与非目标

### 目标

- 在 `LIGHTWEIGHT_BACKENDS = ['container', 'bwrap']` 中新增可选的 `bwrap` 后端，严格限定仅用于 `executionClass === 'trusted-shared-kernel'`。
- 保持 100% 向后兼容：省略 `--execution` 或 `preferredBackend` 时默认仍选择 `container`。
- 强制采用**最小 `tmpfs` 根文件系统**凭据隔离（`--tmpfs /` 配合显式只读挂载 `/usr`、`/etc/ld.so.cache`、`/opt/*` 下选定工具链和 `/trusted-scripts`；绝不挂载 `/` 或宿主机 `$HOME`）。
- 用宿主侧持有的 `execution-record.json`（见[分级 microVM 隔离设计 D9](2026-11-23-verify-pr-tiered-microvm.zh-CN.md#d9宿主执行记录取代-guest-自证)）以及拆毁后宿主写出的 `boundary.json`（`mode: "bwrap"`）替代沙箱自证（`boundary-gate.json` / `/.dockerenv`）。
- 强制 fail-closed 的命名空间隔离（`--unshare-all`、`--hostname verify-bwrap`、`--die-with-parent`、`--new-session`）、拉起进程时通过 `spawn(..., { env })` 直接替换环境变量（兼容缺少 `--clearenv` 的 `bwrap 0.4.0`）、通过 `--ro-bind-data` 合成最小 `/etc/{passwd,group,hosts,nsswitch.conf}`、强制启用禁止嵌套 user namespace 的 seccomp 过滤（含 `x64` 拒绝 `x32` 系统调用位），并支持通过 `verify-pr-model-proxy.mjs --socket` 桥接模型代理。
- 如实披露资源预算执行情况（v1 始终记录 `resourceBudgetMode: "prlimit-only"`，绝不在未真正创建 cgroup scope 时宣称 `"cgroup-v2"`；`--preflight` 另行以 `hostCgroupV2Delegated` 汇报宿主机 cgroup 委派状态）。

### 非目标

- 绝不允许将 `bwrap` 用于 `hardware-isolated` PR（`external`、`unknown`、fork、sponsored 轮次、`QWEN_VERIFY_FORCE_HARDWARE=1` 或任何强制升级命中）。
- 不替代 Docker 来处理需要 OCI 镜像一致性、EL8 宿主机上的 Python 3.11+（系统 `/usr/bin/python3` 仅为 3.6.8）、Playwright WebKit 系统库、MySQL 服务容器或多 UID `chown` 的验证轮次。
- 不放宽或修改 `hardware-isolated` 后端选择逻辑或 CI workflow。

## 3. 架构与设计决策

### D1：独立的 `mode: "bwrap"` 与宿主侧 `execution-record.json`（不使用假容器标记）

将 `BOUNDARY_MODES` 扩展为 `['container', 'bwrap', 'microvm', 'vm', 'waived']`，将 `LIGHTWEIGHT_BACKENDS` 扩展为 `['container', 'bwrap']`。

- `verify-pr-check.mjs` 拒绝缺少宿主侧 `--execution-record` 的 `boundary.json (mode: "bwrap")`；该记录必须同时满足 `backend === "bwrap"`、`executionClass === "trusted-shared-kernel"`、`teardownStatus === "destroyed"`、`diskDestroyed === true`、`tokenRevoked === true`、`outputStatus === "complete"`、`workerPid > 1`、非空 `workerExe`、`workerExitEvidence === "absent"` 以及合法的 `bwrapIsolation` 字段（强制要求 `minimalRoot === true`、`credentialFreeEnv === true` 与 `seccompNestedUsernsBlocked === true`）。
- `mode: "bwrap"` 不使用 `boundary-gate.json`、`/.dockerenv` 或 `/run/.containerenv`，沙箱内自写的 `boundary.json` 无法自证。
- 当宿主 `--context` 要求 `executionClass === "hardware-isolated"`（或带有 host/VM `executionApproval`）时，`verify-pr-check.mjs` 以 fail-closed 方式拒绝 `mode: "bwrap"`。
- `boundaryLineWarnings()` 对 `mode: "bwrap"` 轮次强制要求正面披露（`**Boundary.**` 行必须点名 `bwrap` 或 `bubblewrap`），并对矛盾的结构化 `mode=` / `backend=` 令牌发出告警，不再尝试解析自由英文否定语法。

### D2：最小 `tmpfs` 根文件系统与合成 `/etc`（兼容 `bwrap 0.4.0`）

`scripts/verify-pr-bwrap-host.mjs` 从 `--tmpfs /` 而非 `--ro-bind / /` 构造沙箱根目录：

- 系统只读挂载：`/usr`，以及按宿主机布局匹配的 `/bin`、`/sbin`、`/lib`、`/lib64`（usr-merge 符号链接或只读目录绑定）、`/etc/ld.so.cache`、可选的 `/etc/alternatives`，以及仅限单个公开 CA 证书 bundle 与配置文件（`/etc/ssl/certs/ca-certificates.crt`、`/etc/ssl/certs/ca-bundle.crt`、`/etc/ssl/cert.pem`、`/etc/ssl/openssl.cnf`、`/etc/pki/tls/certs/ca-bundle.crt`、`/etc/pki/tls/certs/ca-bundle.trust.crt`、`/etc/pki/tls/cert.pem`、`/etc/pki/tls/openssl.cnf`、`/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem`、`/etc/pki/ca-trust/extracted/openssl/ca-bundle.trust.crt`；绝不挂载 `/etc/ssl`、`/etc/pki`、`/etc/ssl/certs` 或 `/etc/pki/tls/certs` 目录本身，彻底排除任何私钥文件）。
- 通过 `--ro-bind-data <fd>` 注入最小合成 `/etc` 文件（零暴露宿主机 `/etc`）：
  - `/etc/passwd` 与 `/etc/group`（仅含当前 UID/GID 的单行 `verify` 记录，确保 `os.userInfo()` 不读宿主机 `/etc/passwd` 也能正常工作）。
  - `/etc/hosts`（`127.0.0.1 localhost`、`::1 localhost`）与 `/etc/nsswitch.conf`（`hosts: files`），确保在 `--unshare-net` 下 Vite/Vitest 与沙箱内本地回环服务可正常解析 `localhost`。
- 临时可写的 `--tmpfs /tmp` 与 `--tmpfs /home/verify`（`HOME=/home/verify`），绝不挂载宿主机 `$HOME`；若宿主机 `$HOME`（或调用方显式传入的 `hostHome`）无法解析则 fail-closed 拒绝，绝不静默跳过凭据路径守卫。
- 通过显式 `--toolchain <host-dir>:<name>` 仅将授权工具链目录只读挂载到 `/opt/<name>`（当 `<host-dir>/bin` 存在时将 `/opt/<name>/bin` 加入默认仅含 `/usr/bin:/bin` 的 `PATH`）；挂载 `/`、`/home`、`$HOME`、敏感系统目录（`/etc`、`/run`、`/var/run`、`/proc`、`/sys`、`/dev`）、受保护 `$HOME` 下任何顶层点条目（`$HOME/.*`，例如 `.ssh`、`.gnupg`、`.cargo`、`.password-store`、`.m2`、`.terraform.d`、`.aws`、`.config`、`.qwen`）——含经由顶层点符号链接或软链凭据目录指向的任何目标——或任何与可写 `prCloneDir` / `artifactDir` 重叠的 `trustedScriptsDir` / `toolchainBinds` / `proxySocketDir` 均以 fail-closed 拒绝，同时拒绝 `artifactDir` 等于或包含 `prCloneDir`。
- 在拉起进程时通过 `spawn(..., { env })` 直接清空环境变量而非依赖 `bwrap --clearenv`，保证 EL8/Alibaba Cloud Linux 3 自带的 `bwrap 0.4.0` 开箱即用。既有容器门禁使用的共享 `CREDENTIAL_ENV` 保持不变以避免收紧存量容器流程；`bwrap` 在自身启动器内叠加 `BWRAP_EXTRA_CREDENTIAL_ENV`、`HOME`/`QWEN_HOME` 覆写禁止以及 `SECRET_ENV_NAME_RE`（覆盖 token、secret、private key、JWT、`*_AUTH`/`*_KEY`、数据库 `*_URL`/`*_URI`、`PGPASSWORD`、`MYSQL_PWD`，仅放行每轮可吊销代理令牌 `QWEN_VERIFY_PROXY_TOKEN`）。
- 沙箱 UTS 隔离显式设置 `--hostname verify-bwrap`，避免沙箱内采集真实宿主机名指纹；可执行配置文件（`*.config.{js,cjs,mjs,ts,cts,mts,jsx,tsx}`、`.*rc.{js,cjs,mjs,ts,cts,mts}`、`esbuild*`、`build.mjs`、`build.rs`）、`scripts/` / `packages/**/scripts/` / `integrations/**/scripts/` 下的非测试脚本文件与包根生命周期/构建脚本触发强制 `build-or-install-script` 升级；其余任何不在可证明惰性的源码（`src/`/`client/`/`server/`）、测试/夹具与文档目录树内的路径一律按 `non-inert-path` fail-closed 升级至 `hardware-isolated`，不再依赖易遗漏的构建入口黑名单。

### D3：通过 Seccomp 禁止嵌套 User Namespace

由于 `bwrap` 运行在非特权 user namespace 中，沙箱内进程默认仍可调用 `unshare(CLONE_NEWUSER)` 或嵌套 `bwrap`。`buildNestedUsernsSeccompBpf()` 用纯 Node `Buffer` 零依赖生成适用于 `x64`（`AUDIT_ARCH_X86_64`）与 `arm64`（`AUDIT_ARCH_AARCH64`）的经典 BPF（`struct sock_filter[]`），并通过 `bwrap --seccomp <fd>` 注入：

- 校验 `seccomp_data.arch`（不匹配时返回 `EPERM`，防止 compat-ABI 系统调用号混淆），并在 `x64` 上对任何携带 `__X32_SYSCALL_BIT`（`0x40000000`）的 `nr` 返回 `EPERM`。
- 当 `SYS_unshare` 或 `SYS_clone` 的 `args[0]` 包含 `CLONE_NEWUSER`（`0x10000000`）时返回 `SECCOMP_RET_ERRNO | EPERM`。
- 对 `SYS_clone3` 返回 `ENOSYS`（标准容器运行时做法，使 glibc `pthread_create` 与 Node `worker_threads` 优雅回退至受 `CLONE_NEWUSER` 过滤的 `clone`）。
- 放行其余系统调用（`SECCOMP_RET_ALLOW`）。

`probeBwrapCapabilities()` 将实际探测到的 `bwrap` 二进制只读挂载到 `/opt/probe-bwrap` 并在宿主机上同时执行正向与负向实测：确认观测到 `Seccomp: 2` 且 `/opt/probe-bwrap --unshare-user` 返回真实的内核权限拒绝（而非 `126`/`127` 找不到文件）。`--no-seccomp` 仅允许用于 `--preflight` 的 A/B 活性诊断；`run` 与 `verify-pr-check.mjs` 均强制要求 `seccompNestedUsernsBlocked === true`。

### D4：网络隔离与可选 UDS 模型代理

- 默认使用 `--unshare-all`（包含 `--unshare-net`），沙箱内仅保留私有 `lo` 网卡：访问宿主机回环 TCP 与外网 TCP 均失败（`ECONNREFUSED` / `ENETUNREACH`），宿主机 abstract Unix socket 不可达，而沙箱内部 `127.0.0.1` 服务（Vitest、测试 rig）正常运行。
- 通过 `--model-upstream <base-url>` 与 `--model-key-file <host-path>`（或编程参数 `proxyOptions`）启用模型代理时，`runBwrapRound()` 仅在宿主机读取密钥文件，在宿主私有 `socketDir/model.sock` 上启动 `createModelProxy()` 并配发每轮令牌文件，将 `socketDir` 只读挂载到沙箱 `/proxy`，在沙箱内暴露 `QWEN_VERIFY_PROXY_SOCKET=/proxy/model.sock` 与 `QWEN_VERIFY_PROXY_TOKEN`。轮次拆毁时关闭代理服务，并通过 `reapOwnership()` 吊销令牌文件并删除 `socketDir`。

### D5：诚实披露资源预算与完整生命周期回收

- 由于 v1 `bwrap` 宿主启动器不创建 cgroup scope，`--preflight`（`probeBwrapCapabilities()`）强制校验 `prlimit` 为真实且非组/全局可写的可执行文件（缺失时 fail-closed），`buildBwrapLaunchPlan()` 在未提供绝对 `prlimitPath` 时拒绝设置资源上限，并始终如实记录 `resourceBudgetMode: "prlimit-only"`（绝不在未实际施加内存/PID cgroup 限额时宣称 `"cgroup-v2"`；`--preflight` 另行输出 `hostCgroupV2Delegated` 作为宿主机遥测）。默认通过 `prlimit --fsize` 限制单进程文件大小，而 `--nproc` 保持显式按需启用（`--max-nproc <n>`），因为 Linux 即便在 user namespace 内也按宿主机真实 UID 全局计数 `RLIMIT_NPROC`，写死默认上限会在多会话开发机上触发 `EAGAIN`。
- `runBwrapRound()` 在启动前校验 `prCloneDir` 为 git 检出根目录且 `HEAD` 与 `contextSnapshot.headRefOid` 一致，在独立进程组（`detached: true`）中拉起 `bwrap`，通过 `writeOwnershipRecord()` 落盘 `ownership.json`（若写入失败立即强杀子进程组并清理），执行 `timeoutSec` 超时控制，调用 `reapOwnership()` 保证工作进程消失、临时目录清除与令牌吊销，在 worker 退出后重检 `artifactDir` 符号链接与 `realpath` 一致性（防止沙箱内替换目录指向宿主机路径），将 `execution-record.json` 中的 `commandExitCode`（以及启动器 JSON 中的 `exitCode`）与 `outputStatus` 解耦（使发现测试失败的轮次仍以 `outputStatus: "complete"` 出具认证，同时超时/截断/启动异常仍 fail-closed），最后经由 `writeExecutionRecordAndBoundary({ verifyLivePid: true })` 落盘 `execution-record.json` 与 `boundary.json (mode: "bwrap")`。
- `verify-pr-prepare.mjs --execution bwrap --context-out <path>` 在写出快照与请求 review-state API 之前，对任何归类为 `hardware-isolated` 的 PR 直接 fail-closed 拒绝。

### D6：启动完整性——只认证真正跑过的工作负载

`bwrap` 的退出码无法区分「沙箱从未启动命令」与「命令跑过并返回非零」，因此启动器单独证明前者并拒绝认证它。

- **由内核 `execve` 直接观测的轮次启动标记。** 启动计划通过 `--ro-bind-data` 将只读小助手（`scripts/verify-pr-bwrap-exec.py`）投递到 `/bwrap-exec.py`，并以 `/usr/bin/python3 -I`（隔离模式；`--preflight` 会在最小根内同步核验 `/usr/bin/python3 -I` 可用）调用。助手创建 `O_CLOEXEC` 管道、`fork` 并在子进程恢复 `SIGPIPE`/`SIGXFSZ` 默认信号处置后直接调用 `os.execve`（无 `/bin/sh` 的 `ENOEXEC` 回退），任何 `OSError` 或进入内核 `execve` 前的 `BaseException`（如 CPython 参数/环境转换遇 NUL 字节抛 `ValueError`）均向错误管道写入非空字节后退出，防止异常退出以空 EOF 被误判为启动成功。仅当内核在 `execve` 成功时原子关闭写端后才写出 `<artifactGuestPath>/.verify-round-started`。缺失程序、损坏的 ELF 动态加载器、带 UTF-8 BOM 的 shebang、空 `#!` 脚本、不可执行文件、目录以及超过内核直接 `#!` 递归上限的脚本均在 `execve` 失败且不写标记，而可运行的 `perl -w -T` 以及真正启动后正常以 `126`/`127` 退出的工作负载仍被认证。宿主在启动前清除陈旧标记，teardown 后校验规范路径并删除以免成为产物。
- **解包标准系统 `env` shebang。** 由于内核对 `#!/usr/bin/env <target>` 执行 `execve` 时会先成功启动 `/usr/bin/env`，随后才由 `env` 发现 `<target>` 缺失或损坏，助手在调用 `os.execve` 前会对标准 `/usr/bin/env` 与 `/bin/env`（按 basename `"env"` 加规范系统路径或同 inode 识别，兼容 Ubuntu 25.10+ ARM64 的 uutils/BusyBox 多调用软链发行版，含直接 `#!` 链落到系统 `env` 的情形）最多解包 32 跳，使 `os.execve` 直接作用于真实目标程序；非系统的自定义 `*/env` 不解包而直接交由内核 `execve` 裁决。在 `env` 下，除 `-S` / `--split-string` 外的选项、空变量名赋值（`=foo`）以及含引号（`"`、`'`）、反斜杠（`\`）或 `$` 的 `-S` 行一律保守拒绝，不再近似模拟 `env -S` 引号语法；实测 `-S` 下的保守过度拒绝包括 `-i`、`-v`、`--debug`、`--unset=NAME`、`--chdir=DIR`、带引号目标（`-S "sh"`）以及超过 32 跳的合法链。
- **宿主二进制隔离。** 在 `probeBwrapCapabilities()` 于沙箱外宿主机执行 `--bwrap-bin` 或 `--prlimit-bin` 之前，启动器拒绝任何位于 `prCloneDir`、`artifactDir` 或 `launcherDir` 内的路径，防止 PR 自带可执行文件在宿主机执行或伪造隔离认证。
- **工作区凭据扫描。** 容器配方在运行 PR 命令前扫描被 gitignore 的凭据文件；`bwrap` 把同一检出以读写挂到 `/work`，故 `runBwrapRound()` 用可信宿主副本对实际检出执行 `scanIgnoredCredentials()`（每次调用实时构造剥离了 `GIT_DIR`/`GIT_WORK_TREE` 的安全 git 环境并启用配置加固），命中或扫描失败即拒绝。
- **启动时按原始字节密码学哈希核验 `HEAD`。** `prepare` 与 `run` 是两次独立调用且 `/work` 以读写挂载，先前轮次可修改已跟踪文件、置 `assume-unchanged`/`skip-worktree`、写入 `.gitignore`/`.git/info/exclude`/`.git/info/attributes`、配置 `core.ignoreCase=true`/`core.autocrlf=true`、利用已跟踪 `* text=auto` 的 clean 转换，或伪造 `.git/index` stat 缓存与校验和而保持 `HEAD` 不变。启动时启动器重跑 `gitStatusArgs`（按字面 `:(exclude,literal)` 排除本轮产物目录，并在 Linux 固定 `-c core.ignoreCase=false`）、拒绝非 `H` 索引位、拒绝活跃或软链 `.git/info/exclude` 与 `.git/info/attributes`、复用 `untrackedIgnoreSourceError`，并直接遍历 `git ls-tree -r -z HEAD` 对每个已跟踪文件的磁盘原始字节和软链目标计算 Git blob 哈希（同时核验文件类型与可执行位），仅放行已跟踪 `.gitattributes` 显式声明的精确 `ident`（`$Id: <oid> $`）与 `eol=crlf`（`\n`→`\r\n`）展开。
- **按最终挂载集收口密钥。** 模型密钥按**成品计划 `--` 之前实际绑定的每个源**校验，而非仅调用方提供的挂载：位于默认只读系统绑定下的密钥在沙箱内仍可读，而按轮撤销代理令牌够不到它。
- **不可变上下文与内嵌评审线程注入。** `prepare --execution bwrap --context-out <out>` 将抓取到的评审状态直接内嵌进受摘要保护的主上下文（`reviewState`，抓取失败记 `null`），不再在 `--context-out` 旁写任何额外宿主文件，从根源杜绝一轮 `prepare` 覆盖、误删或冲撞另一轮主快照。`prepare`（写前大小校验与同路径重试备份）、`verify-pr-bwrap-host` 与 `verify-pr-check` 共用单一导出常量 `MAX_HOST_CONTEXT_BYTES`（32 MiB，完整保留旧版两份各 16 MiB 文件的容量），超限快照在触碰磁盘前拒绝并保留既有可用快照。不含 `reviewState` 与摘要绑定 `reviewThreads` 的旧版上下文仅匹配带 PR 编号的 `pr<N>-review-threads.json`（同时识别 `pr` 与旧版 `number`），遇任何归属不明的 `<out>.review-threads.json` 或裸 `review-threads.json` 一律 fail-closed 要求重新准备。启动器在写盘前校验 `runId`、将经校验的主上下文字节冻结写入每轮独占 `<launcherDir>/context-<runId>.json` 供 `--run-checker` 复验，并通过不可变 `--ro-bind-data` 投递到 `/verify-context.json` 与 `/review-threads.json`（设 `QWEN_VERIFY_CONTEXT=/verify-context.json`）。
- **代理的客户端路径。** 出厂 provider 通过 `baseURL` 说 HTTP，并不读 `QWEN_VERIFY_PROXY_SOCKET`。由于沙箱 `lo` 已拉起，宿主编写的只绑 loopback 的 TCP→UDS 桥（`scripts/verify-pr-proxy-bridge.mjs`）以只读 `--ro-bind-data` 投递、在工作负载之前启动，`OPENAI_BASE_URL` 指向它。桥在沙箱 `tmpfs` 内发就绪信号；就绪始终不到达则不启动工作负载，故桥损坏时该轮 fail-closed。它**故意不**写进 `socketDir`——回收器对该目录用非递归 `rmdir` 是有意为之。
- **客户端路径必须可用，而不只是存在。** 代理只转发一条路径，且该路径由上游 URL 推导，因此 `OPENAI_BASE_URL` 带上同一个 base path，而非写死的 `/v1`；否则像 `/compatible-mode/v1` 这样带前缀的上游会在到达模型前就被 403 拒绝。provider 没有 API key 也拒绝启动，故启动计划把 `OPENAI_API_KEY` 设为本轮代理令牌。该值由宿主生成、在调用方 env 凭据过滤之后注入，因此调用方仍不能自带 `OPENAI_API_KEY`；真实上游密钥在宿主侧替换，绝不进入沙箱。
- **以正面后端披露取代散文否定语法解析。** 在 `**Boundary.**` 里解析自由英文否定语法输入空间无界、两个方向都曾实测出错。因此 `boundaryLineWarnings()` 在 `bwrap` 轮次只要求正面披露（`**Boundary.**` 行必须点名 `bwrap` 或 `bubblewrap`），并对矛盾的结构化 `backend=` 或已知边界模式 `mode=` 令牌发出告警（忽略句末标点以及 `execution mode=prlimit-only.`、`mode=2` 等非边界标签）；对实际边界的 fail-closed 强校验由 `checkExecutionRecord()` + `checkBoundary()` 承担。

## 4. 约束与残余风险

- **共享宿主机内核：** `bwrap` 与宿主机共享 Linux 内核；它为可信 PR 提供凭据、文件系统、PID、IPC、UTS 与网络收口，而非硬件虚拟化边界。
- **共享宿主机用户态：** 工具链来自宿主机 `/usr` 与挂载的 `/opt/*`，而非固定 OCI 镜像。EL8 宿主机系统 Python 3.6.8 无法运行要求 Python 3.7+ 的测试套件；单 UID 映射（`<uid> 0 1`）下 `chown` 会返回 `EINVAL`。
- **`bwrap 0.4.0` 无 `tmpfs --size`：** 较老版本 `bwrap` 不支持 `--tmpfs` 容量上限，且 cgroup v1 宿主机缺少非特权内存/PIDs cgroup 配额（记录为 `resourceBudgetMode: "prlimit-only"`）。

## 5. 验证计划与验收标准

- `scripts/tests/verify-pr-bwrap-host.test.js` 通过 BPF 生成单测、非法挂载/凭据环境变量拒绝单测（含未列名的 `$HOME/.*` 点目录与软链凭据目录）、跨宿主机全部 POSIX shell 的 exec 探针单测，以及真实 Linux 集成测试（在缺少 `bwrap` 或非特权 userns 的宿主机上自动跳过）：覆盖 `--preflight`、6 个命名空间隔离、真实 seccomp 拦截嵌套 `unshare --user` / `bwrap` 且 Node `worker_threads` 正常、凭据与符号链接隐藏、`--unshare-net` + UDS 模型代理经回环桥全链路与令牌吊销、完整 `runBwrapRound` -> `verify-pr-check.mjs` 通过，以及各类 fail-closed 拒绝（升级/外部 PR、HEAD 不匹配的 clone、伪造 `.git/index` stat 缓存、`ident` 修改、忽略源隐藏负载、摘要篡改、超时回收、替换产物目录软链、伪造 `boundary.json`）。
- 更新后的 `verify-pr-check.test.js`、`verify-pr-prepare.test.js`、`verify-pr-credential-scan.test.js`、`verify-pr-vm-lifecycle.test.js`、`verify-pr-vm-runner.test.js` 以及回归套件 `verify-pr-model-proxy.test.js`、`qwen-triage-workflow.test.js` 全量通过且无回归。
- 所有新增与修改文件均通过 `npm run lint` 与 `npm run format` 检查。
