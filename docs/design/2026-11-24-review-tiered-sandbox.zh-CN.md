# `/review` 分层沙箱执行代码方案设计

[English](2026-11-24-review-tiered-sandbox.md) | [简体中文](2026-11-24-review-tiered-sandbox.zh-CN.md)

**状态：** Phase 1、Phase 2-B、Phase 2-A、Phase 2-D 与 Phase 2-E 已实现（信任分类与高风险强制升级、轻量容器硬化与可验证回收、面向 `trusted-shared-kernel` 的 Linux bubblewrap `bwrap` 轻量兜底后端、分层 fail-closed 后端选路与启动计划器、`guest-exec-v1` UDS/vsock 本地微虚机实时执行桥接含纯内容打包与身份核验 VMM 回收、旁路子命令门禁、结构化边界披露、CI workflow 切换至 `QWEN_REVIEW_SANDBOX=tiered` 并联动 fail-closed 的 `QWEN_REVIEW_FORCE_HARDWARE` 与按行为探测的生产 CLI 能力门禁，以及操作者 opt-in 的外部内容白名单降级至硬化共享内核档）；云端 `provider-vm` HTTP/SDK 数据面与可选的微虚机化 `drive` 执行作为后续阶段。
**日期：** 2026-11-24
**关联文档：** [`/verify-pr` 分信任等级 microVM 隔离设计](2026-11-23-verify-pr-tiered-microvm.zh-CN.md)、[Review CPU for Tokens](review-cpu-for-tokens.md)

## 1. 问题陈述

`/review` 会在多个机械验证子命令中执行被评审仓库的代码（`build-test`、`test-efficacy`、`test-delta`、`base-tree`，以及交互/脚本运行时探针 `drive`、`ab-drive`、`capture-tui`）。虽然 `packages/cli/src/commands/review/lib/sandboxed-exec.ts` 已为 `build-test`、`test-efficacy` 和 `test-delta` 引入了单层容器隔离（`off | auto | required`），但对照 `/verify-pr` 最近落地的分层微虚机沙箱优化（#18181），仍存在四个结构性缺口：

1. **缺少信任分级与高风险路径强制升级。** 对所有 PR 一视同仁，未区分作者信任级别（`local-owner`、`collaborator`、`external`、`unknown`）、是否来自 fork（`isCrossRepository`）或是否触及高风险路径（`package.json`、lockfile、`patches/`、`.github/workflows/`、`.qwen/`、可执行文件、符号链接、子模块）。
2. **仅支持单一共享内核容器且未做安全硬化与可验证回收。** `containerCommand()` 未启用 `--cap-drop=ALL`、`--security-opt=no-new-privileges:true` 与 `--pids-limit`；`killContainer()` 仅为 best-effort `rm -f`，不核验容器是否真正退出；缺乏面向硬件隔离后端（`firecracker`、`vfkit`、`provider-vm` / 阿里云 `fcsandbox`）的 fail-closed 适配层。
3. **存在宿主机直接执行旁路。** `drive`、`ab-drive` 与 `capture-tui` 直接在宿主机拉起 `tmux` 与 `bash -lc` 执行脚本，从未调用 `refuseUnsandboxedPhase()` 或读取 `review.sandbox`，即便策略为 `required` 或 `tiered` 仍会绕过沙箱边界。
4. **缺少结构化的执行边界披露。** `BuildTestReport`、`TestEfficacyReport`、`TestDeltaReport`、`DriveReport`、`AbDriveReport` 均未记录包含 `policy`、`prTrust`、`executionClass`、`backend`、`escalationReasons` 与 `teardownStatus` 的结构化 `executionBoundary` 字段。

## 2. 目标与非目标

### 目标

- 将 `/review` 对齐到 `/verify-pr`（#18181）确立的核心安全不变量：**不可信/高风险变更优先硬件隔离（microVM-first），受信低风险变更使用硬化共享内核容器，全链路 fail-closed，严禁静默降级到宿主机直接执行**。
- 保持 `off` 完全向后兼容，并在 Docker/Podman 主机上保留 `auto`/`required` 的容器优先选路，同时新增无容器 Linux 主机的 `bwrap` 兜底、共享内核运行的两步离线安装加固、`tiered` 分档模式及操作者作用域开关（`QWEN_REVIEW_SANDBOX_BACKEND`、`QWEN_REVIEW_BWRAP_RO_PATHS`、`QWEN_REVIEW_FORCE_HARDWARE`）。
- 硬化轻量容器档（最小权限 capability、禁止提权、PID 上限）并把超时回收升级为可核验状态的 `reapContainer()` / `killContainer()`。
- 建立统一的 fail-closed 后端选路与启动计划器接口，覆盖 `container`、`firecracker`（Linux KVM）、`vfkit`（macOS Apple Silicon + Seatbelt）与 `provider-vm`（阿里云 `fcsandbox` 自定义无公网/VPC 模板或一次性 ECS）。
- 为 `drive`、`ab-drive`、`capture-tui` 接入同一套 fail-closed 沙箱门禁，在 `required`、`tiered` 或 `QWEN_REVIEW_FORCE_HARDWARE=1` 下绝不静默在宿主机跑待审脚本。
- 在各执行子命令报告中附带结构化 `executionBoundary`，并在 `fetch-pr` 中以零额外 GitHub API 调用补齐 `authorAssociation` 与 `isCrossRepository` 供下游信任分类使用。

### 非目标（Phase 1 / 2-A / 2-B）

- 不把整个 `/review` 编排器 LLM Agent 塞进 microVM（遵循 `/verify-pr` 设计 §3.5：保留现有 `working_dir`、fan-out、覆盖台账与 `--fix` 宿主机写入目标，仅隔离待审代码的执行适配器）。
- 本次不配置生产云端 VM 凭据，也不在 `packages/cli` 中内置云端 `provider-vm`（`fcsandbox` / `aliyun-ecs`）的 HTTP/SDK 数据面（留作后续；本地微虚机后端 `firecracker` 与 `vfkit` 在硬件前提与 `QWEN_REVIEW_VM_BRIDGE_SOCKET` 就绪时可通过 `guest-exec-v1` UDS/vsock 实时执行，其余情况继续严格 fail-closed 拒绝，绝不静默降级）。

## 3. 架构与设计决策

### 3.1 策略档位与操作者作用域优先级

`review.sandbox` / `QWEN_REVIEW_SANDBOX` 支持四档有序策略：

| 策略       | 严格度序位 | 语义                                                                                                                                                                                                                                                                                                                                                                                                           |
| ---------- | ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `off`      | 0          | 直接在宿主机执行被评审代码（默认值，完全向后兼容）。若操作者环境设置了 `QWEN_REVIEW_FORCE_HARDWARE=1`，仍强制升级接管。                                                                                                                                                                                                                                                                                        |
| `auto`     | 1          | Docker 或 Podman 可用时走硬化容器；无容器 daemon 应答的 Linux 主机自动降落经探针验证的 `bwrap`（除非 `QWEN_REVIEW_SANDBOX_BACKEND=container` 关闭兜底）；均不可用时退回宿主机直接执行并通过 `executionBoundary.note` 披露。                                                                                                                                                                                    |
| `required` | 2          | 绝不无沙箱运行待审代码；优先要求可挂载的硬化容器，无容器 daemon 应答的 Linux 主机可降落经验证的 `bwrap`（或更强隔离）。均不可用时 fail-closed 拒绝。                                                                                                                                                                                                                                                           |
| `tiered`   | 3          | 基于 PR 信任级别与变更文件自动分档为 `trusted-shared-kernel` 或 `hardware-isolated`。受信低风险档优先使用硬化容器、无容器 daemon 应答的 Linux 主机可降落经验证的 `bwrap`（禁止降级宿主机；外部内容白名单降级仅限硬化容器、绝不使用 `bwrap`）；`hardware-isolated` 档必须使用硬件隔离后端（`firecracker`、`vfkit` 或 `provider-vm`），不可用时 fail-closed 拒绝，绝不静默降级为共享内核容器、`bwrap` 或宿主机。 |

**防仓库篡改规则：**

- `review.sandbox` 仅通过 `operatorReviewSettings()` 从 User / System / SystemDefaults 读取，忽略仓库 `.qwen/settings.json`。
- `QWEN_REVIEW_SANDBOX`、`QWEN_REVIEW_SANDBOX_BACKEND`、`QWEN_REVIEW_BWRAP_RO_PATHS`、`QWEN_REVIEW_FORCE_HARDWARE` 与 `QWEN_REVIEW_SANDBOX_IMAGE` 全部加入 `packages/cli/src/config/shared-env-keys.ts` 的 `PROJECT_ENV_HARDCODED_EXCLUSIONS`，并在读取点额外校验 `isFileSourcedEnvKey()`，仓库 `.env` / `.qwen/.env` 无法注入或放宽边界。
- 操作者环境变量与操作者配置同时存在时，`sandboxPolicy()` 始终取更严格的一侧（`off < auto < required < tiered`）。

### 3.2 信任分类与高风险强制升级（`lib/sandbox-trust.ts`）

规则与 `scripts/verify-pr-prepare.mjs` 保持同构，输入直接适配 `/review` 的 `PlanReport`（`fetch-pr` / `capture-local` 产物）：

- **`prTrust`**：
  - `local-owner`：本地 diff / 文件评审（`isLocal: true`，无 PR 目标）。
  - `collaborator`：同仓 PR（`isCrossRepository: false`）且 `authorAssociation` 属于 `OWNER`、`MEMBER` 或 `COLLABORATOR`。
  - `external`：fork PR（`isCrossRepository: true`）或非协作者关联（`CONTRIBUTOR`、`FIRST_TIME_CONTRIBUTOR`、`FIRST_TIMER`、`NONE`、`MANNEQUIN`）。
  - `unknown`：PR 评审缺少 `isCrossRepository` 或 `authorAssociation`，或值无法识别。
- **`executionClass`**：
  - `trusted-shared-kernel`：仅当 `prTrust` 为 `local-owner` 或 `collaborator`、`forceHardware` 为 false、PR 变更文件列表完整（非增量收窄或已降级回全量、`files.length === diffStat.files`、且 diff 捕获未崩溃/缺失）且零条强制升级规则命中时成立——或经下文操作者内容白名单 opt-in 降级的 `external` PR。
  - `hardware-isolated`：其余所有情况（`external`、`unknown`、`forceHardware`、PR 缺少或存在增量/不完整变更文件列表、畸形 plan JSON 或命中任意强制升级规则）。
- **强制升级触发器（`detectReviewMandatoryEscalations`）**：
  - 供应链与依赖清单：`package.json`、`package-lock.json`、`pnpm-lock.yaml`、`yarn.lock`、`bun.lock*`、`.npmrc`、`.yarnrc*`、`.pnpmfile.mjs`、`patches/**`、`pom.xml`、`.mvn/**`、`mvnw*`、`Cargo.toml`、`Cargo.lock`、`go.mod`、`go.sum`、`pyproject.toml`、`requirements*.txt`、`setup.py`、`Gemfile*`、`build.gradle*`、`settings.gradle*`、`gradlew*`。
  - CI / hooks / agent / git / review 配置：`.github/workflows/**`、`.github/actions/**`、`.husky/**`、`.qwen/**`、`.claude/**`、`.gitmodules`、`.gitattributes`。
  - 构建 / 沙箱 / 验证 / JS 执行型工具链配置：`**/scripts/**`、`build.{js,mjs,cjs,ts}`、`Dockerfile*`、`docker-compose*`、`(GNU)Makefile`、`*.mk`、`justfile`、`Taskfile.ya?ml`、`turbo.json`、`esbuild/vite/vitest/babel/webpack/rollup/jest/playwright/postcss/tailwind/next/prettier/eslint.config.*`、`tsconfig*.json`、`.eslintrc*`、`.prettierrc.{js,cjs,mjs}`。
  - 可执行文件、符号链接、子模块、二进制或路径遍历：git mode `100755`、`120000`、`160000`（从 unified diff 头部的 `new/deleted file mode`、`new/old mode` 与 `index <old>..<new> <mode>` 解析进入 `FileMetric.mode` 并由 `trustInputFromPlan` 透传）、`binary: true`、`..` 路径遍历段，或可执行脚本/二进制扩展名（`.sh`、`.bash`、`.zsh`、`.py`、`.rb`、`.pl`、`.ps1`、`.bat`、`.cmd`、`.exe`、`.dll`、`.so`、`.dylib`）。
  - 同时对 `file.path` 与 `file.renameFrom` 做路径归一化与检测，防止通过重命名或冗余斜杠绕过升级。
- **操作者 opt-in 的外部内容降级（Phase 2-D，`QWEN_REVIEW_ALLOW_EXTERNAL_CONTENT_CONTAINER`，默认关）：** 在无硬件隔离的 runner（如无 `/dev/kvm` 的阿里云 ECS）上，操作者可以允许 `external` PR 使用硬化共享内核容器，**仅当**其完整且非空的 diff 可证明不含可执行内容（空 diff 是零证据而非可证明非执行内容，保持 fail-closed）：无变更条目为重命名，可执行/symlink/submodule mode 与 binary 标记已由强制升级拦截，且每个变更路径落在窄白名单内——`docs/**` 下的 Markdown 加根目录 `README.md` / `CHANGELOG.md` / `CONTRIBUTING.md` / `LICENSE.md` 与无扩展名 `LICENSE`（仅 license 文件可无 `.md`；其余三个根 prose 文件必须带 `.md`）——同时零条强制升级、文件列表完整、`forceHardware` 关闭。降级只移除作者身份升级（`cross-repository-pr` / `external-author`），其余任何升级仍然优先。降级以 `downgradeReasons: ['external-content-allowlist']` 在分类与 `executionBoundary` 中如实披露，`prTrust` 保持 `external`——绝不静默。该键加入 `PROJECT_ENV_HARDCODED_EXCLUSIONS` 并经 `isFileSourcedEnvKey()` 读取，被审仓库无法自授共享内核档。与其它 review 沙箱键一致，凡 file-sourced（含 home `~/.qwen/.env`）一律忽略，操作者须通过 shell / runner 环境开启（该键没有 user-settings 路由）；被丢弃的 file-sourced 值是刻意的 no-op，而非静默授权。操作者接受的残差风险：执行的是 main 的工具链解析攻击者控制的*数据*（Markdown/frontmatter/夹具解析器 bug 仍可达）、install 仍拉取 main 锁文件依赖、持久池上共享内核逃逸仍触及 CI 凭据；白名单把注入代码面缩到零，但不消除共享内核边界。

### 3.3 轻量容器档硬化与 Linux `bwrap` 兜底后端（`lib/sandboxed-exec.ts`、`lib/bwrap-sandbox.ts`）

每次 `containerCommand()` 调用均强制附加以下硬化选项：

- `--cap-drop=ALL`：移除全部默认 Linux capability。
- `--security-opt=no-new-privileges:true`：阻断容器内通过 setuid/setgid 提权。
- `--pids-limit=512`：限制进程/线程数以防 fork bomb，同时兼容 Vitest / esbuild 合法并发 worker。
- 保留网络分权并引入两步离线生命周期脚本安装：在 `container` 与 `bwrap` 沙箱运行中（`isolateInstallScriptsOffline`），先经带树内约束与体积上限的结构化安全预检（`checkOnlineInstallSafety`），若发现无法在联网阶段证明零脚本执行的入口（不可解析/越界/超限的有效 npm 锁文件——存在 `npm-shrinkwrap.json` 时优先于 `package-lock.json`——或抓取期执行 `prepare` 的 npm git 协议/裸简写/`npm:` 别名依赖；经 `yaml` 结构化解析的 `pnpm-workspace.yaml`/`package.json`/`pnpm-lock.yaml` 中的 `configDependencies` 或 `hooks`；或不可读/悬空/越界/非常规文件的 `.npmrc` 或 `pnpm-workspace.yaml`；pnpm 的 git 解析锁文件条目允许通过，因为 `pnpm fetch --ignore-scripts --ignore-pnpmfile` 已抑制其构建脚本）直接 fail-closed 拒绝并披露；随后 Phase 1 在不执行任何 PR 钩子的前提下联网拉取依赖：npm 运行 `npm ci --no-audit --no-fund --ignore-scripts`，并通过原子临时文件 + `rename` 临时剥离根 `package.json`、各 workspace `package.json`、有效锁文件本地包及传递本地 `file:` 依赖清单中的 `scripts`（兼容 UTF-8 BOM 并解析仓内 symlink 目标，遇越界/悬空 symlink、损坏 JSON、清单不可写或 Phase 1 后恢复失败均 fail-closed，并在 `finally` 中逐字节恢复原文件）；pnpm 运行 `corepack pnpm fetch --ignore-scripts --ignore-pnpmfile --reporter=append-only --store-dir /qwen-review-pnpm/store`，写入挂载于 `/qwen-review-pnpm` 的宿主持有单次运行暂存目录（配 `XDG_CACHE_HOME=/qwen-review-pnpm/cache`，建于 `tmpDir` 之外并在 `finally` 中删除；若宿主机 `TMPDIR` 不可用且需要执行 pnpm 安装，则在 Phase 1 前直接 fail-closed 拒绝而非退回临时 store），只拉取 tarball 与元数据而不执行 `.pnpmfile.{cjs,mjs}` 或生命周期脚本（因此 `qwen-code` 本身这类带 `.pnpmfile.mjs` 的仓库也可正常工作，同时封堵 PR #16801 的云 IMDS/公网外泄窗口）。Phase 2 紧接着在断网 `kind: 'build'`（`--network none` / `--unshare-net`）下执行 `npm rebuild --no-audit --no-fund && npm run prepare --if-present`（npm）或 `corepack pnpm install --frozen-lockfile --offline --reporter=append-only --store-dir /qwen-review-pnpm/store`（pnpm，在完全断网下运行 `.pnpmfile.{cjs,mjs}` 与全部生命周期钩子）。两后端均在 `tmpDir` 之外创建宿主持有的单次运行 `corepackDir` 并挂载到 `/qwen-review-corepack`——仅在联网 Phase 1（零被审代码运行）挂载读写，在 Phase 2/`build`/`test` 挂载只读，并在 `finally` 中删除（若宿主机 `TMPDIR` 缺失或不可写则回退至沙箱内临时 `/qwen-review-home/.corepack-cache` tmpfs）——防止被审代码投毒未校验哈希的 corepack 缓存。独立的 Phase 2 完成戳（`node_modules/.qwen-offline-scripts-complete`）在不改变共享 `npmInstallComplete()` 谓词的前提下门控安装跳过：npm Phase 1 超时以及 Phase 2 超时、异常退出（`exitCode === null`）、pnpm 离线安装未产出可用 `node_modules` 或预算不足时先清标记再删 `node_modules`；pnpm Phase 1（`pnpm fetch`）失败仅清除离线完成戳而不破坏既有热 `node_modules`；非零 Phase 2 退出时清除安装标记以免后续运行复用离线脚本失败的树。
- 可验证回收（`reapContainer()` / `killContainer()`）：先执行 `<runtime> rm -f <name>`，再通过 `<runtime> inspect --format '{{.State.Running}}' <name>`（同时捕获 stderr）核验容器确已不存在（`No such container/object`）或已停止（`false`），返回 `'clean'` 或 `'failed'`（`ReviewTeardownStatus`），防止 daemon 断连或仍在运行的容器被误报为清理成功。

**Linux `bwrap` 轻量兜底后端（`lib/bwrap-sandbox.ts`，Phase 2-E）：**

- **优先级与选路：** 在 `trusted-shared-kernel`（以及 `QWEN_REVIEW_SANDBOX_BACKEND=auto` 下的 `auto`/`required`）中保持 **`container` 优先、`bwrap` 兜底**（CI runner 与 Docker/Podman 主机维持容器优先选路，同时两类共享内核后端共同升级为上述两步离线安装）；当无容器运行时应答时，Linux 主机在真实行为探针验证完整静态参数集（最小根、`--tmpfs /tmp`、`--tmpfs /var/tmp`、`--tmpfs /qwen-review-home`、`--remount-ro /`、user/pid/ipc/uts/cgroup-try/net 命名空间、`--cap-drop ALL`、`--hostname`、`--chdir /tmp`，使 0.4.x 版本下限自我约束，按解析出的可执行路径缓存且仅在连续两次干净非零退出时负缓存、单次瞬时 `exit 1` 或 spawn 超时不锁死）通过后自动降落 `bwrap`。显式设置 `QWEN_REVIEW_SANDBOX_BACKEND=bwrap` 直接强制走 `bwrap`（跳过容器 daemon 探测，`required`/`tiered` 下若不可用则 fail-closed 拒绝，`auto` 下将降级原因经 `executionBoundary.note` 透出）；设置 `QWEN_REVIEW_SANDBOX_BACKEND=container` 关闭 `bwrap` 兜底（在 `auto` 下无容器时仍会退回宿主机直接执行，若需禁止宿主机执行请使用 `required` 或 `tiered`）。`hardware-isolated` **一律拒绝** `bwrap`（且跳过容器 daemon 探测），且**仅因 `external-content-allowlist` 降级的外部 PR 仅限硬化容器**——在 `auto` 与显式 `bwrap` 下均拒绝降落 `bwrap`。
- **最小 tmpfs 根与凭据读隔离：** 区别于 `packages/core/src/sandbox/bwrap-execution.ts` 的 `--ro-bind / /`，`bwrapCommand()` 从空白 `--tmpfs /` … `--remount-ro /` 构造根视图，挂载清单为：只读宿主系统目录（`/usr`、`/bin`、`/sbin`、`/lib`、`/lib64`）、最小只读 `/etc` 白名单（DNS、TLS 信任根、动态链接库缓存、`passwd`/`group`、`localtime`、`alternatives`）、虚拟 `--proc /proc` 与 `--dev /dev`、从操作者可信 `PATH`（`$HOME` 仅取擦除后的 `safeEnv['HOME']` 与 `/etc/passwd`，均不可得时 fail-closed 仅挂叶子 `.../bin` 且不做 symlink 放大；含 `/usr/local/bin` 指向外部工具链的常规文件 symlink 目标，且拒绝放大到 `$HOME` 直接子目录、`$HOME` 点目录或其后代以及环境变量声明的凭据根及其后代）与可选操作者变量 `QWEN_REVIEW_BWRAP_RO_PATHS` 推导的窄只读工具链前缀（硬性双向拦截 `$HOME`、`.ssh`/`.aws`/`.qwen`/`.gnupg`/`.config`/`.kube`/`.docker`/`.npm` 及其 realpath 真实目标、自定义 `QWEN_HOME`/`XDG_CONFIG_HOME`、`tmpDir` 任意祖先、git 仓库根，以及经显式列表加后缀模式识别的环境变量凭据目录/文件根——如 `CARGO_HOME`/`RUSTUP_HOME`/`GRADLE_USER_HOME`/`NUGET_PACKAGES`/`DOCKER_CONFIG`/`GNUPGHOME`/`AZURE_CONFIG_DIR`/`KUBECONFIG`/`NPM_CONFIG_USERCONFIG`/`AWS_SHARED_CREDENTIALS_FILE`/`GIT_CONFIG_GLOBAL`/`PIP_CONFIG_FILE` 与 `*_CONFIG_DIR`/`*_CONFIG_HOME`/`*_CONFIG_FILE`/`*_CREDENTIALS*`/`*_TOKEN_FILE`，同时不影响 `JAVA_HOME`/`M2_HOME`/`GRADLE_HOME` 等工具链安装根目录；绝不把 `.../bin` 提升至任何点目录、`$HOME` 直接子目录或环境变量凭据根，同时保留叶子 `.../bin` 可用），以及分阶段读写挂载：`tmpDir`、全新 `/tmp` 与 `/var/tmp`、全新 `/qwen-review-home`（在 `--unshare-user` 下归属当前调用者 UID）、单次运行 `/qwen-review-corepack`（仅 Phase 1 `install` 读写，`build`/`test` 只读）与单次运行 `/qwen-review-pnpm`（仅 pnpm `install`/`build` 读写，`test` 省略）。
- **环境变量与 shell 卫生：** 兼容无 `--clearenv` 的旧版 `bwrap` 0.4.x，`bwrapCommand()` 直接返回白名单 `env`（裁剪 `PATH`、`COREPACK_HOME`、`containerEnv` 与 build/install 堆参数）供 `spawnSync` 传入；内部用 `/bin/sh -c` 执行（严禁 `-lc`，避免加载 `/etc/profile.d/*.sh` 注入宿主全局变量）。
- **网络与回收对齐：** 启用 `--unshare-user --unshare-pid --unshare-ipc --unshare-uts --unshare-cgroup-try --cap-drop ALL --new-session --die-with-parent`，`build`/`test` 强制加 `--unshare-net`（保留 `127.0.0.1` loopback UP，同时阻断公网外泄与云元数据服务如 `100.100.100.200` / `169.254.169.254`）；超时 `SIGKILL` 由内核通过 PID 命名空间连带回收全部后代进程（`teardownStatus: 'clean'`）。由于白名单 `env` 直接传给 `bwrap` 进程本身，PID 命名空间内 `/proc/1/environ` 不含宿主机密钥，且宿主父进程 `/proc/<pid>/fd` 不可达。报告诚实披露 `executionBoundary.backend: 'bwrap'`。
- **相对容器的残差权衡：** 复用宿主 `/usr` 与工具链二进制（不提供容器镜像根一致性），无 cgroup `--pids-limit` 等价物（避免使用按宿主 real UID 全局计数的 `RLIMIT_NPROC`），且不自动提升 shim 型版本管理器根目录（`~/.pyenv/shims`、`~/.asdf/shims`、`~/.local/share/mise/shims`、`~/.volta/bin`——需非 Node shim 工具时由操作者通过 `QWEN_REVIEW_BWRAP_RO_PATHS` 显式提供运行时前缀，Node 本身由 `process.execPath` 自动解析）。在根 `prepare` 会触发全仓构建的 pnpm monorepo 中，离线 `pnpm install --frozen-lockfile --offline` 会在作用域构建前执行一次根 `prepare`（与单阶段 `pnpm install` 一致）。

### 3.4 分层后端适配器与 fail-closed 选路（`lib/sandbox-backends.ts`）

定义与 `scripts/verify-pr-vm-runner.mjs` 对齐的后端抽象边界：

- 支持的硬件隔离后端：
  - `firecracker`（Linux KVM `/dev/kvm` + `firecracker` + `jailer` + 操作者配置的可读普通文件 kernel/rootfs 资产）。
  - `vfkit`（macOS Apple Silicon `arm64` + `vfkit` + 强制模式 Seatbelt `sandbox-exec` + 操作者配置的可读普通文件 kernel/rootfs 资产）。
  - `provider-vm`（阿里云 `fcsandbox` 显式自定义无公网/VPC 隔离模板——拒绝 `default`、`base`、`python`、`code-interpreter` 与含空白模板名——或一次性 `aliyun-ecs`，且要求合法 `https://` 端点 URL）。
- `hardware-isolated` 选路顺序：
  1. 若 `QWEN_REVIEW_SANDBOX_BACKEND` 显式指定硬件后端（`firecracker`、`vfkit`、`provider-vm`），仅校验该后端（不可用或为 `hardware-isolated` 指定了 `container` 均 fail-closed 拒绝）。
  2. 否则按宿主原生优先级探测：`firecracker`（Linux）→ `vfkit`（macOS arm64）→ `provider-vm`（云端兜底）。
- 每个硬件后端提供纯函数启动计划构造器（`buildReviewBackendPlan`），用于前置校验依赖而不直接执行不可信代码。
- **本地 microVM `guest-exec-v1` 实时桥接（`lib/guest-exec-bridge.ts`，Phase 2-B）：**
  - 当本地微虚机后端（`firecracker` 或 `vfkit`）满足全部宿主前提**且**操作者通过 `QWEN_REVIEW_VM_BRIDGE_SOCKET` 提供合法的非符号链接 Unix Domain Socket（经操作系统 `sun_path` 字节上限与 `lstatSync().isSocket()` 核验，且通过 `PROJECT_ENV_HARDCODED_EXCLUSIONS` 阻断仓库 `.env` 注入）时，`selectReviewSandboxBackend()` 返回 `kind: 'hardware-bridge'`，`sandboxVerdict()` 返回 `kind: 'microvm'`。
  - **零宿主 RW 挂载（对齐 D5）与会话连续性：** `packWorkspaceFiles()` 按纯内容上传普通文件（`F`/`D`/`V` 帧），通过 `realpathSync` 核验子目录严格位于工作区根目录内并用 `O_NOFOLLOW` 打开文件，强制文件数、单文件与总字节预算上限，拒绝 symlink、FIFO、socket、设备节点与路径遍历。多命令阶段（`build-test` 的 `install` → `build` → `test`、`test-delta` 的 lockfile 安装 → baseline 测试重跑，以及 `test-efficacy` 变异探针）传递经校验的 `workspaceSessionId` 与 `workspaceMode`（`replace` / `sync` / `overlay` / `reuse`），使 guest 内安装的 `node_modules` 与编译产物在同一次 guest 会话中连续复用而不触碰宿主工作树，并通过 guest 侧真实完整性标记探测（`test -f node_modules/<marker>`）核验安装完成（绝不查宿主目录），阶段结束时通过显式 `C` 帧清理。`closeGuestSessionSync()` 仅在收到完整、会话绑定的 ACK 时才承认清理完成，ACK 必须匹配 `runId`、`workspaceSessionId`、`sessionSha256` 和进程退出状态；仅有 exit 0、缺失/截断 ACK 或错误发送者一律记为 `'partial'`，绝不谎报为已清理。由于该 ACK 形状比最初的「裸 session id」契约更严格，清理握手使用独立协议令牌 `guest-exec-close-v2`（命令执行仍为 `guest-exec-v1`）：回答不同协议令牌（例如 `A guest-exec-v1`）的 peer 会在握手处失败并返回明确点名协议偏差的 `reason`；回声 `H` 且返回未绑定 ACK 的 peer 报未绑定 ACK 原因（不重试）；接受 `H` 但拒绝 `C` 的 peer 报缺失 ACK 原因——以上所有情形都会由 `executionBoundary.note` 透出具体 `reason`，而不是给出无法解释的 `partial`。若 peer **显式拒绝**该版本令牌（回 `R`），客户端会用同一份 JSON `C` 载荷在 `guest-exec-v1` 上重试一次：已升级到 JSON 契约但仍按基础令牌校验 `H` 的 collector 因此能被正常清理，而不是每次都遗留会话（若重试后的 `guest-exec-v1` 交换仍失败，则返回包含具体失败原因的复合协议偏差 `reason`）。只有显式拒绝才触发重试——「回声但 ACK 未绑定」绝不重试，弱 peer 无法被抬举成假的 `clean`。安装失败会记录 `installError`，后续探针返回 `not-run`，不会跳过或重复安装。三个阶段（含 `test-efficacy`）都会在安装退出 0 后探测 guest 侧完整性标记，因此「退出 0 但没有生成 `node_modules`」会被判为 `not-run`，而不是浪费 N 次探针后报 `no-output`。
  - **二进制帧协议与防截断：** 采用 `1B ASCII kind + 4B uint32 BE length + payload`（`H`/`A` 握手、`X` 命令请求并仅注入白名单 `guestCommandEnv()`、`C` 会话关闭、`O`/`E` 受限输出分片、`Z` 结束帧并由宿主独立重算 stdout/stderr SHA-256 比对、`R` 拒绝帧）。缺失 `Z` 帧、EOF 残留半帧、超帧长/总字节上限、非法 exitCode+signal 组合或摘要不匹配一律以 `EPROTO` fail-closed，绝不伪装成 exit 0。
  - **同步适配与身份核验回收：** `executeViaGuestBridgeSync()` 通过极简原始字节泵子进程配合 `spawnSync` 硬超时为同步调用方（`build-test`、`test-efficacy`、`test-delta`）提供微虚机执行，所有协议语义与摘要校验留在父进程单一实现。超时或协议异常时，若配置了 `QWEN_REVIEW_VM_PID_FILE`，`reapVmWorker()` 先拒绝 symlink PID 文件及宿主自身 PID，并严格仅核验可执行名（`comm`、`argv[0]`、Linux `/proc/<pid>/exe`，忽略二进制替换后的 `(deleted)` 后缀，绝不匹配任意 `argv[1..]` 参数子串），再依次 `SIGTERM` → `SIGKILL` → 确认进程退出，返回可审计的 `teardownStatus`（`'clean' | 'partial' | 'failed'`）。
  - **Fail-closed 兜底：** 若硬件前提缺失、`QWEN_REVIEW_VM_BRIDGE_SOCKET` 未配置或非法，或选定 `provider-vm` 尚无数据面连接，`sandboxVerdict()` / `refuseUnsandboxedPhase()` 仍严格 fail-closed 拒绝，绝不降级为共享内核容器或宿主机。

### 3.5 执行面覆盖与旁路封堵

| 子命令          | 执行待审代码方式               | 策略门禁行为                                                                                                                                                                                                             |
| --------------- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `build-test`    | `npm ci`、build、test          | 调用 `refuseUnsandboxedPhase(root, ..., trustContext)`；在 `BuildTestReport` 中记录 `executionBoundary` 与 `teardownStatus`。                                                                                            |
| `test-efficacy` | mutation 与 revert Vitest 探针 | 调用 `refuseUnsandboxedPhase(probeWorktree, ..., trustContext)`；在 `TestEfficacyReport` 中记录 `executionBoundary` 与 `teardownStatus`。                                                                                |
| `test-delta`    | 基线侧失败测试重跑             | 调用 `refuseUnsandboxedPhase(baseline, ..., trustContext)`；在 `TestDeltaReport` 中记录 `executionBoundary`。`tiered` 下必须传入 `--plan`；缺失时信任上下文未知，基线重跑会 fail-closed 拒绝并在 note 中给出可操作提示。 |
| `base-tree`     | 委托 `build-test` 构建         | 自动继承 `build-test` 的门禁与拒绝语义。                                                                                                                                                                                 |
| `drive`         | 宿主机 `tmux` + `bash -lc`     | 调用 `refuseHostExecutionPhase()`；在 `required`、`tiered` 或 `QWEN_REVIEW_FORCE_HARDWARE=1` 下不启动 `tmux`，直接返回 `outcome: 'unavailable', observed: false` 及 `executionBoundary`。                                |
| `ab-drive`      | 双臂宿主机 `tmux` + `bash -lc` | 调用 `refuseHostExecutionPhase()`；在 `required`、`tiered` 或 `QWEN_REVIEW_FORCE_HARDWARE=1` 下不启动 `tmux`，直接返回 `observed: false` 及 `executionBoundary`。                                                        |
| `capture-tui`   | 宿主机 `tmux` + TUI 截屏       | 调用 `refuseHostExecutionPhase()`；在 `required`、`tiered` 或 `QWEN_REVIEW_FORCE_HARDWARE=1` 下在启动 `tmux` 与写 `--out` 前直接 `refuse(...)`（exit 3）。                                                               |

### 3.6 零额外 API 信任透传（`fetch-pr.ts` & `lib/platform/github.ts`）

`githubReader.getFetchMeta()` 本身已调用 `gh pr view --json ...`。只需在字段列表中追加 `authorAssociation`，即可将其填入 `FetchMeta.authorAssociation` 并随 `isCrossRepository` 和 `files` 一同落盘到 `fetch-pr` 的 plan JSON。下游 `build-test`、`test-efficacy`、`test-delta` 在有 `--plan` 时直接推导 `ReviewTrustInput`（缺少 PR 元数据时在 `tiered` 下按 `unknown` fail-closed 处理）。

**执行前读取信任上下文。** plan 位于容器可读写的评审临时目录内，被审代码在一次受信运行期间可以改写它。因此每个阶段都只在执行第一条命令前读取一次 `ReviewTrustInput`，报告使用这份已捕获的值；`build-test` 不再在构建结束后重读 plan 来生成 `executionBoundary`。这不影响门禁不变量：`hardware-isolated` 的 plan 在任何被审代码执行前就被拒绝，因而其代码没有机会改写 plan；受信运行的后续阶段可能看到被改写的 plan，但这个 PR 本来就已经被允许执行，且被改写的 plan 无法让 `hardware-isolated` 运行获得执行许可。完全没有信任上下文的执行会如实标记为 `executionClass: 'unclassified'`，而不是误标为 `hardware-isolated`。

### 3.7 CI Workflow 切换（Phase 2-A：`.github/workflows/qwen-code-pr-review.yml`）

`Resolve review sandbox` 预检与 `Run review` 步骤在 CI 中无条件强制启用 `tiered`，彻底移除所有 `policy='off'` 降级路径：

- **解耦容器就绪态与策略输出：** `Resolve review sandbox` 探测 `/usr/bin/docker info` 并通过 `.github/scripts/resolve-sandbox-image.mjs` 解析 digest-pinned 镜像，经由 `$GITHUB_OUTPUT` 输出 `policy=tiered` 与 `force_hardware=''|1`（通过表达式上下文而非 `$GITHUB_ENV` 传递给 `Run review`，防止后续步骤篡改）。`container_ready` 只是 shell 局部变量并体现在 step summary 中，**不是** step output。
- **容器就绪路径（`container_ready=true`、无操作者覆盖时 `force_hardware=''`）：** `Run review` 收到 `QWEN_REVIEW_SANDBOX=tiered`、`QWEN_REVIEW_FORCE_HARDWARE=''` 与 digest-pinned `QWEN_SANDBOX_IMAGE`。操作者在 runner 上设置的 `QWEN_REVIEW_FORCE_HARDWARE` 仍会在该路径强制 `force_hardware=1`：预检按 CLI 完全一致的 `.trim().toLowerCase()` 语义解析（仅去除首尾空白——`o n` 这类内部空白在两侧同样不被识别），`1/true/yes/on` 判真、`0/false/no/off` 为显式关闭，其余非空值发出 `::warning::`，使拼错的紧急开关不会静默失效。受信同仓低风险 PR（`trusted-shared-kernel`）在硬化容器内执行；外部/fork PR 及触及高风险路径的 PR（`hardware-isolated`）要求硬件隔离后端（microVM 桥接），不可用时 fail-closed 退化为静态审查（该策略不包含 agent 自身的 shell 探针，后者仍在宿主机运行——#9556 保持开放）——除非操作者内容白名单 opt-in（§3.2）对可证明非执行的外部 diff 降级；CI 将该 opt-in 钉为空（不可经 CI 环境开启）。
- **容器不可用路径（`container_ready=false`、`force_hardware=1`）：**
  - 在持久 `self-hosted` 池上，未通过协作者权限 API 实证的 fork head（`VERIFIED_WRITE_PERMISSION != true`，包括无写权限 fork、`workflow_dispatch` 缺失 PR 作者上下文以及无法读出 `HEAD_REPO` 的场景）在输出任何 step output 与启动 yolo agent 前直接 `exit 1` 拒绝，同时保护 CI 凭据与共享宿主机。经 `precheck-pr` / `authorize` 通过协作者权限 API 实证具备 `admin | maintain | write` 写权限的 fork PR（`VERIFIED_WRITE_PERMISSION=true`）与同仓分支处于同一写权限信任边界，走下方的 `force_hardware=1` 路径。
  - 其余所有运行（hosted 上的 fork PR、同仓 PR 以及经 API 实证具备写权限的 fork PR）均保持 `QWEN_REVIEW_SANDBOX=tiered` 并附带 `QWEN_REVIEW_FORCE_HARDWARE=1`。设置 `force_hardware=1` 可阻断「`docker info` 成功但镜像拉取失败」时 CLI 回退到未 digest-pin 的默认标签，也避免把镜像拉取故障误归因给待审 PR——每个执行阶段均要求硬件隔离或以结构化 `executionBoundary` 干净拒绝。预检同时输出 `force_hardware_cause=container-unavailable`（经 step-output 绑定到 `QWEN_REVIEW_FORCE_HARDWARE_CAUSE`），使 boundary 把常规 CI 故障记为 `container-tier-unavailable` 而非操作者决策（`operator-force-hardware`）；降级后又被拒绝的阶段会在拒绝后缀中点名降级原因（`downgradeReasons`），保持 boundary 可审计。
- **生产 CLI 能力门禁（`Ensure tiered-capable review CLI`，body 位于 `.github/scripts/ensure-tiered-review-cli.sh`）：** 评审 runner 上已发布的 CLI 可能早于本设计（其策略解析器只认识 `off | auto | required`，会把未知的 `tiered` 静默映射为 `off`，重新打开宿主机执行路径）。版本号无法证明能力，因此门禁探测**行为**：在 `QWEN_REVIEW_SANDBOX=tiered` + `QWEN_REVIEW_FORCE_HARDWARE=1` 下，用候选 CLI 自身的 `review build-test` 跑一个由工作流编写的受信夹具（含受影响文件的根包，其 `preinstall` 写入 canary 标记）。有能力的 CLI 会在执行任何内容前拒绝——报告带 `executionBoundary.policy=tiered`、`executionClass=hardware-isolated`、`backend=refused` 且不存在 canary；静默降级的 CLI 会执行 canary 和/或缺少 boundary。探针中只会运行脚本自己的夹具代码，绝不运行 PR 代码。该步骤位于 `Resolve review sandbox` **之后**，预检将拒绝的评审不必付出门禁的最坏开销。探针失败时门禁先尝试最新已发布版本，再从受信 base 检出构建 CLI（`QWEN_SKIP_PREPARE=1 corepack pnpm install --frozen-lockfile` 使 `scripts/prepare.js` 不在 install 行 build+bundle，随后仅一次显式 `npm run build` + `npm run bundle`），把 bundle 的 wrapper 置于 `GITHUB_PATH` 首位（在任何 PR 代码运行前追加；评审 agent 自身的 `GITHUB_PATH` 已被 decoy），复探，仍不支持则以明确的 `review CLI capability gate` 错误附探针日志尾部 `exit 1`——绝不放行不支持的 CLI。wrapper 是检出内的固定名目录，每次构建覆盖重写，除非本次运行将其追加到 `GITHUB_PATH` 否则不起作用，并由下一次运行的 checkout clean（`actions/checkout` `clean=true` 执行 `git clean -ffdx`）回收。body 放在兄弟脚本中使 workflow 保持尺寸棘轮之内。

## 4. 风险与缓解

| 风险                                                                                                     | 缓解措施                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 破坏现有本地或 CI 的 `off`/`auto`/`required` 用法                                                        | `off` 保持宿主机直接执行不变；在 Docker/Podman 主机上 `auto` 与 `required` 维持容器优先选路并升级为两步离线安装；在无容器的 Linux 主机上 `auto` 与 `required` 现自动兜底 `bwrap`（`QWEN_REVIEW_SANDBOX_BACKEND=container` 可关闭 `bwrap` 兜底，但在 `auto` 下无容器时仍会退回宿主机直接执行——若需禁止宿主机执行请使用 `required` 或 `tiered`）；`tiered` 与 `QWEN_REVIEW_FORCE_HARDWARE` 仍为显式 opt-in。                                              |
| `--pids-limit` 误杀合法并行构建/测试                                                                     | 默认设为 `512`，远高于常规 Node/Vitest/esbuild 并发需求，同时阻断 fork bomb。                                                                                                                                                                                                                                                                                                                                                                           |
| 恶意 PR 通过 `.qwen/.env` 篡改 `QWEN_REVIEW_SANDBOX_BACKEND=container` 或 `QWEN_REVIEW_FORCE_HARDWARE=0` | 所有 review 沙箱环境变量全部加入 `PROJECT_ENV_HARDCODED_EXCLUSIONS` 并做 `isFileSourcedEnvKey()` 校验。                                                                                                                                                                                                                                                                                                                                                 |
| 操作者内容白名单降级让外部 PR 在持久池触及共享内核                                                       | 默认关且仅操作者；窄 Markdown 白名单、完整 diff 与零升级前提、严格限定硬化容器（不降落 `bwrap`）、`forceHardware` 覆盖、仓库 `.env` 拒绝、显式 `downgradeReasons` 披露；残差的数据解析器/内核逃逸风险是操作者接受的权衡。                                                                                                                                                                                                                               |
| `bwrap` 兜底暴露宿主凭据，或在旧版 `bwrap` 0.4.x / `$HOME` 安装工具链下失效                              | 采用空白 `--tmpfs /` 最小白名单根（严禁 `--ro-bind / /`）、双向拦截 `$HOME`、敏感点目录（含 symlink 目标）及自定义 `QWEN_HOME`/`XDG_CONFIG_HOME`、禁止将目录提升或文件 symlink 放大到点目录/点目录后代、`$HOME` 直接子目录或环境变量凭据根（`CARGO_HOME` 等）、`tmpDir` 外宿主持有的单次 `COREPACK_HOME`（仅联网 Phase 1 可写，Phase 2/build/test 只读）、父进程直传白名单 `env`（不依赖 `--clearenv`）、`/bin/sh -c`，并在 §3.3 披露 shim 管理器限制。 |
| 宿主机设置了 `review.sandbox` 影响 `drive`/`ab-drive`/`capture-tui` 单测                                 | 既有单测在默认 `off` 或隔离操作者配置下运行；新增单测显式覆盖 `off`/`auto` 放行与 `required`/`tiered`/`QWEN_REVIEW_FORCE_HARDWARE=1` fail-closed 拒绝。                                                                                                                                                                                                                                                                                                 |

## 5. 验证计划与验收标准

1. **单元测试**：
   - `sandbox-trust.test.ts`：覆盖 `local-owner` / `collaborator` / `external` / `unknown`、全部强制升级触发规则（依赖、lockfile、patches、workflows、`.qwen`、脚本、可执行权限、symlink、submodule、重命名）、缺少文件列表的 fail-closed 行为以及 `QWEN_REVIEW_FORCE_HARDWARE=1`；另覆盖 Phase 2-D 内容白名单降级（opt-in 关/仓库 file-sourced 拒绝、白名单命中/未命中、混入可执行内容、依赖清单、数据格式、可执行/symlink/submodule mode、binary 标记、重命名、路径遍历、不完整/缺失列表、force-hardware 覆盖、collaborator/local 分类不变）。
   - `sandbox-backends.test.ts`：覆盖各平台后端选路顺序（含 `auto` 下 `container` 优先与 Linux `bwrap` 兜底、显式 `QWEN_REVIEW_SANDBOX_BACKEND=bwrap`/`container` 覆盖、`hardware-isolated` 拒绝 `container` 与 `bwrap`，以及 `external-content-allowlist` 降级拒绝 `bwrap`）、前提缺失时 fail-closed 以及 `firecracker`/`vfkit`/`provider-vm`（`fcsandbox`/`aliyun-ecs`）启动计划校验。
   - `bwrap-sandbox.test.ts`：始终执行的单元测试覆盖最小根挂载参数元组、拒绝列表守卫（`$HOME`、含 symlink 目标的 `.ssh`、`.qwen`、自定义 `QWEN_HOME`/`XDG_CONFIG_HOME`、`tmpDir` 祖先、git 检出根，且禁止提升点目录如 `~/.cargo` 或 `$HOME` 直接子目录）、`/usr/local/bin` 常规文件外部 symlink 解析（拒绝目录 symlink）、拒绝仓库 file-sourced `PATH` / `QWEN_REVIEW_BWRAP_RO_PATHS`、瞬时探针错误重试、过滤后 `PATH` 与 `tmpDir` 外 `COREPACK_HOME` 构造；Linux 下真实 `bwrap` 端到端测试（前提：支持 `bwrap` 与非特权 user namespace 的 Linux 主机；设 `QWEN_TEST_REQUIRE_LIVE_BWRAP=1` 可在不可用时强制失败而非跳过）验证凭据隐藏、环境变量清洗、`/bin/sh -c` 阻断 `/etc/profile.d`、build/test 断外网且 `127.0.0.1` loopback 可通、两步安装期间阻断云 IMDS，以及超时 `SIGKILL` 内核 PID 命名空间零孤儿回收。
   - `npm-toolchain.test.ts`：覆盖两步离线安装命令（`npm` 以及 `pnpm` workspace 与纯 lockfile 形态）、联网 Phase 1 临时剥离与恢复根及 workspace `package.json` 的 `scripts`、Phase 2 完成戳门控（`node_modules/.qwen-offline-scripts-complete`）、Phase 2 超时/异常/非零退出时的标记优先清理与 `signal` 保留。
   - `sandboxed-exec.test.ts`：覆盖 `tiered` 策略严格度优先级、仓库 `.env` 对新增变量的拦截、容器硬化参数（`--cap-drop=ALL`、`--security-opt=no-new-privileges:true`、`--pids-limit=512`）、`reapContainer()` 干净/失败校验以及 `refuseHostExecutionPhase()`。
   - `build-test` / `test-efficacy` / `test-delta` / `drive` / `ab-drive` / `capture-tui` 单测：验证 `executionBoundary` 字段、基于 plan 的信任分档执行与旁路子命令的 fail-closed 拒绝。
   - `guest-exec-bridge.test.ts`：覆盖 `guest-exec-v1` 帧编解码、UDS 路径上限与 symlink socket 拒绝、纯内容工作区打包（拒绝 symlink、非普通文件与超预算）、截断/伪造摘要拦截、按身份核验的 `reapVmWorker()`（拒绝不匹配 PID、强杀抗 `SIGTERM` 存活目标并保留无辜 canary 进程），以及真实 Unix Domain Socket 独立子进程 guest-agent 在 `tiered` + 外部 fork PR 下驱动 `runBuildTest` 与 `runTestDelta` 的端到端闭环。
   - `scripts/tests/qwen-pr-review-workflow.test.js`：验证 Phase 2-A 的 CI workflow 切换（`QWEN_REVIEW_SANDBOX`、`QWEN_REVIEW_FORCE_HARDWARE` 与 `QWEN_SANDBOX_IMAGE` 的 step-output 绑定、移除 `policy='off'` 降级，以及通过真实 `/bin/bash` 回放 `Resolve review sandbox` 在容器就绪、daemon 不可达、镜像拉取失败、self-hosted fork 拒绝与无 payload `gh api` 解析等全场景的行为），并以桩 CLI 真实回放 CLI 能力门禁：有能力的 CLI 无需升级/构建即通过；静默降级的旧 CLI、报新版本号但仍执行 canary 的 CLI、发出拒绝报告但仍执行 canary 的 CLI、以及返回无 `executionBoundary` 且无 canary 的干净报告的 CLI，在无可用升级/构建时均被拒绝；base 检出构建成功但行为仍似旧 CLI 时由最终复探拒绝；有能力的已发布版本无需构建即被接受；无能力的已发布 CLI 仅经由 base 检出构建路径被接受。
2. **构建与静态检查**：`npm run build && npm run typecheck`、workflow lint/格式检查，以及 `packages/cli` 和 `scripts/tests` 中受影响单测全部通过。

## 6. 后续工作

- 接入云端 `provider-vm`（`fcsandbox` / `aliyun-ecs`）的 HTTP/SDK 数据面，以及可选的微虚机化 `drive` 执行。
