# Rust Session Scan S3：x64-darwin / x64-win32 预编译覆盖与延后评审项

[English](2026-12-19-rust-session-scan-s3-targets-review.md) | [简体中文](2026-12-19-rust-session-scan-s3-targets-review.zh-CN.md)

- **状态：** 已实现；六枚预编译二进制均已提交，内嵌源码摘要 `b3b7735e1e93`（见 §6）
- **日期：** 2026-12-19
- **基线提交：** `f35841226fd2d6877de95daf32ed306289c032f8`
- **承接：** [#21164 常驻 worker](rust-session-scan-persistent-worker.zh-CN.md)、[#21165 walk-contained](2026-12-17-rust-walk-contained-managed-glob.zh-CN.md)

---

## 1. 问题背景与现状

两个性能 PR 已落地 Rust session-scan helper 的常驻 `worker` 生命周期（#21164）与用于受限原生 glob 路径的 `walk-contained` 算子（#21165）。位于 `packages/core/vendor/session-scan` 的零依赖 vendored crate 目前为四个 target（`x64-linux`、`arm64-linux`、`riscv64-linux`、`arm64-darwin`）发货预编译二进制；`x64-darwin` 与 `x64-win32` 此前仅含 ripgrep，因此这两类安装会静默回退到 JavaScript 扫描器。

维护者评审留下了四项延后的 Rust 意见。它们之所以被延后，正是因为**任何** Rust 源码改动都会移动内嵌源码摘要（`--source-sha256`），从而强制重编**每一枚**已提交二进制——这项工作只有与本就触发全量重编的 target 覆盖改动一起做才划算。本切片（S3）将两者合并完成。

## 2. 目标与范围边界

### 目标

1. 将预编译 target 覆盖扩展至 `x64-darwin` 与 `x64-win32`，使这两个平台获得真实二进制并接受与既有四枚相同的 digest/parity 验证，同时在 release 矩阵中为其发货 `session-scan`。
2. 落实四项延后的 Rust 评审项（§3.2 的 a–d）。

### 非目标与严格边界

- 不触碰由 #21376 负责的 TypeScript 侧评审跟进（`session-scanner-worker-lifecycle.ts`、`glob-contained-native.ts`、`run-qwen-serve.ts`、其测试以及 persistent-worker 设计文档）。
- 本切片不新增 `walk-contained` parity battery；那仍是独立后续事项（既有 battery 适用于新 target）。
- crate 保持零依赖。宿主机不安装任何交叉工具链；无法本机交叉编译的二进制一律从 CI 回填，绝不伪造。

## 3. 方案与设计决策

### 3.1 预编译 target 覆盖（第一部分）

- **CI 矩阵**（`.github/workflows/verify-session-scan-helper.yml`）：新增 `x64-darwin`（`macos-15-intel`，原生）与 `x64-win32`（`windows-2022`，原生 MSVC）。`x64-darwin` 与 `x64-win32` 均原生跑 Rust 单测——Unix-only 测试辅助现已 `cfg` 门控，Windows 测试构建在 `-D warnings` 下干净，并覆盖 NTFS junction containment 用例；只有交叉编译的 `riscv64-linux` 腿仍跳过原生单测。job 级 `defaults.run.shell: bash` 让既有 bash run 块在 Windows runner（git-bash）上可用。每条目新增 `binary_suffix`（`''` / `'.exe'`），把 Windows `.exe` 名贯穿重编路径、工件上传路径与提交二进制路径；`file` 诊断用 `command -v` 守卫，使其在 Windows 上缺失也无害。
- **parity battery**（`.github/scripts/verify-session-scan-helper-parity.cjs`）：单一 `isUnix = process.platform !== 'win32'` 守卫跳过 Windows 无法表达的 Unix-only 夹具（`mkfifo` 造 FIFO、nofollow 软链拒绝）。digest 检查与全部跨平台行为 parity 仍在每个 target 上运行。Unix 路径逐字节不变（其上 `isUnix` 为真）。
- **Release 发货**：`scripts/release-packages.mjs` 为 `darwin-x64` 与 `win32-x64` 的 `requiredTools` 加入 `session-scan`；`.github/scripts/sdk-release-package.mjs` 补两条对应的 `REQUIRED_SDK_NATIVE_BINARIES`。`packages/core/src/services/session-scanner.ts` 把两个 target 加入 `PREBUILT_SESSION_SCAN_TARGETS`，使 `inspectSessionScannerHealth` 将其报告为已发货（helper 缺失时为 `missing_package`），而非 ripgrep-only。`packages/desktop/scripts/prepare-runtime.js` 为能在隔离的桌面夹具中独立运行而自存一份该矩阵；其 `darwin-x64`/`win32-x64` 条目同样加入 `session-scan`——否则 split 布局的桌面 runtime 在缺 helper 时会退出 0 并静默不发货，与 `darwin-arm64`/Linux 不一致。该表只是回退：当 `QWEN_CODE_ROOT` 指向带有 `scripts/release-packages.mjs` 的 checkout 时，按该 checkout 自己的逐 target `requiredTools` 判定，因此 0.30.8 源码树（这两个 target 只声明 ripgrep）仍可打包，不会索要它从未发货的 helper；显式声明会被直接执行，即使整个 `session-scan` 目录都不存在；没有该模块或模块加载失败的隔离夹具仍走严格表。模块可加载但早于 `NATIVE_PLATFORM_SPECS` 的早期版本（如 v0.29.4，仅带 arm64 macOS helper）按 S3 前表处理，而非视作损坏矩阵。同一混版本规则也覆盖「脚本取自 `github.workflow_sha`、产物取自所选发布提交」的发布工具：`macos-native-helpers.mjs`（list、write-sums、apply、verify-standalone、required-tools）与 `check-release-tarball-exec-bits.mjs` 通过 `--release-root` / `QWEN_RELEASE_ROOT` 或经校验的 `--required-tools-json` / `QWEN_RELEASE_REQUIRED_TOOLS` 数据取得所选 checkout 的工具声明。签名工作流绝不在 Apple 凭据旁执行发布提交里的代码：无凭据的 `required-tools` 任务只检出发布声明、运行工作流固定的提取器并把纯 JSON map 作为 job output 传出；签名步骤只接收该数据，由工作流固定的脚本校验 target 与工具名。
- **守卫**：`session-scan-prebuilt-targets.test.js` 现钉住「每个原生平台都发货 session-scan」、`PREBUILT_SESSION_SCAN_TARGETS` 等于 release 发货集，以及桌面表逐 target 镜像 release 矩阵——由于 `test-release.js` 只在 `desktop-release.yml` 中运行，这是该副本唯一的 PR 期门禁；`verify-session-scan-helper-workflow.test.js` 钉住每个发货 target 一个矩阵 job 及 Windows `.exe` 后缀；`package-scripts.test.js` 更新历史 5 包清单的 Unix 可执行文件计数（9 → 10，darwin-x64 新增 session-scan）。release 打包夹具（原生包暂存与 SDK tarball 门禁）按 `requiredTools` 动态迭代，自动适配；桌面 `prepare-runtime.js` 夹具显式种二进制，并不自动适配，已随表一并更新。

### 3.2 延后的 Rust 评审项（第二部分，`src/walk_contained.rs`）

- **(a) 移除冗余的逐子目录 `canonicalize`。** 对真目录条目（`ft.is_dir() && !ft.is_symlink()`），`item.abs_dir` 按归纳法已是规范路径：根目录只规范化一次，每个下探子目录都是接在规范父路径上的真目录。额外的 `fs::canonicalize(&entry_path)` 会重解析每个路径分量，在热路径上每目录付出 O(depth) 次额外 syscall。现子目录直接使用 `entry_path` 并保留既有 `is_within_canonical_root`（`starts_with`）前缀判定，保持相同 containment 保证。该归纳只对真目录成立，因此 `is_reparse_point()`（`MetadataExt::file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT`）把 reparse point 排除出下探分支，改走目录软链回退。Windows runner 实测：对真实 `mklink /J` junction 取 `symlink_metadata` 得到 `is_dir=false, is_symlink=true, attrs=0x410`——该工具链的 std 本就把 junction 归类为 symlink，故所报逃逸不可复现，去掉新守卫后 Windows 单测仍全绿。保留该显式判断作为对「std 不判为 symlink 的 reparse 目录」（云占位/卷挂载点）的兜底；新增 `#[cfg(windows)]` 用例造真实 junction，钉住 contained（不逃逸）与 uncontained（`unsupported`）两种结果。
- **(b) 钉住 `OpaqueFallback` fail-open 分支。** 软链/超限/非 UTF-8/不可读的 ignore 文件映射为 `NegateAll`；此处的过度剪枝无法由 TypeScript 后验过滤恢复。新增 Unix-only Rust 夹具：根 `.gitignore` 忽略 `build/`，一个**软链**的 `packages/a/.gitignore`（其目标含 `!build/`），断言 `packages/a/build/keep.ts` 存活而根 `build/root.o` 仍被剪枝。
- **(c) 合并并扩展 soundness 夹具。** 独立的 `a[*]b/` 夹具与 `[!a]dir/` 命中同一 `line.contains('[')` fail-open 守卫；现并入 `conservative_soundness_fails_open_on_bracket_escape_tab_and_non_ascii_rules`，并扩展一条 tab 规则（`tab\tdir/`）与一条否定非 ASCII 规则（嵌套 `.gitignore` 中的 `!数据/`，行使 `NegateAll` 路径）。每个被保留的目录若其规则被按字面解释都会被剪枝，故存活即钉住该守卫。
- **(d) parser 级标志测试。** `parse_args_sets_fallback_on_dir_symlink_flag` 断言 `--fallback-on-dir-symlink` 会在解析后的参数上置位 `fallback_on_dir_symlink`（且默认为 false），使 parser 回归无需端到端 TypeScript parity 测试即可被捕获。

## 4. 约束、风险与缓解

| 风险 / 约束                                                                                       | 缓解                                                                                                                                                                                                                                                                               |
| ------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 宿主机仅能交叉编译 `x64-linux` 与 `riscv64-linux`（无 arm64/darwin/win32 交叉链接器或 macOS SDK） | 本机重编这两枚；从 `Verify Session Scan helper` CI 工件回填 `arm64-linux`、`arm64-darwin`、`x64-darwin`、`x64-win32`（§6）。绝不伪造二进制。                                                                                                                                       |
| 移动摘要会使已提交二进制在回填前过期                                                              | 回填已完成：六枚二进制均内嵌 `b3b7735e1e93`；digest 守卫（`session-scan-build.test.js`）现从 release 矩阵推导 target 列表，而非硬编码四个，未来新增 target 不会再绕过它。                                                                                                          |
| 为两个新平台要求 `session-scan`，会让「打包已发布 CLI 包」的路径失败                              | `release-sdk.yml` 默认 `npm_latest`，打包的是已发布 stable CLI（0.30.6、0.30.8 与 0.30.9 在这两个平台只有 ripgrep）。`nativeToolShipsAtVersion` 对所有读取已发布包的消费者按 0.30.10 门控这两个晚到 target；从工作树构建的路径仍无条件严格。                                       |
| Windows 无法表达 FIFO / nofollow 软链夹具                                                         | `isUnix` 守卫在 Windows 上恰好跳过这些夹具；digest + 跨平台 parity 仍门禁 Windows 二进制。Unix 路径不变并已本机复验。                                                                                                                                                              |
| 共享路径的 Rust 改动可能破坏非宿主 target                                                         | `cargo check --release -D warnings`（生产、非测试）在全部 6 个 target 通过，含新增 `x86_64-apple-darwin` 与 `x86_64-pc-windows-msvc`。                                                                                                                                             |
| Windows 测试死代码曾阻塞原生 `cargo test`                                                         | 已解决：`search_text.rs` / `dir_fingerprint.rs` / `usage.rs` 的 Unix-only 辅助已 `cfg` 门控（`dir_fingerprint` 整个测试模块为 Unix-only），`cargo check --tests --target x86_64-pc-windows-msvc` 在 `-D warnings` 下干净，Windows 腿恢复原生 `cargo test` 并跑 junction 用例。     |
| Windows worker 测试曾断言 Unix-only 的指纹结果                                                    | `session-scanner-worker-{lifecycle,ops}` 的 5 个用例改用跨平台操作预热 worker 与确认健康，指纹期望按平台分支（Windows 为 `undefined`）；另加 Linux-only 用例用非 UTF-8 catalog 名真实触发同一 `unsupported` 帧（APFS 会以 EILSEQ 拒绝该名字），无需 Windows 实机即覆盖该回退分支。 |
| 字面 tab（0x09）在 Windows 文件名中被禁止                                                         | 钉住 tab fail-open 分支的 tab 命名目录按 `#[cfg(unix)]` 门控；tab 规则本身仍在每个平台 fail-open。                                                                                                                                                                                 |

## 5. 验证

- **Rust 单测：** `QWEN_SESSION_SCAN_SOURCE_SHA256=000000000000 CARGO_ENCODED_RUSTFLAGS="-D\x1fwarnings" cargo test --offline` → **180 过，0 败**（原 178；+2 新夹具，−1 合并）。同一命令现在在 Windows runner 上原生运行：junction containment 用例与 `unsupported` 指纹帧均通过；7 个 `search_text` 缓存/probe 用例（生产代码即 Unix-only）改为 `cfg(unix)` 门控，不再在 Windows 上失败。
- **6 target 生产交叉检查：** `cargo check --release --offline --target <t>` 配 `-D warnings` 对 `x86_64-unknown-linux-gnu`、`aarch64-unknown-linux-gnu`、`aarch64-apple-darwin`、`riscv64gc-unknown-linux-musl`、`x86_64-pc-windows-msvc`、`x86_64-apple-darwin` 全部通过。`cargo check --tests --target x86_64-pc-windows-msvc` 配 `-D warnings` 现在同样干净，这正是 Windows 腿能跑原生 `cargo test` 的前提。
- **变异见证（均 KILLED 后还原）：**
  - (b) `OpaqueFallback => parent`（当作 Missing）→ `symlinked_nested_gitignore_fails_open_and_keeps_root_ignored_build` 失败（keep.ts 被剪）。
  - (c) 禁用 `unsafe_syntax` 守卫 → `conservative_soundness_fails_open_on_bracket_escape_tab_and_non_ascii_rules` 失败（`a[x]b/f.ts` 被剪）。
  - (d) `--fallback-on-dir-symlink` arm 置 `false` → `parse_args_sets_fallback_on_dir_symlink_flag` 失败。
  - (a) 为行为保持改动：containment 逃逸 / 兄弟前缀 / 软链死循环用例原样通过（`walk_contained` 12/12）。
- **脚本守卫：** `session-scan-build.test.js`（14/14，现覆盖全部六个发货 target）、`session-scan-prebuilt-targets.test.js`（2/2，预编译 target 镜像与桌面打包表镜像）、`verify-session-scan-helper-workflow.test.js`（11/11）、`sdk-release-package.test.js`（12/12）、`sdk-release-package.published-compat.test.js`（2/2，S3 前已发布包回归与门槛镜像一致性）、`macos-native-helpers.test.js`（8/8，新增签名、独立包与 split 原生包的发布 checkout 矩阵兼容性、早期版本与损坏矩阵区分、payload 校验与签名隔离接线）、`package-scripts.test.js`（75 过 1 跳过）。
- **发布兼容回归：** 为两个新平台把 `session-scan` 加入 `requiredTools`，最初使 `macos-native-helpers.test.js` 3/4 报红，并让 `bundle-cli-from-npm` 与 version-only `validateSdkTarball` 拒收 S3 前的已发布包。两者均已修复：签名/exec-bit 夹具补齐新成员，两个读取已发布包的消费者按 CLI 版本门控晚到 target。回归用例钉住 0.30.6、0.30.8 与 0.30.9 接受、0.30.10 fail-closed。
- **桌面打包：** 修好镜像后 `node packages/desktop/scripts/test-release.js` 退出 0。其 `darwin-x64` split 夹具在 ripgrep 之外补种 `session-scan`，两者连同 checksum 一并暂存；新增一臂只删该 helper，即 fail-closed 并点名 `vendor/session-scan/x64-darwin/qwen-session-scan`——而漂移的表在同一布局下退出 0 且 helper 缺失。`win32-x64` 条目由 PR 期的表镜像守卫覆盖，因为 Windows 桌面夹具无法在 Linux 宿主上运行。旧 `QWEN_CODE_ROOT` 兼容性在普通与 split 两种布局都有钉子：为该 target 只声明 ripgrep 的源码树退出 0 并暂存 ripgrep；而加载失败的源码矩阵回退到严格表，仍 fail-closed。模块可加载但无 `NATIVE_PLATFORM_SPECS` 的早期版本（v0.29.4 形状，已对真实 v0.29.4 树实测）在两个 x64 target 上退出 0；而显式声明需要 `session-scan` 的 checkout 即使整个 `session-scan` 目录都不存在也仍 fail-closed。分类改用 `Object.hasOwn` 加「声明是否可用」判据：模块仍导出其他符号、只是没有该 binding，才算早期版本；已导出但格式错误（`'not-an-array'`、`null`）、模块一个符号都不导出、平台条目为 `null`、以及条目的工具清单缺失／非数组／为空／只列出该消费者无法暂存的工具，都算损坏矩阵并保留严格表——helper CLI 与桌面打包各有钉子。所有带 `scripts/release-packages.mjs` 的真实 tag 都至少导出两个符号，因此「零导出」判据不会误伤真正的早期 checkout；未知工具名仍会走到签名侧载荷校验器，由它点名报错而不是静默回退；该校验器也拒绝「某 target 工具清单为空」的载荷，而不再把它读成「无需 helper」。默认本地打包（未设 `QWEN_CODE_ROOT`）现在也从 `sourceRoot` 读本仓库清单，因此缺件同样 fail-closed；夹具覆盖了未设变量时「有清单 / 无清单」两条路径。
- **Unix parity battery：** `node .github/scripts/verify-session-scan-helper-parity.cjs <已提交 x64-linux> <本机新重编 x64-linux>` 退出 0——用的是真实重编件而非同一文件自比；重编件与已提交件字节一致。负向控制：把 rebuilt 侧换成 `/bin/false` 退出 1，证明 battery 非空真。
- **守卫变异见证（均 KILLED 后字节级还原）：** 仅清掉 `x64-win32/qwen-session-scan.exe` 的内嵌摘要，digest 守卫即报红并点名 `x64-win32`；把 `scripts/release-packages.mjs` 的门槛降到 0.30.6，S3 前回归用例报红；只让内联镜像漂移，一致性用例报红。
- **工作树严格性探针：** 真实 `packages/core/vendor` 树配 0.30.6（及 0.30.6-nightly）dist manifest 时，`detectRequiredSdkNativeBinaries` 仍要求两枚晚到 helper（13/13）；从树中删掉其中一枚，恰好只掉那一枚（12/13），证明该要求由磁盘存在性驱动而非恒量。
- **Core/CLI 单测：** `session-scanner-health.test.ts`（4/4）、`session-scanner.test.ts` + `session-scanner.compact-turn.test.ts`（81/81）、`daemon-status.native-scanner.test.ts`（9/9）。worker 套件（`session-scanner-worker-lifecycle` 5、`session-scanner-worker-ops` 9）已跨平台：预热与出错后健康检查改用 catalog 扫描，指纹期望按平台分支；新增 Linux-only 用例用非 UTF-8 catalog 名真实触发 `unsupported` 帧（APFS 拒绝该名字），证明 worker 返回 `undefined` 且同一 PID 继续服务。
- **构建与类型检查：** `npm run build` 与 `npm run typecheck` 干净。

## 6. 验收清单与回填后续

- [x] CI 矩阵以相同 digest/parity battery 构建并验证 `x64-darwin` 与 `x64-win32`；release 矩阵与 `PREBUILT_SESSION_SCAN_TARGETS` 均发货两者。
- [x] Rust 评审项 (a)–(d) 落地并附变异/夹具证据；6 target `-D warnings` 交叉检查干净。
- [x] 六枚二进制均内嵌源码摘要 `b3b7735e1e93636f19c6d69034c73d4ab414001be6eb93971c4fa8786a8d99c9`：`x64-linux` 与 `riscv64-linux` 本机重编，其余四枚在校验格式与内嵌摘要后从本 head 的 `Verify Session Scan helper` run 回填。
- [x] digest 守卫覆盖每个发货 target：列表从 `NATIVE_PLATFORM_SPECS` 推导（`.exe` 叶名取自 `NATIVE_VENDOR_TOOLS`），不再硬编码四个。
- [x] 已发布包兼容性保持：`macos-native-helpers` 夹具补齐新成员，`nativeToolShipsAtVersion` 在 `bundle-cli-from-npm` 与 SDK tarball 校验器中按 0.30.10 门控两个晚到 target。
- [x] `x64-win32/qwen-session-scan.exe` 提交权限位为 `100644`，与 `ripgrep/x64-win32/rg.exe` 及下方步骤一致。出于同一原因，helper 工作流对已提交二进制的断言改为按平台分支（win32 用 `test -f`，其余用 `test -x`），与本就排除 `-win32` 的 `check-release-tarball-exec-bits.mjs` 对齐；该分支由工作流用例钉住。
- [x] Unix-only 测试辅助已 `cfg` 门控，`x64-win32` 恢复原生 `cargo test`；工作流用例钉住原生单测步覆盖每个原生构建 target。
- [ ] **后续：** 在 helper battery 中补充 `walk-contained` parity 门禁。

### 回填步骤

工作流把每枚重编二进制上传为工件 `qwen-session-scan-<target>`（上传步骤 `if: always()`，故即使 committed-vs-rebuilt 步因过期/缺失二进制报红，工件仍存在）。对每个待回填 target：

```bash
gh run download <run-id> -p 'qwen-session-scan-arm64-*' -p 'qwen-session-scan-x64-darwin' -p 'qwen-session-scan-x64-win32' -D <dir>
# 每个工件下载为名为 qwen-session-scan-<target> 的目录。
# 落盘前先校验内嵌摘要等于当前源码摘要：
SRC=$(node scripts/build_session_scan.mjs --print-source-sha256)
grep -aF "$SRC" <dir>/qwen-session-scan-<target>/qwen-session-scan[.exe]
# 然后安装（win32 保留 .exe 叶名）：
install -m 0755 <dir>/qwen-session-scan-arm64-linux/qwen-session-scan-arm64-linux packages/core/vendor/session-scan/arm64-linux/qwen-session-scan
install -m 0755 <dir>/qwen-session-scan-arm64-darwin/qwen-session-scan-arm64-darwin packages/core/vendor/session-scan/arm64-darwin/qwen-session-scan
install -m 0755 <dir>/qwen-session-scan-x64-darwin/qwen-session-scan-x64-darwin packages/core/vendor/session-scan/x64-darwin/qwen-session-scan
install -m 0644 <dir>/qwen-session-scan-x64-win32/qwen-session-scan-x64-win32.exe packages/core/vendor/session-scan/x64-win32/qwen-session-scan.exe
```

`session-scan-build.test.js`（"embed the current source digest in every shipped target"）的 digest 守卫从 release 矩阵读取 target 列表，未来新增 target 无需改测试即被覆盖。任何回填后复跑 session-scan 脚本守卫与 helper 工作流。

### 已发布包的版本门槛

`requiredTools` 描述的是「正在构建的树」，但有两个消费者读的是**已发布**的 CLI 包：`bundle-cli-from-npm.js`（`release-sdk.yml` 默认 `npm_latest` 模式使用）与 `detectRequiredSdkNativeBinaries`（manifest 推导与 version-only 推断）。两者都会索要本轮落地前发布的版本在 Intel Mac / Windows 上从未发货的 helper。`nativeToolShipsAtVersion(tool, vendorDir, cliVersion)` 仅在 `session-scan` 落在 `x64-darwin`/`x64-win32` 且版本低于 0.30.10 时返回 false；由于 `release-sdk.yml` 以单文件方式拉取 `.github/scripts/sdk-release-package.mjs`，该判定在其内联镜像一份，并由一致性用例在版本网格上把镜像钉在导出原型上。

门槛刻画的是「第一个可能携带该改动的稳定版本」。它从 0.30.7 上移到 0.30.9，再上移到 0.30.10：0.30.8 与 0.30.9 都在本轮落地之前就从 `main` 发出——对已发布 tarball 实测，这两个版本的 `native-darwin-x64` 与 `native-win32-x64` 仍只有 ripgrep，0.30.7 与 0.30.9 的门槛都变成了误拒。若又有稳定版本先发，继续上移。

门槛比较数字主干，因此本次落地后发布的 `0.30.6-nightly.*` 不被**要求**携带这两枚 helper。这是刻意取舍：它只放松一条断言，绝不伪造断言；而从工作树构建的路径仍然严格，因为 `collectLegacySourceBinaries` 要求 `packages/core/vendor` 中每枚 helper 真实存在。
