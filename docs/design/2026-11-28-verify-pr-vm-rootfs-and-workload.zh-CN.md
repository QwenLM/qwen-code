# `/verify-pr` MicroVM 生产级 Golden Rootfs 与 `qwen` CLI Guest Workload 设计

[English](2026-11-28-verify-pr-vm-rootfs-and-workload.md) | [简体中文](2026-11-28-verify-pr-vm-rootfs-and-workload.zh-CN.md)

**状态：已实现并完成验证（基于 PR #18581 推进 Phase 3A）。日期：2026-11-28。**

## 1. 背景与目标

随着 PR #18552 与 PR #18581 收官阶段 2，仓库内已具备完整的本地 microVM 基础设施（`verify-pr-vm-{host,channel,collector,lifecycle,runner,image}.mjs`、`verify-pr-vm-guest-{init.sh,vsock.py,runner.py}`）。但要在 microVM 内真正跑通一次 `/verify-pr` 轮次，仍缺少两块生产组件：

1. **可复现的生产级 golden rootfs 构建链路**：内含 Node 22、Git、Python 3、`iproute2`、`jq`、`zip`/`unzip`、干净 PID-1 关机支持（`busybox-static`）以及发布版 `@qwen-code/qwen-code` CLI，按 D8 完成去标识与去凭据净化（移除 `machine-id`、SSH host keys、保存的随机种子、容器标记与凭据残留），并离线打包为带可校验 SHA-256 清单的只读 ext4 镜像。
2. **标准 `qwen` CLI guest workload（`scripts/verify-pr-vm-guest-workload.py`）**：从宿主输入 manifest 接收白名单 PR 元数据与模型配置，将 `.qwen/` 钉死到 `baseRefOid`，在剥离凭据的非 root guest 环境中通过本地回环 `model-bridge` 运行发布版 `qwen` CLI，按有界收集器契约过滤与净化产物，并在 agent 失败时 fail-closed 兜底产出符合 `verify-pr-check` 规范的 `inconclusive` 报告。

## 2. 范围与约束

- **包含范围（Phase 3A）：**
  - 在 `verify-pr-input-v1` manifest 上向后兼容地扩展可选字段 `modelProxy.model` 与白名单 `prContext`（`scripts/verify-pr-vm-channel.mjs`、`scripts/verify-pr-vm-guest-vsock.py`、`scripts/verify-pr-vm-runner.mjs`）。
  - 对 `scripts/verify-pr-vm-guest-init.sh`（Debian rootfs 下 BusyBox `poweroff`/`ip` 兜底）与 `scripts/verify-pr-vm-guest-runner.py`（在 `/opt/qwen/workload.sh` 不存在时自动发现 `/opt/qwen/guest-workload.py`、通过 `sys.executable` 执行 Python workload、透传 `QWEN_VERIFY_PR_NUMBER` / `OPENAI_MODEL`）做最小兼容增强。
  - 新增标准 guest workload `scripts/verify-pr-vm-guest-workload.py` 及同级单测 `scripts/tests/verify-pr-vm-guest-workload.test.js`。
  - 新增受审 rootfs 配方 `scripts/verify-pr-vm-rootfs.Dockerfile`，并在 `scripts/verify-pr-vm-image.mjs` 中新增离线 `buildGoldenExt4Image` / `build-golden` 子命令（完整复用现有 `approvedRoots`、`vaultDir`、单链接、符号链接逃逸与原子发布守卫）。
  - 本中英双语设计文档（`docs/design/2026-11-28-verify-pr-vm-rootfs-and-workload.{md,zh-CN.md}`）。
- **不在本次范围（留待 Phase 3B–5）：**
  - 变更 `scripts/verify-pr-prepare.mjs` 或 `.qwen/skills/verify-pr/SKILL.md` 的默认 `--execution` 路由（Phase 3B）。
  - 第四个 vsock 端口上的宿主依赖网关（用于实时 npm/Maven/浏览器下载，Phase 3C）。
  - Java/Maven 或 Chromium 镜像 profile、`.github/workflows/qwen-triage.yml` CI 迁移以及默认路由切换（Phase 4–5）。
  - `packages/` 或 `/review` 下的任何改动。
- **向后兼容：** 当未传入 `modelProxy.model` 与 `prContext` 时，生成的 `verify-pr-input-v1` manifest 字节与 `trustedInputDigest` 保持完全一致；既有 `/opt/qwen/workload.sh` 覆盖机制与 `derive` CLI 行为保持不变。

## 3. 设计决策

### 3.1 向后兼容的 PR 上下文与模型坐标（`verify-pr-input-v1`）

- `buildInputManifest()` 及两端校验器（Node `verify-pr-vm-channel.mjs` 与 Python `verify-pr-vm-guest-vsock.py`）在保持 `schemaVersion: "verify-pr-input-v1"` 的前提下新增两项可选字段：
  - `modelProxy.model`：可选单行模型标识，须匹配 `/^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,199}$/`（拒绝空白、换行与控制字符）。
  - `prContext`：可选白名单对象，仅允许 `{ number, title, body, author, commits, previousReport }`，遇到未知键或禁止的凭据键一律 fail-closed 拒绝。
- `sanitizePrContextForGuest(contextSnapshot, options)` 仅从宿主上下文快照提取上述白名单字段——绝不透传 `trustClassification`、`executionApproval` 或宿主路径——并对超长 `body` / `previousReport` 做显式截断，确保 manifest 始终落在 `DEFAULT_MAX_MANIFEST_BYTES`（256 KiB）以内。
- `runHardwareRound()` 在配置存在时透传 `modelProxy.model`，并仅在显式开启（`roundInput.includePrContext === true` 或显式传入 `roundInput.prContext`）时写入 `prContext`，确保全部既有单测与摘要不受影响。

### 3.2 生产级 Golden Rootfs 配方与离线 `build-golden` CLI

- `scripts/verify-pr-vm-rootfs.Dockerfile` 基于 `node:22-bookworm`（`ARG BASE_IMAGE`），支持可选的 `ARG APT_MIRROR` 与 `ARG NPM_REGISTRY` 镜像覆盖（默认直连上游），安装最小必需系统工具（`iproute2`、`busybox-static`、`jq`、`zip`、`unzip`、`ca-certificates`），安装发布版 `@qwen-code/qwen-code` CLI（`ARG QWEN_CLI_SPEC`），清理包缓存，且不写入任何凭据。
- `scripts/verify-pr-vm-image.mjs` 新增 `sanitizeGoldenRootfsTree()`、`verifyGoldenRootfsTools()`、`buildGoldenExt4Image()` 与 `build-golden` 子命令：
  - 支持 `--from-tar <rootfs.tar>`（完全离线、零 Docker 依赖）或 `--from-docker-image <ref>`（不启动容器进程，仅 `docker create` + `docker export` + `docker rm -f` 并记录镜像摘要）。
  - 解包前对 tar 归档执行 fail-closed 校验（校验 512 字节头校验和、严格条目类型白名单、对目录/硬链接/软链接条目对齐 GNU tar 的零载荷步长，拒绝 `..` 路径穿越、越界链接、设备节点、尾部带 `/` 且非零大小的普通条目、PAX 全局 `path`/`linkpath`/`size` 步长覆盖、PAX `GNU.sparse.*`/`GNU.dumpdir`/`*.xattr.*`/`*.acl.*`/`hdrcharset`/畸形帧长以及连续未消费叠加元数据头），以 `--no-same-owner` 解包至私有 `0700` 临时目录，并在 `mkfs.ext4` 前对解包树执行二次全树审计（`assertCleanExtractedRootfsTree`）拒绝任何设备节点、FIFO 或 socket。
  - 通过 `ensureSafeExtractPath` 执行 **D8 镜像净化**（绝不跟随镜像内符号链接逃逸出解包树）：移除 `/etc/machine-id`、`/var/lib/dbus/machine-id`、`/etc/ssh/ssh_host_*`、`/var/lib/systemd/random-seed`、`/var/lib/urandom/random-seed`、`/.dockerenv`、`/run/.containerenv`，清除 `/root` 与 `/home/node` 下的凭据/配置目录（`.qwen`、`.ssh`、`.npmrc`、`.gitconfig`），清空 `/tmp` 与 `/var/tmp`，确保 `/proc`、`/sys`、`/dev`、`/run`、`/work`（`0700`）存在，并在缺失 `/sbin/poweroff` 时创建指向 `/bin/busybox` 的软链。
  - 对必需 guest 工具执行 fail-closed 校验（`standard` profile：`node`、`git`、`python3`、`qwen`、`ip` 以及 `poweroff` 或 `busybox`；`minimal` profile：`python3` 以及 `poweroff` 或 `busybox`），校验过程不跟随越界符号链接。
  - 注入仓库内受审的 4 份 guest 脚本（`/opt/qwen/guest-vsock.py`、`/opt/qwen/guest-runner.py`、`/opt/qwen/guest-workload.py`、`/opt/poc/init`），逐文件复核复制后的 SHA-256，通过 `mkfs.ext4 -F -b 4096 -U random -d <tree>` 构建独立 ext4 镜像（默认 3072 MiB），并通过 `linkSync` + `unlinkSync` 原子发布。
  - 可选通过 `--manifest-out` 在同等 `approvedRoots` / `vaultDir` / 禁止覆写守卫下输出 `verify-pr-golden-image-v1` 清单 JSON。

### 3.3 标准 `qwen` CLI Guest Workload（`scripts/verify-pr-vm-guest-workload.py`）

- 零第三方依赖的纯 Python 3 实现；由 `verify-pr-vm-guest-runner.py` 在 `/opt/qwen/workload.sh` 不存在时自动发现 `/opt/qwen/guest-workload.py` 并通过 `sys.executable` 启动。
- 在 guest 内执行 6 步 fail-closed 流程：
  1. **输入校验与只读上下文生成**：读取 `$QWEN_VERIFY_INPUTS_DIR/manifest.json`，校验 `OPENAI_BASE_URL`、`OPENAI_API_KEY`、模型名与 `qwen` 可执行文件；以 `0444` 写出 `$WORK_ROOT/verify-context/pr.json`（若存在 `previousReport` 同步写出 `previous-report.md`）。
  2. **将 `.qwen/` 钉死到 `baseRefOid`**：先移除 PR 分支的 `.qwen`（不跟随符号链接），再用硬化 `git archive` + 安全 tar 校验提取 `baseRefOid:.qwen`，记录 `.qwen/skills/verify-pr/SKILL.md` 的 SHA-256 前缀；若 `baseRefOid` 本身不含 `.qwen`，也不保留 PR 分支私自新增的 `.qwen`。
  3. **准备隔离 agent home 与 guest 内降权**：创建全新的 `agent-home/.qwen/settings.json`（通过 `envKey: "OPENAI_API_KEY"` 指向 `OPENAI_BASE_URL`）及独立 `scratch/`（`TMPDIR`）。当 guest 以 UID 0 运行且未设置 `QWEN_VERIFY_KEEP_ROOT=1` 时以 fail-closed 方式解析非 root 用户：若显式设置了 `QWEN_VERIFY_AGENT_USER` 则以该用户为准，为空、缺失或为 UID 0 时均 fail-closed 拒绝；未设置时优先选用 `node`，不存在则回退至 `nobody`，若两者均无非 root 账户亦 fail-closed 拒绝（确保 PR 代码绝不静默以 guest UID 0 运行）。保持 `inputs/` 与 `artifacts/` 为 `0700 root:root`、`verify-context/` 与 `repo/.qwen/` 为 `root:root` 只读，将 `repo`（不含 `.qwen`）、`agent-home` 与 `scratch` 归属调整为该非 root 用户并以该用户身份启动 `qwen`。这既防止 PR 代码在 guest 内篡改 base-pinned skill/上下文或直接污染 `artifacts/`，也保证依赖非 root 权限的 `chmod` 测试行为正常。
  4. **启动发布版 `qwen` CLI**：在剥离后的环境（显式清空 `GH_TOKEN`/`GITHUB_TOKEN`、设置 `NO_PROXY=127.0.0.1,localhost`）中以独立进程组（`start_new_session=True`）及有界超时（超时向整组发送 `SIGKILL`）运行 `qwen --auth-type openai --approval-mode yolo --model <model> --prompt <prompt> --append-system-prompt <guidance> --output-format stream-json`。
  5. **产物白名单筛选、净化、脱敏与配额保护**：定位最新的非符号链接 `repo/tmp/*-verify-*` 轮次目录（或 `scratch/round-output`），先按精确文件名直接探查 5 个顶层契约文件（免疫海量垃圾文件挤出 `scandir` 窗口），仅复制符合收集器白名单的常规文件（`O_NOFOLLOW` + `O_NONBLOCK` + `S_ISREG`：`report.md`、`verdict.txt`、`assertions.json`、`mutations.json`、`comment.md`、合法 PNG `evidence/<NN>-<kebab>.png`、`logs/<flat>.{log,txt,json}`），对 PNG 校验 chunk 结构与 CRC32 并剥离全部辅助元数据块（`tEXt`/`zTXt`/`iTXt`/`iCCP`/私有块）与 `IEND` 尾随字节（若仍含单轮令牌则 fail-closed 拒收），丢弃宿主权威文件（`boundary.json`、`boundary-gate.json`、`execution-record.json`）与未知文件，从文本/日志中剥离 ANSI 转义序列与收集器禁止的控制字节（含 `0x7f` DEL），并在全部文本产物、汇总与 agent 日志中擦除单轮模型/依赖令牌（含 URL 编码与跨截断边界出现），同时严格执行文件数/单文件/总字节配额（对 `logs/agent-stdout.log` / `logs/agent-stderr.log` 执行尾部保留截断）。
  6. **结构校验与 fail-closed 兜底**：按 `verify-pr-check.mjs` 结构规则核对收集到的三件套（`verdict.txt` 枚举、非空 `report.md`、合法 `assertions.json` 计数与归因）。若 agent 崩溃、超时或产出残缺/畸形三件套，自动生成符合 `verify-pr-check` 要求的 `inconclusive` 兜底报告（`attribution: "harness"`），并将诊断信息保留在 `logs/workload-summary.json` 与 `logs/agent-std{out,err}.log` 中；若 agent 正常产出合法报告，则原样保留（绝不覆写 agent 结论）。

## 4. 约束与风险

- **离线依赖安装：** 在 Phase 3C 依赖网关落地前，guest 内无法从外网实时拉取未缓存依赖；镜像内置 Node 22、Git、Python 3、`jq`、`zip`/`unzip` 与发布版 `qwen` CLI，需要外部注册表的 PR 在 Phase 3C 前仍记入 `Not covered`。
- **镜像体积与 jailer `fsize` 限制：** Node 22 + `qwen` CLI 生产 ext4 镜像约 2–3 GiB，调用方须配置 Firecracker `maxFsizeBytes >= imageBytes`（由 PR #18581 的 `stageLocalVmRound` fail-closed 强制拦截）。
- **非 Linux 宿主：** `build-golden` 依赖 `mkfs.ext4`（`e2fsprogs`）与 `tar`，在缺少这些工具的宿主（如默认 macOS）上会明确报错并 fail-closed。

## 5. 验收标准

1. `buildInputManifest()`、`fetchRoundInputFromSocket()`、`verify-pr-vm-guest-vsock.py` 与 `runHardwareRound()` 接受可选的 `modelProxy.model` 与白名单 `prContext`，在省略这些字段时保持 manifest 字节完全一致，并拒绝未知字段或凭据字段。
2. `sanitizeGoldenRootfsTree()`、`verifyGoldenRootfsTools()` 与 `buildGoldenExt4Image()` 清除全部 D8 持久身份与凭据文件，fail-closed 拦截 tar 路径穿越/逃逸及缺失必需工具，注入全部 4 份受审 guest 脚本并核验 SHA-256，同时输出合法的 `verify-pr-golden-image-v1` 清单。
3. `verify-pr-vm-guest-workload.py` 通过 `runHardwareRound` + `verify-pr-vm-guest-runner.py` + `verify-pr-check.mjs` 跑通完整端到端轮次：将 `.qwen/` 钉死到 `baseRefOid`，写出只读 `pr.json` / `previous-report.md` / `settings.json`，剥离 ANSI/控制字节，丢弃 `boundary.json`/符号链接/未知文件，保留合法 agent 结论，并在 agent 崩溃、超时或输出畸形时产出通过 `verify-pr-check` 的 `inconclusive` 兜底报告。
4. `verify-pr-vm-guest-init.sh` 通过 `sh -n` 与 `shellcheck -s sh`（0 警告）；全部 Python 脚本通过 `python3 -m py_compile`；全部 `/verify-pr` 脚本单测、Prettier 与 ESLint 均通过。
5. 在 Linux aarch64 KVM 主机上，使用 `verify-pr-vm-image.mjs build-golden` 构建出含 Node 22 + Git + Python 3 + `qwen` CLI 的生产级 golden ext4 镜像，通过真实 Firecracker + jailer + `runHardwareRound({ stageAssets: true, runChecker: true })` 启动，物化真实双 OID Git bundle，在 guest 内经回环 `model-bridge` 驱动真实 `qwen` CLI 访问本地 mock OpenAI 上游，经收集器回传产物并通过检查器，最终满足 `ok: true`、`checkExitCode: 0`、`boundary.json (mode: "microvm")`、`teardownStatus: "destroyed"`，且只读 golden kernel/rootfs SHA-256 保持不变。

## 6. 验证证据

于 Linux `aarch64` KVM 主机完成实测（2026-11-28）：

1. **生产 OCI 镜像构建 + 离线 golden ext4 镜像生成：**
   - 使用 `scripts/verify-pr-vm-rootfs.Dockerfile` 基于 `node:22-bookworm` 安装发布版 `@qwen-code/qwen-code`（`v0.28.7`），23.2s 构建完成。
   - 执行 `node scripts/verify-pr-vm-image.mjs build-golden --from-docker-image ... --size-mib 2560`：无需 loop mount 完成全部 35,726 个 tar 条目安全校验，按 D8 清除 `/.dockerenv`，验齐全部 `standard` profile 工具（`node`、`git`、`python3`、`qwen`、`ip`、`poweroff`、`busybox`），注入全部 4 份受审 guest 脚本并核对 SHA-256，生成 2,684,354,560 字节 ext4 镜像与 `verify-pr-golden-image-v1` 清单。
2. **真实 Firecracker v1.18.0 + Jailer + `/dev/kvm` 与发布版 `qwen` CLI 端到端闭环：**
   - 使用上述 2.5 GiB golden ext4 镜像运行 `runHardwareRound({ stageAssets: true, applyChown: true, runChecker: true, verifyLivePid: true })`（`vmmUid=65534, vmmGid=104 (kvm)`，2 vCPU，2048 MiB RAM，本地 mock OpenAI SSE 上游，零外网、无真实 API Key）。
   - 实测捕获并修复了一个仅在真实 microVM 中出现的权限缺陷：`guest-init.sh` 创建的 `0700 /work` 阻止降权后的 `node`（UID 1000）穿越读取 `agent-home/.qwen/settings.json`（退出码 52）；通过 `ensure_traverse_ancestors` 为祖先目录补充仅穿越位 `o+x`（不可列目录、不可写），同时保持 `inputs/` 与 `artifacts/` 严格 `0700 root:root`。
   - 修复后重跑总耗时 **16.8s**（其中真实 `qwen` CLI `v0.28.7` 完成 3 轮 SSE 对话/工具调用耗时 **4.3s**）：
     - guest 隔离校验通过：`interfaces: ["lo"]`、`noNic: true`、`hasDirectoryShare: false`、`entropy.written: true`（32 字节）。
     - base-pinned `.qwen` 校验通过（`skillSha256: bd7c94ab8c77` 与受信任 base skill 一致，成功阻断 PR 分支篡改），agent 以非 root `node`（`uid=1000`）运行并验证 `math.mjs`（`ADD_OK`）。
     - 真实 virtio-vsock 端口 53（输入：1 manifest + 1 bundle）、54（模型代理：3 次合法请求，0 次未授权/吊销/超额拒绝）、52（收集器：`outputStatus: "complete"`）全部通畅。
     - 检查器通过（`checkExitCode: 0`、`verdict=merge-ready (2 passed · 0 failed · 2 total)`），宿主写出 `boundary.json`（`mode: "microvm"`、`writtenAfterTeardown: true`），`teardownStatus: "destroyed"`，只读 golden kernel 与 rootfs 的 SHA-256 均无变动。
3. **真实 macOS Apple Silicon `vfkit` 0.6.4 + 强制 Seatbelt 四端口实机轮次（2026-11-29）：**
   - 使用 Linux 6.12 arm64 VZ 内核、默认 Homebrew Cellar `vfkit` 自动发现与四路 virtio-vsock（52/53/54/55）实测：来宾隔离观测为 `interfaces: ["lo", "sit0"]`、`ignoredInactiveKernelTunnels: ["sit0"]`、`nonLoopbackInterfaces: []`、`noNic: true`；工作负载自动降权至 `nobody`（`uid=65534`）；模型代理与生产级 HTTPS 只读 `dep-gateway` 请求成功且 `POST` 返回 HTTP 405；检查器通过（`checkExitCode: 0`、`verdict=merge-ready`、`boundary.json mode="microvm"`）。
4. **静态检查与单元测试：**
   - `sh -n` 与 `shellcheck -s sh scripts/verify-pr-vm-guest-init.sh`（0 警告）。
   - 全部 3 份 guest Python 脚本通过 `python3 -m py_compile`。
   - 全部 `scripts/tests/verify-pr*.test.js` 单元测试、Prettier 与 ESLint 均通过。
