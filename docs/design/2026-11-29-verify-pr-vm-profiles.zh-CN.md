# `/verify-pr` MicroVM Golden Rootfs 镜像 Profile（`java`、`browser`、`full`）与自动选型设计

[English](2026-11-29-verify-pr-vm-profiles.md) | [简体中文](2026-11-29-verify-pr-vm-profiles.zh-CN.md)

**状态：已实现并完成验证（基于 PR #18649 推进 Phase 4A）。日期：2026-11-29。**

## 1. 背景与目标

PR #18649 完成了 Phase 3A–3C，交付了 `standard` Node 22 golden rootfs（`golden-node22.ext4`）、标准 `qwen` CLI guest workload、本地 `--execution microvm` 一键编排器以及 4 端口只读依赖网关（已内置 `npm`、`npmmirror`、`maven`、`browser` 路由）。但触及 Java（`packages/managed-agent-server/`、`packages/sdk-java/`）或浏览器/Web Shell 套件（`packages/web-shell/`、`packages/browser-use/`）的 PR 仍无法在 `standard` 镜像内运行完整测试：镜像缺少 JDK 21 + Maven 3.9.11 与 Chromium，且 guest workload 尚未在启用端口 55 `maven` 路由时生成 `$HOME/.m2/settings.xml`。

Phase 4A 在完全保持既有 `standard` 基线兼容的前提下补齐这组能力：

1. **多目标 golden rootfs Dockerfile（`scripts/verify-pr-vm-rootfs.Dockerfile`）：** 新增 `java`（Temurin JDK 21 + 校验 SHA-512 的 Apache Maven 3.9.11）、`browser`（Debian Bookworm Chromium + 字体 + 可选预置 Playwright 浏览器缓存）与 `full`（`java` + `browser`）构建目标，同时保持 `standard` 作为最后一个默认阶段，确保既有不带 `--target` 的 `docker build` 命令 100% 向后兼容。
2. **Profile 感知的镜像构建与宿主资产发现（`scripts/verify-pr-vm-image.mjs`、`scripts/verify-pr-vm-host.mjs`）：** 按 profile 校验必需可执行文件（`java`/`javac`/`mvn` 与 `chromium|chromium-browser|google-chrome`），将 D8 净化范围扩展至 `.m2`、`.java` 与 Chromium 配置目录，按 profile 设定合理默认 ext4 容量，支持按 profile 发现对应 golden 镜像（`golden-java21.ext4`、`golden-browser.ext4`、`golden-full.ext4`），并对 manifest 中的 `profile` 执行 fail-closed 匹配校验。
3. **Guest 内 Maven/JDK/Playwright 运行时对接（`scripts/verify-pr-vm-guest-workload.py`）：** 当 rootfs 内存在对应工具链目录时自动导出 `JAVA_HOME`、`MAVEN_HOME` 与 `PLAYWRIGHT_BROWSERS_PATH`；当端口 55 依赖网关开启 `maven` 路由时，自动生成指向回环端口 55 `maven` 路由的 `$HOME/.m2/settings.xml`（`<mirrorOf>*</mirrorOf>`），所有单轮令牌继续由既有脱敏逻辑在收集前彻底擦除。
4. **本地编排器 Profile 自动选型（`scripts/verify-pr-vm-local.mjs`、`.qwen/skills/verify-pr/SKILL.md`）：** 新增 `--profile auto|standard|java|browser|full`、`--dep-maven-mirror <url>`、基于 merge-base 的确定性 PR diff 路径分类（`selectProfileForChangedFiles`）、按 profile 缩放的默认 guest 内存（`java`/`browser`/`full` 默认 4096 MiB，`standard` 保持 2048 MiB）与宿主侧按 profile 扩展的依赖网关预算；所需镜像或 manifest 缺失/不匹配时一律 fail-closed 拒绝，绝不静默降级。

## 2. 范围与约束

- **包含范围（Phase 4A）：**
  - `scripts/verify-pr-vm-rootfs.Dockerfile` 的多阶段目标（`base`、`java`、`browser`、`full`，BuildKit 下默认最终阶段 `standard`）。
  - `scripts/verify-pr-vm-image.mjs` 新增 `java`、`browser`、`full` profile、D8 `.m2`/`.java`/Chromium 清理与按 profile 默认 ext4 大小。
  - `scripts/verify-pr-vm-host.mjs` 新增按 profile 发现资产、`profileSatisfies()` 包含关系校验与 manifest `profile` 解析。
  - `scripts/verify-pr-vm-guest-workload.py` 新增端口 55 `maven` 路由的 `$HOME/.m2/settings.xml` 生成与 `JAVA_HOME`/`MAVEN_HOME`/`PLAYWRIGHT_BROWSERS_PATH` 自动探测。
  - `scripts/verify-pr-vm-local.mjs` 新增 `--profile`（`auto|standard|java|browser|full`）、`--dep-maven-mirror`、`selectProfileForChangedFiles()`、按 profile 默认内存与宿主侧按 profile 依赖网关预算。
  - `.qwen/skills/verify-pr/SKILL.md` 本地 microVM 配方精简更新，以及全部改动脚本的同级单测。
- **不在本次范围（留待 Phase 4B–5）：**
  - 将 `.github/workflows/qwen-triage.yml` 中的 CI `verify` job 迁移到 microVM（Phase 4B）。
  - 在 microVM rootfs 内运行 MySQL/Hosted 集成层（沿用 `packages/managed-agent-server/AGENTS.md` 与 `2026-11-14-verify-pr-java-container-recipe.zh-CN.md` 约定，仍归 CI 权威）。
  - 将 `verify-pr-prepare.mjs` 省略 `--execution` 时的默认值从 `container` 切换为 `microvm`（Phase 5）。
- **向后兼容：** 在 BuildKit（`DOCKER_BUILDKIT=1`）下 Docker 构建省略 `--target` 时仍只构建 `standard`（经典构建器请显式传 `--target standard`）。`verify-pr-vm-image.mjs`、`discoverLocalVmDefaults()`、`preflightLocalMicrovm()` 与 `runLocalMicrovmRound()` 省略 `--profile` 时仍默认 `standard`，保持原有文件名（`golden-node22.ext4`）、镜像大小（`3072` MiB）与 guest 内存（`2048` MiB）完全不变。`minimal` 仍保留给 `build-golden` 与 `verify-pr-vm-host.mjs` 构建自定义非 `qwen` 测试镜像使用，`verify-pr-vm-local.mjs` 会明确拒绝 `minimal`（因其不含标准 `qwen` 轮次所需的 `qwen` CLI）。

## 3. 设计决策

### 3.1 以 `standard` 作为最终默认阶段的多目标 Dockerfile

- 将 `FROM base AS standard` 放在 Dockerfile 最后一段，可保证所有不带 `--target` 的既有 `docker build -f scripts/verify-pr-vm-rootfs.Dockerfile` 命令在 BuildKit（`DOCKER_BUILDKIT=1`）下仅构建 `base -> standard`，不会拉取 Java 或 Chromium 依赖；使用经典构建器时请显式传 `--target standard`。
- **`java` 目标：** 将固定版本 Temurin JDK 21 GA（`jdk-21.0.13.1+2`）安装至 `/opt/java/openjdk`（自动映射 `amd64 -> x64`、`arm64 -> aarch64`）并强制按架构校验 SHA-256（默认 `JDK_SHA256_X64`/`JDK_SHA256_AARCH64`，覆盖 `JDK_DOWNLOAD_URL` 时强制要求提供 `JDK_SHA256`），将 Apache Maven 3.9.11 安装至 `/opt/maven`（与 `.github/workflows/sdk-java.yml` 的 `MAVEN_VERSION` 及强制校验的固定 `MAVEN_SHA512` 对齐，支持 `ARG MAVEN_DOWNLOAD_URL` 覆盖），在 `/usr/local/bin/` 下建立 `java`、`javac`、`jar`、`mvn` 软链，并清除 `/root/.m2`、`/home/node/.m2`、`/root/.java`、`/home/node/.java`。
- **`browser` 目标：** 通过 `--no-install-recommends` 安装 Debian Bookworm `chromium` 及核心字体（`fonts-liberation`、`fonts-noto-color-emoji`、`fonts-dejavu-core`），同时清理 `dbus` 新生成的 `/etc/machine-id` 与 `/var/lib/dbus/machine-id`；支持可选 `ARG PLAYWRIGHT_VERSION`（默认为空）将 Playwright 精确版本 Chromium 预置到全员可读的 `/opt/ms-playwright`。
- **`full` 目标：** 基于 `FROM java AS full` 叠加相同的 Chromium 与字体层，供同时改动 Java（Managed Agent）与 Web Shell UI 的跨栈 PR 在单个隔离 microVM 内完成验证。

### 3.2 Profile 校验、资产发现与 Fail-Closed 匹配

- `verify-pr-vm-image.mjs` 支持五种 profile：
  - `standard`（默认 3072 MiB）：`node`、`git`、`python3`、`qwen`、`ip`、`poweroff|busybox`
  - `minimal`（默认 3072 MiB，`build-golden` 自定义测试镜像用）：`python3`、`poweroff|busybox`
  - `java`（默认 4096 MiB）：`standard` + `java`、`javac`、`mvn`
  - `browser`（默认 4096 MiB）：`standard` + `chromium|chromium-browser|google-chrome`
  - `full`（默认 5120 MiB）：`java` + `chromium|chromium-browser|google-chrome`
- `verify-pr-vm-host.mjs` 按 profile 查找对应 golden 镜像文件名（`standard -> golden-node22.ext4, golden-rootfs.ext4`；`java -> golden-java21.ext4, golden-java.ext4, golden-full.ext4`；`browser -> golden-browser.ext4, golden-chromium.ext4, golden-full.ext4`；`full -> golden-full.ext4`），并支持按 profile 环境变量覆盖（`QWEN_VERIFY_VM_ROOTFS_<PROFILE>` 对含 `STANDARD` 在内的全部 profile 生效，优先级为 `--rootfs` -> `QWEN_VERIFY_VM_ROOTFS_<PROFILE>` -> 通用 `QWEN_VERIFY_VM_ROOTFS` -> 按 profile 文件名发现）。所有 profile 查表均使用 `Object.hasOwn` 防止 `toString`/`constructor` 等原型链键绕过守卫。
- `profileSatisfies(actualProfile, requiredProfile)` 编码严格超集关系（`full` 满足 `java`/`browser`/`standard`/`minimal`；`java` 与 `browser` 均满足 `standard`/`minimal`）。对 `java`/`browser`/`full`，`preflightLocalMicrovm()` 要求旁侧 golden manifest 存在且声明满足条件的 `profile`，否则明确 fail-closed（`ready: false`，报 `manifest-required:<profile>`、`manifest-profile-missing:<profile>` 或 `manifest-profile-mismatch:<actual>!=<required>`），绝不静默启动缺工具镜像。

### 3.3 确定性 PR Diff 自动选型（`--profile auto`）

- `selectProfileForChangedFiles(paths)` 忽略纯 Markdown 文档（`*.md`）并按大小写不敏感方式匹配：
  - Java 范围：`/^packages\/(managed-agent-server|sdk-java)\//i`
  - Browser 范围：`/^packages\/(web-shell|browser-use)\//i`
- 两者均命中 -> `full`；仅命中 Java -> `java`；仅命中 Browser -> `browser`；否则 -> `standard`。
- 传入 `--profile auto` 时，`runLocalMicrovmRound()` 在分配运行目录或调用 `prepare` 之前先执行与 profile 无关的硬件后端能力检查（`probeCapabilities` + `selectBackend`），缺少 KVM/vfkit 时立即 fail-fast。随后执行宿主侧 `prepare`（或校验 `--context`，在任何 git 调用前拒绝 `null`/数组/非对象快照与非 40-hex OID），在对象读取前调用 `promisorLazyFetchHardeningError(realClone)` 拦下 Git < 2.45 的 promisor 克隆并拒绝存在有效 `.git/info/grafts`/`GIT_GRAFT_FILE` 的仓库，再通过复用 `GIT_HARDENING` 与 `GIT_SAFE_ENV_OVERRIDES`（`GIT_NO_LAZY_FETCH=1`、`GIT_NO_REPLACE_OBJECTS=1`）的硬化只读命令先计算 `git merge-base <baseRefOid> <headRefOid>` 并对比 `git diff --no-ext-diff --no-textconv --ignore-submodules=none --name-only -z --no-renames <mergeBase> <headRefOid> --`，避免基线分支后续提交污染选型、确保 gitlink 子模块变更不被忽略，且防止 promisor 懒拉取、`refs/replace/*` 或 graft 在宿主机生效；最后执行 `preflightLocalMicrovm({ profile: resolvedProfile })` 与 rootfs SHA-256 校验后才启动 VM。`--preflight` 不接受 `--profile auto`（因 preflight 无 PR diff）。

### 3.4 Guest Maven 镜像、溯源与工具链自动配置

- 在 `scripts/verify-pr-vm-guest-workload.py` 中，`configure_runtime_toolchain_env()` 探测 `/opt/java/openjdk/bin/java` 与 `/opt/maven/bin/mvn`，导出 `JAVA_HOME`/`MAVEN_HOME` 并将两个 `bin` 目录前置到 `agent_env["PATH"]`（保留 `guest-init` 既有 PATH，确保纯 `/opt` 布局可直接执行）；当 `QWEN_VERIFY_DEP_GATEWAY_URL` 为回环地址且 `QWEN_VERIFY_DEP_GATEWAY_ROUTES` 包含 `maven` 时，在降权 `chown` 前自动写出 XML 转义后的 `$agent_home/.m2/settings.xml`（`<mirrorOf>*</mirrorOf>` 指向 `${base_dep}/maven`）。由于 Linux 下 JVM 从 `/etc/passwd`（`/home/node`）而非 `$HOME` 解析 `user.home`，只要存在 `/opt/maven`、系统 PATH 中的 `mvn`（`shutil.which`）或启用了 `maven` 路由，workload 同步注入 `MAVEN_OPTS=-Duser.home=<agent_home>`，确保非 root `node` 用户下 Maven 自动读取 `$agent_home/.m2/settings.xml` 并写入可写的 `$agent_home/.m2/repository`。当存在预置只读 `/opt/ms-playwright` 时，`prepare_playwright_cache()` 会在每轮可写的 `$agent_home/.cache/ms-playwright` 下为各预置版本建软链（跳过 `__dirlock` 与 `.links`，让本轮缓存拥有独立可写的锁目录与包链接目录）并将 `PLAYWRIGHT_BROWSERS_PATH` 指向该可写目录，使非 root Playwright 既复用预置版本又能拉取新版本而不触发 `EACCES`。由于 D8 净化清除了 `/opt/maven/conf/settings.xml`、`/usr/share/maven/conf/settings.xml`、`.m2`、`.mavenrc`、`.java`、`.keystore`、`.pki/nssdb` 与 Chromium/Chrome 配置及缓存目录（并在任一 D8 路径存在符号链接祖先、自身为符号链接或归档/解包树存在硬链接别名时 fail-closed 拒收），不会有陈旧凭据或 `_remote.repositories` 残留进入镜像。Maven 3.9 内置的 `external:http:*` 拦截器放行 `127.0.0.1`，而 HTTPS/443、公网 IP DNS 钉死与域名白名单（含 Playwright 1.61.1 官方 CDN 重定向主机 `playwright.download.prss.microsoft.com`）全部在 VM 外的宿主端口 55 网关强制执行；Maven 输出中的单轮令牌仍由 `redact_round_tokens()` 彻底脱敏。
- `verify-pr-vm-local.mjs` 新增 `--dep-maven-mirror <https-url>`（与 `--dep-npm-mirror` 对称，拒绝非 HTTPS URL 与内嵌凭据且错误消息绝不回显原始 URL），便于指定国内或企业 Maven 镜像（如 `https://maven.aliyun.com/repository/public`），并在宿主侧按重型 profile 放大依赖网关默认预算（`java` 默认 4000 请求 / 1.5 GiB；`browser` 默认 1500 请求 / 1 GiB / 单响应上限 256 MiB；`full` 默认 4000 请求 / 1.5 GiB / 单响应上限 256 MiB，均可由 `depGatewayOptions` 覆盖），同时在 `rejectedBudget > 0` 时返回 `depGatewayBudgetExceeded: true`。
- 默认 guest 内存按 profile 缩放：`java`/`browser`/`full` 默认 `4096` MiB（显式 `--mem-mib` 始终优先；`standard` 保持 `2048` MiB）。

## 4. 约束与风险

- **镜像体积与 jailer `fsize`：** `java`、`browser`、`full` ext4 镜像约 4–5 GiB；`runLocalMicrovmRound()` 已动态计算 `maxFsizeBytes = Math.max(4 GiB, rootfsBytes + 1 GiB)`，可自动适配更大镜像。
- **Playwright 浏览器版本匹配：** Debian 系统 `chromium` 可直接满足 `packages/browser-use` 回退与无头探针，而 `@playwright/test` 默认寻找其绑定版本的 Chromium——既可在构建镜像时传入 `PLAYWRIGHT_VERSION` 预置到 `/opt/ms-playwright`，也可在运行时通过端口 55 `browser` 路由（`PLAYWRIGHT_DOWNLOAD_HOST`）拉取。
- **microVM 内不含 MySQL：** `managed-agent-server` 的 SQL/MySQL 集成套件仍归 CI 权威，未运行时须记入 _Not covered_。

## 5. 验收标准

1. `scripts/verify-pr-vm-rootfs.Dockerfile` 在 BuildKit 下不传 `--target` 时默认构建 `standard`，并支持 `--target java`、`--target browser`、`--target full`，含固定 Temurin JDK 21 SHA-256、固定 Maven 3.9.11 SHA-512 校验与 D8 清理。
2. `verifyGoldenRootfsTools()` 与 `buildGoldenExt4Image()` 支持 `java`、`browser`、`full` profile，缺失 `java`/`javac`/`mvn` 或 `chromium` 时 fail-closed 拒绝，清除 `.m2`/`.java`/Chromium 路径，并应用按 profile 的默认 ext4 容量。
3. `discoverLocalVmDefaults()`、`profileSatisfies()` 与 `preflightLocalMicrovm()` 按 profile 发现对应 golden 镜像（`golden-java21.ext4`、`golden-browser.ext4`、`golden-full.ext4`），在 `java`/`browser`/`full` 缺少 manifest 或 manifest profile 不满足时 fail-closed 拒绝。
4. `verify-pr-vm-guest-workload.py` 自动导出存在的 `JAVA_HOME`/`MAVEN_HOME`/`PLAYWRIGHT_BROWSERS_PATH`，在启用 `maven` 路由时写出 XML 安全的 `$HOME/.m2/settings.xml`，且收集产物零令牌泄露。
5. `verify-pr-vm-local.mjs` 支持 `--profile auto|standard|java|browser|full`、`--dep-maven-mirror`、基于硬化 merge-base 的 `selectProfileForChangedFiles()`、按 profile 默认内存与宿主侧按 profile 依赖网关预算；全部单测、Prettier、ESLint、`py_compile` 与 `SKILL.md` 封闭语法测试均通过。
6. 在 Linux `aarch64` KVM 宿主机上真实构建 `java` 与 `browser` golden ext4 镜像，并通过真实 Firecracker + Jailer microVM 轮次在无网卡 guest 内运行真实 JDK 21 + Maven 3.9.11（经端口 55 Maven 镜像）与真实无头 Chromium，满足 `ok: true`、`checkExitCode: 0` 且零单轮令牌泄露。

## 6. 验证证据

于 Linux `aarch64` KVM 主机完成实测（2026-11-29）：

1. **多目标 OCI 构建 + 离线 `build-golden` ext4 镜像生成：**
   - 不传 `--target` 的默认 `docker build -f scripts/verify-pr-vm-rootfs.Dockerfile` 耗时 2.5s，仅构建 `standard`（含 `node v22.23.3`、`qwen 0.28.7`，不含 `java`/`chromium`）。
   - `--target java` 耗时 27.2s 完成 Temurin JDK 21 + 校验 SHA-512 的 Apache Maven 3.9.11 构建；`build-golden --profile java` 校验全部 36,388 条目并完成解包后全树审计，验齐 `java`/`javac`/`mvn`，产出 4.0 GiB `golden-java21.ext4` 与清单。
   - `--target browser` 耗时 46.3s 安装 Debian Bookworm Chromium（`156.0.8078.114`）及字体。实测 `build-golden --profile browser` 捕获并修复了一个真实兼容性问题（`normalizeTarMemberPath` 原本拒绝了 Debian 合法 systemd 转义单元文件 `usr/lib/systemd/system/system-systemd\x2dcryptsetup.slice`；改为在继续拦截 `\0`/`\r`/`\n` 与 `/`、`\` 边界 `..` 穿越的前提下放行合法反斜杠）。重跑通过全部 44,689 条目，D8 清除了 `dbus` 带入的 `/etc/machine-id` 与 `/var/lib/dbus/machine-id`，验齐 `/usr/bin/chromium`，产出 4.0 GiB `golden-browser.ext4`。
2. **真实 Firecracker v1.18.0 + Jailer + `/dev/kvm` 端到端闭环：**
   - **实测 A（`--profile auto` -> `java` + 4 端口 Maven 网关，35.9s）：** 捕获并修复了仅在真实 JVM 中暴露的缺陷（Linux 下 JVM 的 `user.home` 读取 `/etc/passwd` 的 `/home/node` 而非 `$HOME`，导致 `mvn validate` 报 `LocalRepositoryNotAccessibleException`）；通过注入 `MAVEN_OPTS=-Duser.home=<agent_home>` 修复后重跑全链路通过（`ok: true`、`verdict: "merge-ready"`、`checkExitCode: 0`、`teardownStatus: "destroyed"`）：非 root `node`（UID 1000）编译运行 Java 21 `record`（`JAVA21_OK:hello:ver=21`），真实 Apache Maven 3.9.11 原生读取 `<agent_home>/.m2/settings.xml`，经 virtio-vsock 端口 55 解析 `com.example:tiny-parent:1.0.0`（`.pom` 与 `.pom.sha1`，`depAccepted: 2`）并输出 `BUILD SUCCESS`，网关令牌全部脱敏为 `<redacted-round-token>`（`leakedTokens: []`）。
   - **实测 B（`--profile auto` -> `browser` + 真实无头 Chromium，31.5s）：** 全链路通过（`ok: true`、`verdict: "merge-ready"`、`checkExitCode: 0`、`teardownStatus: "destroyed"`）：非 root `node`（UID 1000）在无网卡 guest 内基于 `/dev/shm` tmpfs 运行无头 `Chromium 156.0.8078.114`，执行页面 JS（`data-js="ran"`）并截取 5,292 字节真实 PNG（`evidence/01-chromium-shot.png`），通过 `sanitize_png_evidence`、端口 52 收集器与 `verify-pr-check.mjs`。
3. **静态检查与单元测试：**
   - Prettier、ESLint、`python3 -m py_compile`、非 root（UID 1000、断网）容器 6 套核心测试与全量 18 套脚本回归（含 `SKILL.md` tree-sitter-bash 审计）均全部通过。
