# Rust Session Scan S3：x64-darwin / x64-win32 预编译覆盖与延后评审项

[English](2026-12-19-rust-session-scan-s3-targets-review.md) | [简体中文](2026-12-19-rust-session-scan-s3-targets-review.zh-CN.md)

- **状态：** 已本机实现；四枚预编译二进制待 CI 回填（见 §6）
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

- **CI 矩阵**（`.github/workflows/verify-session-scan-helper.yml`）：新增 `x64-darwin`（`macos-15-intel`，原生）与 `x64-win32`（`windows-2022`，原生 MSVC）。`x64-darwin` 原生跑 Rust 单测；`x64-win32` 原生构建并以 digest + parity battery 门禁（其原生 `cargo test` 被跳过——见 §4 既有的 Windows 测试死代码约束，与 `riscv64-linux` 跳过原生单测同理）。job 级 `defaults.run.shell: bash` 让既有 bash run 块在 Windows runner（git-bash）上可用。每条目新增 `binary_suffix`（`''` / `'.exe'`），把 Windows `.exe` 名贯穿重编路径、工件上传路径与提交二进制路径；`file` 诊断用 `command -v` 守卫，使其在 Windows 上缺失也无害。
- **parity battery**（`.github/scripts/verify-session-scan-helper-parity.cjs`）：单一 `isUnix = process.platform !== 'win32'` 守卫跳过 Windows 无法表达的 Unix-only 夹具（`mkfifo` 造 FIFO、nofollow 软链拒绝）。digest 检查与全部跨平台行为 parity 仍在每个 target 上运行。Unix 路径逐字节不变（其上 `isUnix` 为真）。
- **Release 发货**：`scripts/release-packages.mjs` 为 `darwin-x64` 与 `win32-x64` 的 `requiredTools` 加入 `session-scan`；`.github/scripts/sdk-release-package.mjs` 补两条对应的 `REQUIRED_SDK_NATIVE_BINARIES`。`packages/core/src/services/session-scanner.ts` 把两个 target 加入 `PREBUILT_SESSION_SCAN_TARGETS`，使 `inspectSessionScannerHealth` 将其报告为已发货（helper 缺失时为 `missing_package`），而非 ripgrep-only。
- **守卫**：`session-scan-prebuilt-targets.test.js` 现钉住「每个原生平台都发货 session-scan」且 `PREBUILT_SESSION_SCAN_TARGETS` 等于 release 发货集；`verify-session-scan-helper-workflow.test.js` 钉住每个发货 target 一个矩阵 job 及 Windows `.exe` 后缀；`package-scripts.test.js` 更新历史 5 包清单的 Unix 可执行文件计数（9 → 10，darwin-x64 新增 session-scan）。release 打包夹具按 `requiredTools` 动态迭代，自动适配。

### 3.2 延后的 Rust 评审项（第二部分，`src/walk_contained.rs`）

- **(a) 移除冗余的逐子目录 `canonicalize`。** 对真目录条目（`ft.is_dir() && !ft.is_symlink()`），`item.abs_dir` 按归纳法已是规范路径：根目录只规范化一次，每个下探子目录都是接在规范父路径上的真目录。额外的 `fs::canonicalize(&entry_path)` 会重解析每个路径分量，在热路径上每目录付出 O(depth) 次额外 syscall。现子目录直接使用 `entry_path` 并保留既有 `is_within_canonical_root`（`starts_with`）前缀判定，保持相同 containment 保证。软链分支不变。
- **(b) 钉住 `OpaqueFallback` fail-open 分支。** 软链/超限/非 UTF-8/不可读的 ignore 文件映射为 `NegateAll`；此处的过度剪枝无法由 TypeScript 后验过滤恢复。新增 Unix-only Rust 夹具：根 `.gitignore` 忽略 `build/`，一个**软链**的 `packages/a/.gitignore`（其目标含 `!build/`），断言 `packages/a/build/keep.ts` 存活而根 `build/root.o` 仍被剪枝。
- **(c) 合并并扩展 soundness 夹具。** 独立的 `a[*]b/` 夹具与 `[!a]dir/` 命中同一 `line.contains('[')` fail-open 守卫；现并入 `conservative_soundness_fails_open_on_bracket_escape_tab_and_non_ascii_rules`，并扩展一条 tab 规则（`tab\tdir/`）与一条否定非 ASCII 规则（嵌套 `.gitignore` 中的 `!数据/`，行使 `NegateAll` 路径）。每个被保留的目录若其规则被按字面解释都会被剪枝，故存活即钉住该守卫。
- **(d) parser 级标志测试。** `parse_args_sets_fallback_on_dir_symlink_flag` 断言 `--fallback-on-dir-symlink` 会在解析后的参数上置位 `fallback_on_dir_symlink`（且默认为 false），使 parser 回归无需端到端 TypeScript parity 测试即可被捕获。

## 4. 约束、风险与缓解

| 风险 / 约束                                                                                       | 缓解                                                                                                                                                                                                                                                                                  |
| ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 宿主机仅能交叉编译 `x64-linux` 与 `riscv64-linux`（无 arm64/darwin/win32 交叉链接器或 macOS SDK） | 本机重编这两枚；从 `Verify Session Scan helper` CI 工件回填 `arm64-linux`、`arm64-darwin`、`x64-darwin`、`x64-win32`（§6）。绝不伪造二进制。                                                                                                                                          |
| 移动摘要会使两枚已提交 `arm64-*` 二进制在回填前过期                                               | digest 守卫（`session-scan-build.test.js`）对已重编的 `x64-linux`/`riscv64-linux` 通过，仅对过期的 `arm64-*` 报红——这是显式上报的待回填态，而非伪造的绿色。                                                                                                                           |
| Windows 无法表达 FIFO / nofollow 软链夹具                                                         | `isUnix` 守卫在 Windows 上恰好跳过这些夹具；digest + 跨平台 parity 仍门禁 Windows 二进制。Unix 路径不变并已本机复验。                                                                                                                                                                 |
| 共享路径的 Rust 改动可能破坏非宿主 target                                                         | `cargo check --release -D warnings`（生产、非测试）在全部 6 个 target 通过，含新增 `x86_64-apple-darwin` 与 `x86_64-pc-windows-msvc`。                                                                                                                                                |
| 既有 Windows 测试死代码阻塞原生 `cargo test`                                                      | `search_text.rs` / `dir_fingerprint.rs` / `usage.rs` 中 `cfg(unix)` 测试辅助函数在 `not(unix)` 下成死代码并触发 `-D warnings`（超出本切片 `walk_contained.rs` 范围）。Windows job 跳过原生 `cargo test`，以 digest + parity 门禁，与 `riscv64-linux` 同理；修复这些测试门控为后续项。 |
| 字面 tab（0x09）在 Windows 文件名中被禁止                                                         | 钉住 tab fail-open 分支的 tab 命名目录按 `#[cfg(unix)]` 门控；tab 规则本身仍在每个平台 fail-open。                                                                                                                                                                                    |

## 5. 验证

- **Rust 单测：** `QWEN_SESSION_SCAN_SOURCE_SHA256=000000000000 CARGO_ENCODED_RUSTFLAGS="-D\x1fwarnings" cargo test --offline` → **179 过，0 败**（原 178；+2 新夹具，−1 合并）。
- **6 target 生产交叉检查：** `cargo check --release --offline --target <t>` 配 `-D warnings` 对 `x86_64-unknown-linux-gnu`、`aarch64-unknown-linux-gnu`、`aarch64-apple-darwin`、`riscv64gc-unknown-linux-musl`、`x86_64-pc-windows-msvc`、`x86_64-apple-darwin` 全部通过。（Windows *测试*模块有既有死代码——见 §4——故 `--all-targets` 在其上并不干净；工作流的 Windows 交叉类型检查步跑的是生产检查。）
- **变异见证（均 KILLED 后还原）：**
  - (b) `OpaqueFallback => parent`（当作 Missing）→ `symlinked_nested_gitignore_fails_open_and_keeps_root_ignored_build` 失败（keep.ts 被剪）。
  - (c) 禁用 `unsafe_syntax` 守卫 → `conservative_soundness_fails_open_on_bracket_escape_tab_and_non_ascii_rules` 失败（`a[x]b/f.ts` 被剪）。
  - (d) `--fallback-on-dir-symlink` arm 置 `false` → `parse_args_sets_fallback_on_dir_symlink_flag` 失败。
  - (a) 为行为保持改动：containment 逃逸 / 兄弟前缀 / 软链死循环用例原样通过（`walk_contained` 12/12）。
- **脚本守卫：** `session-scan-prebuilt-targets.test.js`（1/1）、`session-scan-split-audit.test.js`（17/17）、`verify-session-scan-helper-workflow.test.js`（10/10）、`sdk-release-package.test.js`（12/12）、`package-scripts.test.js`（75 过 1 跳过）、`package-assets.test.js`（全过）。`session-scan-build.test.js`：13/14——唯一失败是待回填的过期 `arm64-linux`/`arm64-darwin` 摘要。
- **Unix parity battery：** 平台守卫后 `node .github/scripts/verify-session-scan-helper-parity.cjs <已提交 x64-linux> <重编 x64-linux>` 通过（Unix 路径不变）。
- **Core/CLI 单测：** `session-scanner-health.test.ts`（4/4）、`session-scanner.test.ts` + `session-scanner.compact-turn.test.ts`（81/81）、`daemon-status.native-scanner.test.ts`（9/9）。
- **构建与类型检查：** `npm run build` 与 `npm run typecheck` 干净。

## 6. 验收清单与回填后续

- [x] CI 矩阵以相同 digest/parity battery 构建并验证 `x64-darwin` 与 `x64-win32`；release 矩阵与 `PREBUILT_SESSION_SCAN_TARGETS` 均发货两者。
- [x] Rust 评审项 (a)–(d) 落地并附变异/夹具证据；6 target `-D warnings` 交叉检查干净。
- [x] `x64-linux` 与 `riscv64-linux` 已本机重编至源码摘要 `59150ae60f7a9ae4216452d6e5eb735a144b63775530e2c87fc74f5fd3fcbd71`。
- [ ] **回填（需推送触发 CI run；本本地切片不做）：** 从 `Verify Session Scan helper` run 取得四枚待回填二进制并提交，然后把 digest 守卫扩展至全部 6 个 target。
- [ ] **后续：** 为 `search_text.rs` / `dir_fingerprint.rs` / `usage.rs` 中既有的 `cfg(unix)` 测试辅助函数加门控，使 Windows 测试模块在 `-D warnings` 下可编译，再为 `x64-win32` 恢复原生 `cargo test`；在 helper battery 中补充 `walk-contained` parity 门禁。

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

回填后，把 `session-scan-build.test.js`（"embed the current source digest in every shipped target"）的 target 列表从当前四个扩展至全部六个，并复跑三个 session-scan 脚本守卫与 helper 工作流。
