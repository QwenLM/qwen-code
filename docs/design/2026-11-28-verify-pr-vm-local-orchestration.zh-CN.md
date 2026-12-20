# `/verify-pr` 本地 `--execution microvm` 一键编排与宿主默认探测设计

[English](2026-11-28-verify-pr-vm-local-orchestration.md) | [简体中文](2026-11-28-verify-pr-vm-local-orchestration.zh-CN.md)

**状态：已实现并完成验证（基于 Phase 3A 推进 Phase 3B）。日期：2026-11-28。**

## 1. 背景与目标

Phase 2 与 Phase 3A 已补齐 microVM 宿主基建、guest PID-1 init/runner、标准 `qwen` CLI guest workload 以及离线生产级 golden ext4 镜像构建器。但本地执行一次 microVM `/verify-pr` 轮次仍需人工串联 `verify-pr-prepare.mjs`、`verify-pr-guard.mjs`、`verify-pr-vm-host.mjs`、`verify-pr-vm-runner.mjs` 与 `verify-pr-check.mjs`，且 `verify-pr-prepare.mjs` 尚未区分硬件隔离的 `--execution microvm` 与人工声明的 `--execution vm`。

Phase 3B 将上述既有组件接成一条 fail-closed 的本地一键工作流：

1. 在 `scripts/verify-pr-prepare.mjs` 新增 `--execution microvm`（强制 `--context-out`、拒绝 waiver/approval 参数、不写 `executionApproval`、清除旧 `boundary.json`），同时保持省略 `--execution` 时默认仍为 `container`（直至 Stage 5 切换）。
2. 在 `scripts/verify-pr-vm-host.mjs` 新增本地二进制、VMM UID/GID 与 golden 资产默认探测（`discoverLocalVmDefaults`），不改变 `probeHostCapabilities` 返回契约，也不放松非符号链接可执行文件/资产约束。
3. 新增本地一键编排入口 `scripts/verify-pr-vm-local.mjs`（含 `--preflight` 就绪自检），顺序串联宿主能力探测、`prepare --execution microvm`、`guard --snapshot`（起点）、`selectBackend`、`runHardwareRound({ stageAssets: true, runChecker: true, verifyLivePid: true })` 与 `guard --compare`。
4. 在 `.qwen/skills/verify-pr/SKILL.md` 补充本地 microVM 配方，同时完整保留既有容器与人工声明 VM 配方不变。

## 2. 范围与约束

- **包含范围（Phase 3B）：**
  - `scripts/verify-pr-prepare.mjs`（`--execution microvm`）及 `scripts/tests/verify-pr-prepare.test.js` 单测。
  - `scripts/verify-pr-vm-host.mjs`（`discoverLocalVmDefaults`）及 `scripts/tests/verify-pr-vm-host.test.js` 单测。
  - `scripts/verify-pr-vm-local.mjs` 及 `scripts/tests/verify-pr-vm-local.test.js` 单测。
  - `.qwen/skills/verify-pr/SKILL.md` 新增本地 microVM 配方小节。
  - 本中英双语设计文档（`docs/design/2026-11-28-verify-pr-vm-local-orchestration.{md,zh-CN.md}`）。
- **不在本次范围（留待 Phase 3C–5）：**
  - 将省略 `--execution` 的默认行为从 `container` 切换为 `microvm`（Stage 5）。
  - vsock 端口 55 的宿主依赖网关（Phase 3C）。
  - `.github/workflows/qwen-triage.yml` CI 迁移与 Java/Chromium 镜像 profile（Phase 4）。
- **核心不变量：**
  - 当 KVM/vfkit 或 golden 资产不可用时，绝不静默降级到 `container` 或裸 `host`。
  - 绝不通过 CLI 参数接收模型 API Key（刻意不提供 `--api-key`）；仅从 `REVIEW_OPENAI_API_KEY` 或 `0600` 密钥文件（`--api-key-file` / `REVIEW_OPENAI_KEY_FILE`，默认 `~/.config/qwen-verify/review-openai-key`）读取。
  - 严格维持 `verify-pr-vm-host.mjs` 对 `firecracker`、`jailer`、`vfkit`、kernel 与 rootfs 必须为非符号链接常规文件的安全策略。

## 3. 设计决策

### 3.1 `verify-pr-prepare.mjs --execution microvm`

- `EXECUTION_MODES` 扩展为 `['container', 'bwrap', 'microvm', 'vm', 'host']`；省略 `--execution` 仍默认 `'container'`。
- `--execution microvm` 拒绝所有 waiver/approval 参数（`--trust-pr-head`、`--approval`、`--state-root`、`--round`、`--reason`、`--attestation`），因为 `verify-pr-check.mjs` 要求 `mode: "microvm"` 由宿主持有的 `execution-record.json` 认证，且与宿主 `executionApproval` 互斥。
- `--execution microvm` 强制要求 PR clone 外部的 `--context-out <host-snapshot-path>`，向宿主快照写入 `trustClassification`（不含 `executionApproval`），清除旧重试残留的 `boundary.json`，并打印后续 `verify-pr-vm-local.mjs --skip-prepare --context ... --context-sha256 ...` 执行命令。

### 3.2 `scripts/verify-pr-vm-host.mjs` 中的 `discoverLocalVmDefaults()`

- 按严格优先级探测本地 VM 二进制：
  - 环境变量覆盖（`QWEN_VERIFY_FIRECRACKER_BIN`、`QWEN_VERIFY_JAILER_BIN`、`QWEN_VERIFY_VFKIT_BIN`）→ `PATH` → 标准常规文件安装目录（Linux：`/usr/local/bin`、`/opt/qwen-verify/bin`；macOS：`/opt/homebrew/bin`、`/usr/local/bin`）。在 macOS 上，`discoverLocalVmDefaults()` 与 `probeHostCapabilities()` 会将自动发现的标准 Homebrew 包装符号链接（`/opt/homebrew/bin/vfkit` 或 `/usr/local/bin/vfkit`）安全解析到对应 `Cellar/vfkit/` 内的同名常规可执行文件；所有显式符号链接参数及其他符号链接仍继续 fail-closed 拒绝。
- 推导 Linux 非 root VMM UID/GID：
  - 优先读取 `QWEN_VERIFY_VMM_UID` / `QWEN_VERIFY_VMM_GID`（正整数校验）。
  - `vmmUid` 默认 `65534`；`vmmGid` 在未显式指定时用 `lstatSync` 检查 `/dev/kvm`，当属组 ID 非 0 且具备组读写权限（`0o060`，如 Debian/Ubuntu 的 `kvm` 组 `104`）时自动采用该属组 ID，否则回退 `65534`。
- 依次在 `QWEN_VERIFY_VM_ASSETS_DIR`、`~/.local/share/qwen-verify/vm`、`/var/lib/qwen-verify/vm` 中查找 golden 资产（可通过 `QWEN_VERIFY_VM_KERNEL`、`QWEN_VERIFY_VM_ROOTFS`、`QWEN_VERIFY_VM_INITRAMFS`、`QWEN_VERIFY_VM_MANIFEST` 单独覆盖）：
  - Kernel 文件名：`golden-vmlinuz`、`golden-vmlinuz-virt`、`golden-Image`。
  - Rootfs 文件名：`golden-node22.ext4`、`golden-rootfs.ext4`。
  - 可选清单 JSON（`<rootfs-stem>.manifest.json` 或 `golden-manifest.json`）：若可读且包含合法 64 位十六进制 `imageSha256`，自动填充 `expectedRootfsSha256`。

### 3.3 本地一键编排器（`scripts/verify-pr-vm-local.mjs`）

- 支持两种运行模式：
  - `--preflight`：依次运行 `discoverLocalVmDefaults`、`probeHostCapabilities`、golden 资产单链接常规文件校验与 `selectBackend({ executionClass: 'hardware-isolated', ... })`，输出结构化就绪 JSON，就绪返回 `0`，缺项返回 `1`。
  - 轮次执行（`<pr> --repo <owner>/<repo> --pr-clone <dir> --model <id> --upstream-url <url>`）：
    1. 从环境变量或密钥文件解析模型凭据（绝不走 CLI argv）。
    2. 执行 `preflightLocalMicrovm`，硬件后端或 golden 资产不齐时在触碰任何 PR 代码前 fail-closed 中止。
    3. 在 `prClone` 内执行 `verify-pr-prepare.mjs <pr> --repo <slug> --execution microvm --context-out <runRoot>/context/pr.json`（或校验 `--skip-prepare --context <path> --context-sha256 <hex>`），再用 `selectBackend` 核对 `trustClassification.executionClass`。
    4. 执行起点 `verify-pr-guard.mjs --snapshot`（除非 `--skip-guard`），拉取失败则在启动 VM 前 fail-closed 中止。
    5. 使用短路径 jail/socket 目录（遵守 `sun_path` 上限）及 `maxFsizeBytes = Math.max(4 GiB, rootfsBytes + 1 GiB)` 构造 Firecracker（Linux）或 Seatbelt 受限 `vfkit`（macOS arm64）启动计划，调用 `runHardwareRound({ stageAssets: true, runChecker: true, verifyLivePid: true, roundInput: { includePrContext: true, previousReport } })`。
    6. 执行终点 `verify-pr-guard.mjs --snapshot` 与 `--compare`（除非 `--skip-guard`）；若 PR 在轮次期间移动或出现新增/编辑评论（`guardStatus === 'dirty'`），返回 `ok: false` 防止发布过期结果。

### 3.4 `.qwen/skills/verify-pr/SKILL.md`

- 在本地容器配方之后补充独立的本地 microVM 配方小节，完整保留所有既有被测试锁定的容器与人工声明 VM 说明不变。

## 4. 约束与风险

- 本地宿主需具备真实常规文件（非符号链接）的 `firecracker` 与 `jailer`（或 Apple Silicon 上带虚拟化权限的 `vfkit` + 强制 Seatbelt），以及通过 `verify-pr-vm-rootfs.Dockerfile` + `verify-pr-vm-image.mjs build-golden` 构建的单链接 golden kernel 与 ext4 rootfs。
- Firecracker jailer 的 `chown` staging 需要宿主启动进程具备调整至 `vmmUid:vmmGid` 的权限（如专用 Linux 校验主机上的 root 或 `CAP_CHOWN`）。
- 在 Phase 3C 依赖网关落地前，guest 内仍为离线执行，无法实时下载未缓存的 npm/Maven 依赖。

## 5. 验收标准

1. `verify-pr-prepare.mjs --execution microvm` 强制要求 `--context-out`、拒绝 waiver/approval 参数、不写 `executionApproval`、清除残留 `boundary.json`、保持默认仍为 `container`，且 `verify-pr-prepare.test.js` 全通过。
2. `discoverLocalVmDefaults()` 正确解析环境变量覆盖、`PATH`、标准二进制目录、`/dev/kvm` 非零 `kvm` GID 与 golden kernel/rootfs/manifest 资产，同时严守非符号链接策略。
3. `verify-pr-vm-local.mjs` 通过 `--preflight` 与端到端编排测试，覆盖 `prepare` → `guard start` → `runHardwareRound` → `verify-pr-check` → `guard compare`、硬件/资产缺失 fail-closed（绝不降级）、`guard dirty` 阻断发布以及 `--skip-prepare` 复用。
4. `.qwen/skills/verify-pr/SKILL.md` 补充本地 microVM 配方，同时保持 `verify-pr-model-proxy.test.js` 与 `qwen-triage-workflow.test.js` 全绿。
5. 全部 `scripts/tests/verify-pr*.test.js`、`qwen-triage-workflow.test.js`、Prettier 与 ESLint 均通过。

## 6. 验证证据

于 Linux `aarch64` 主机完成验证（2026-11-28）：

1. `scripts/tests/verify-pr-vm-local.test.js`：覆盖 CLI 参数校验（拒绝命令行 `--api-key`）、mode-600 密钥文件强校验、`--preflight` fail-closed 就绪 JSON 与退出码、完整 `prepare --execution microvm` → `guard start` → `runHardwareRound`（联动真实 `guest-runner.py` + `guest-workload.py` + `verify-pr-check.mjs`）→ `guard compare` 闭环、`guard dirty` 阻断发布、`--skip-prepare` SHA-256 与 `executionApproval` 拦截、创建前拒绝落入 PR clone 内的 `--out-dir` / `--jail-base-dir`、`prepare`/`guard` 子进程环境剥离模型密钥，以及 golden manifest `imageSha256` 篡改拦截。
2. `scripts/tests/verify-pr-vm-host.test.js`：覆盖 `discoverLocalVmDefaults()` 优先级、跳过 `PATH` 中的符号链接回退至标准常规文件目录、golden 资产与 manifest `imageSha256` 加载、畸形 manifest fail-closed 报错及 VMM UID/GID 校验。
3. `scripts/tests/verify-pr-prepare.test.js`：覆盖 `--execution microvm` 参数校验与宿主快照写出（携带 `trustClassification`、不含 `executionApproval` 与 `boundary.json`、输出 `verify-pr-vm-local.mjs --skip-prepare` 引导）。
4. `scripts/tests/verify-pr-model-proxy.test.js`（全部 51 项测试含完整 tree-sitter-bash `SKILL.md` 封闭语法审计）、`scripts/tests/qwen-triage-workflow.test.js`、全部 `scripts/tests/verify-pr*.test.js`、Prettier 与 ESLint 均通过。
