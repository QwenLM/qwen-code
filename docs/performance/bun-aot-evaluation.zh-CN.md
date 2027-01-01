# Bun AOT 启动速度与内存评估（Linux x64）

[English](bun-aot-evaluation.md) | [简体中文](bun-aot-evaluation.zh-CN.md)

- **关联 Issue：** [#21268](https://github.com/QwenLM/qwen-code/issues/21268)（[#11607](https://github.com/QwenLM/qwen-code/issues/11607) 的定向跟进）
- **评估提交：** `d3691a9c7d77108638beaff5db0f9b1440800c86`（本次测量使用的源码版本，后续同步 `main` 未重跑基准测试）
- **测试主机：** Linux x64（`5.10.134-19.3.1.al8.x86_64`），4 vCPU（`Intel(R) Xeon(R) Platinum 8369B @ 2.70GHz`），16 GB 内存
- **固定运行时版本：**
  - Node.js `v24.22.3`
  - Bun `1.4.5+a7733435c`（稳定版 JIT 基线，不含 `--aot` / `bun compile`）
  - Bun `1.5.0-canary.1+9749a871a`（通过 `bun compile` / `bun build --compile --aot` 提供实验性 AOT 编译器）
- **渲染器：** `ink`（通过 `QWEN_TUI_RENDERER=ink` 固定）
- **原始数据集：** [bun-aot-evaluation-results.json](https://github.com/user-attachments/files/36580572/bun-aot-evaluation-results.json) · [#21268](https://github.com/QwenLM/qwen-code/issues/21268#issuecomment-7861813986)

## 结论摘要与建议

**Linux x64 实验中，AOT 的启动耗时和就绪内存降幅均超过预设目标，但仍有五项兼容性问题阻碍预览发布。** 交互式启动需要临时绕过 ICU 探测才能测得 283 ms 的可输入时间。直接启动 ACP worker 到创建会话耗时 172.5 ms，但通过未修改的 AOT daemon 调用 `POST /session` 返回 HTTP 500。

| 指标（20 轮交错运行）                           | 相对 Node 目标 | Node `v24.22.3` P50 | Bun canary JIT P50 | Bun canary bytecode P50 | Bun canary AOT P50 |         AOT 对比 Node | AOT 对比 Bun JIT |
| ----------------------------------------------- | -------------: | ------------------: | -----------------: | ----------------------: | -----------------: | --------------------: | ---------------: |
| 交互式首次可输入耗时 TTI（热缓存，`ink`）\*     |   -20% 至 -40% |          1,555.6 ms |         1,196.8 ms |                664.8 ms |       **283.1 ms** |            **-81.8%** |       **-76.3%** |
| 交互式就绪进程树 RSS（热缓存）\*                |   -15% 至 -30% |            363.5 MB |           333.9 MB |                286.3 MB |       **168.3 MB** |            **-53.7%** |       **-49.6%** |
| `qwen -p` 首个模型请求（热缓存）                |   -20% 至 -40% |            616.6 ms |           526.9 ms |                188.9 ms |        **74.5 ms** |            **-87.9%** |       **-85.9%** |
| `qwen -p` 首个模型请求（冷缓存）                |   -20% 至 -40% |            925.7 ms |         1,101.3 ms |                186.2 ms |        **75.9 ms** |            **-91.8%** |       **-93.1%** |
| 冷 ACP worker `initialize`（空工作区）          |   -20% 至 -40% |          1,185.6 ms |         1,500.6 ms |                268.3 ms |       **121.9 ms** |            **-89.7%** |       **-91.9%** |
| 冷 ACP worker `initialize`（31 资源 / 90 技能） |   -20% 至 -40% |          1,239.7 ms |         1,518.0 ms |                314.6 ms |       **130.0 ms** |            **-89.5%** |       **-91.4%** |
| 冷 ACP worker `initialize` RSS（31 资源夹具）   |              — |            239.2 MB |           211.2 MB |                197.1 MB |       **118.0 MB** |            **-50.7%** |       **-44.2%** |
| 等效安装体积（可执行文件 + 配套资产）           |              — |            287.0 MB |           319.7 MB |                496.9 MB |       **426.0 MB** | **+48.4%**（+139 MB） |           +33.3% |

\* _Bun bytecode 与 Bun AOT 的交互式指标在复制出的实验 `dist/` 副本中对 `icuSmallNeedsProbe` 做了 1 行仅限实验的绕过，以测量真实交互式启动耗时与内存；未修改的 `d3691a9c` 在独立可执行模式下会中止交互式启动（见检查点 2）。所有 `-p` 与 ACP 数据均使用未修改的 `d3691a9c`。_

**结论建议（检查点 5 — 有条件推进）：**

1. **值得面向 opt-in 独立构建推进**：所测启动延迟下降约 82%–92%，就绪 RSS 下降约 50%–54%，远超 20–40% / 15–30% 目标线。在 31 资源 / 90 技能夹具上，冷启动 Bun AOT ACP worker 从拉起到完成 `session/new` 仅需 **172.5 ms**，在数值上接近 Node 热 standby 命中（**178 ms**），且无需常驻 standby 内存。两者并非同一口径：`172.5 ms` 计的是直接拉起 worker 到 `session/new` 的耗时，而 `178 ms` 是 daemon `POST /session` 由预热 standby worker 直接应答的耗时；并且 AOT 分组没有端到端的 daemon 路径可测——未修改的 AOT daemon 返回 HTTP 500（见检查点 3）。
2. **当前不应直接发布**，需先满足以下前提：
   - 修复检查点 2–3 暴露的 5 个独立可执行文件兼容阻塞项（ICU 探测、`resolveBundleDir` 对配套资产 / Rust 扫描器 / ripgrep 的解析、daemon 拉起 ACP 子进程参数、CLI relaunch 参数，以及 `dist/chunks/` 下的 JS Worker 加载）。
   - 固定 Bun 稳定版并验证 Qwen Code。原始测量结束后发布的 [Bun 1.5.0](https://github.com/oven-sh/bun/releases/tag/bun-v1.5.0) 已提供实验性的 `bun compile`，在 Linux x64 上已成功编译并运行最小示例。下文的 Qwen Code 测量仍使用 canary。
   - 在 **macOS arm64** 上重复配对验证，补齐干净安装 / 升级 / 回滚检查，并将 profile-guided 布局优化（`--aot-record-order` / `--aot-order`）与普通 AOT 分开测量。
3. 整个评估与后续演进期间保持 npm 安装链路与默认 Node.js 运行时不变。

---

## 检查点 1 — 可复现 Linux x64 基线

扩展 `scripts/startup-benchmark/{lib,benchmark,proxies}.mjs`（并在 `scripts/tests/startup-benchmark.test.js` 补充单元测试），支持直接启动独立可执行文件或通过 `--base-runtime` / `--head-runtime` 指定解释器运行脚本，支持固定 `--renderer <ink|opentui>`、区分冷/热 Bun transpiler 缓存（`BUN_RUNTIME_TRANSPILER_CACHE_PATH`），并输出 P50/P75/P95。

### Node 自对比噪声基线（10 对，热缓存，`ink`）

```bash
node scripts/startup-benchmark/benchmark.mjs \
  --base scripts/cli-entry.js --head scripts/cli-entry.js \
  --renderer ink --pairs 10 --warmup 2 \
  --json /tmp/cp1-node-noise-warm.json
```

| 模式与指标              | Base P50 / P75 / P95     | Head P50 / P75 / P95     |    配对中位差 Δ | Head 胜出 |
| ----------------------- | ------------------------ | ------------------------ | --------------: | --------: |
| 交互式 `ttiMs`          | 2,410 / 2,454 / 2,542 ms | 2,439 / 2,505 / 2,572 ms | +23 ms（~1.0%） |      3/10 |
| 交互式 `firstContentMs` | 1,335 / 1,358 / 1,391 ms | 1,317 / 1,391 / 1,476 ms |  +9 ms（~0.7%） |      5/10 |
| 交互式 `rssMb`          | 366 / 377 / 379 MB       | 371 / 376 / 378 MB       |            0 MB |      5/10 |
| 无头 `firstRequestMs`   | 600 / 606 / 611 ms       | 604 / 617 / 664 ms       |  +1 ms（~0.2%） |      4/10 |
| 无头 `totalMs`          | 1,333 / 1,336 / 1,355 ms | 1,342 / 1,355 / 1,426 ms | +10 ms（~0.7%） |      3/10 |
| 无头 `peakRssMb`        | 268 / 279 / 281 MB       | 267 / 277 / 279 MB       |            0 MB |      7/10 |

基线噪声在全部延迟与 RSS 指标上均 `<= 1%`（两侧 `screenChanged` 均为 0/10）。每轮均验证了交互式按键 `Z` 上屏与 `-p` 首个请求到达本地桩服务。

### 重新生成检查点 4 的 500 条样本

在 Linux x64 上，从包含本 PR 脚本且已安装依赖的仓库根目录运行。将 `repo` 指向待测源码的独立检出目录，使用上面的版本，在该目录先完成常规构建和 `npm run bundle`。历史测量基于 `d3691a9c`。脚本不在常规构建或 CI 中运行。

以下命令为该版本分别构建原版和交互实验版。只在临时副本中绕过 ICU 探测，保留原版用于无头模式和 ACP。对于已经修复 ICU 探测的版本，跳过修改副本的步骤，将 `--interactive` 也指向 `"$out/plain"`。

```bash
set -e
# Set these to the checkout with a built dist/, Bun 1.4.5 and the AOT canary.
repo=/absolute/path/to/qwen-code
bun=/absolute/path/to/bun-1.4.5
canary=/absolute/path/to/bun-canary
out=$(mktemp -d "$repo/.aot-bench-XXXXXX")
cp -R "$repo/dist" "$out/plain"
cp -R "$repo/dist" "$out/interactive"

# Only in the disposable interactive copy of d3691a9c.
node --input-type=module - "$out/interactive/chunks" <<'JS'
import fs from 'node:fs';
import path from 'node:path';
const dir = process.argv[2];
const files = fs.readdirSync(dir).filter(f => /^icu-check-.*\.js$/.test(f));
if (files.length !== 1) throw Error('Expected one ICU chunk');
const file = path.join(dir, files[0]);
const src = fs.readFileSync(file, 'utf8');
const probe = /function icuSmallNeedsProbe\([^)]*\)\s*\{[^{}]*\}/g;
if (src.match(probe)?.length !== 1) throw Error('Check the ICU probe in this build');
fs.writeFileSync(file, src.replace(probe, 'function icuSmallNeedsProbe(){return false}'));
JS

for dir in "$out/plain" "$out/interactive"; do
  "$canary" compile "$dir/cli.js" --outfile "$dir/qwen-aot"
  "$canary" build --compile --bytecode --format=esm --external @qwen-code/audio-capture \
    "$dir/cli.js" --outfile "$dir/qwen-bytecode"
done
node scripts/startup-benchmark/bun-aot.mjs --repo "$repo" \
  --bun "$bun" --canary "$canary" --bin "$out/plain" \
  --interactive "$out/interactive" --json "$out/results.json"
```

脚本在每个场景中轮转 Node、Bun 1.4.5 JIT、Bun canary JIT、bytecode 和 AOT 五组，每轮左移一位。每组预热 2 次，再测量 20 次。可先加 `--rounds 1 --warmup 0` 做 25 次冒烟检查，正式测量时换一个输出文件。热缓存按场景和分组隔离，冷缓存每次新建。交互式和无头模式分别测量按键回显与本地模型桩接到请求的时间。ACP 直接启动新 worker，分别在空工作区和 31 项资源、90 个技能的合成工作区测量 `initialize`、`session/new`、两段总耗时和初始化 RSS。

冷缓存口径补充：这 500 条样本采集于一处工具修正之前。冷启动的 Bun 分组当时把 `BUN_RUNTIME_TRANSPILER_CACHE_PATH` 设为 `0`，即完全关闭运行时 transpiler 缓存，而不是让它从空目录开始；而每个 Node 分组都持有一份全新可写的编译缓存（ACP 直连分组用 `NODE_COMPILE_CACHE`，`cli-entry.js` 分组用全新 `TMPDIR` 下的 `enableCompileCache()`）。因此 `headlessCold`、`acpColdEmpty` 与 `acpColdFixture` 中两个 JIT 分组的冷启动数据缺少 Bun 写缓存的开销；bytecode 与 AOT 分组的代码已编入可执行文件，从不使用该缓存，Node 的数据也不受影响。现在冷启动会把 Bun 指向每次运行独立的空缓存目录，复测时两个 JIT 分组的冷启动数据会计入这部分写入开销，上文「全新缓存」的描述对两种运行时都成立。

新驱动复用现有基准工具，输出 `metadata` 和 `checkpoint4Interleaved20Rounds`，包括每轮顺序、原始样本、P50/P75/P95 和失败数。预热失败立即停止，计入测量的失败会记录到 JSON 并使脚本以非零状态退出。附件保留原实验的检查点 1–3 和体积数据，这些独立检查不计入 500 次测量。

---

## 检查点 2 — 编译 `dist/cli.js` 与脱离仓库的干净安装兼容性

### 编译参数、耗时与产物体积

| 构建形态                 | 命令与参数                                                                                    | 编译耗时 | 模块数 | 产物体积 | 结果                                                   |
| ------------------------ | --------------------------------------------------------------------------------------------- | -------: | -----: | -------: | ------------------------------------------------------ |
| Bun AOT（默认）          | `bun compile dist/cli.js --outfile qwen-aot`                                                  |   52.6 s |  1,248 | 320.9 MB | 退出码 0（269 条告警）                                 |
| Bun AOT（`--trim`）      | `bun compile --trim dist/cli.js --outfile qwen-aot-trim`                                      |   60.8 s |  1,248 | 320.7 MB | 退出码 0（仅缩减 0.2 MB）                              |
| Bun JIT 可执行文件       | `bun compile --no-aot --external @qwen-code/audio-capture dist/cli.js`                        |    1.5 s |  1,193 | 294.3 MB | 退出码 0                                               |
| Bun bytecode（默认 CJS） | `bun build --compile --bytecode dist/cli.js`                                                  |    0.6 s |      — |        — | **退出码 1**：CJS 输出不支持顶层 `await`（6 处 chunk） |
| Bun bytecode（ESM）      | `bun build --compile --bytecode --format=esm --external @qwen-code/audio-capture dist/cli.js` |   18.9 s |  1,193 | 391.8 MB | 退出码 0                                               |

Bun AOT 编译期主要告警（共 269 条）：`TS100058` 动态正则（189）、`TS100150` 可选依赖未解析如 `@qwen-code/audio-capture`（24）、`TS100064` 动态 `import()`（20）、`TS100096` 动态 `createRequire`（8）、`TS100080` `Module.prototype.require` / `_resolveFilename` 钩子（8）、`TS100082` 无法静态分析的 `new Worker(...)` 路径（7）。

### 干净安装兼容性矩阵（未修改的 `d3691a9c`，仓库外独立目录）

| 检查项                                                                   | Node `v24.22.3`            | Bun canary JIT             | Bun AOT（单文件）                                                  | Bun AOT（同级复制资产）                                            | 实际观察现象与根因                                                                                                                                                                                                                |
| ------------------------------------------------------------------------ | -------------------------- | -------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--version` / `--help`                                                   | 通过                       | 通过                       | 通过                                                               | 通过                                                               | 退出码 0（`0.30.6`）                                                                                                                                                                                                              |
| `qwen -p "say hi"`                                                       | 通过                       | 通过                       | 通过（带 stderr 告警）                                             | 通过（带 stderr 告警）                                             | 输出 `OK`、退出码 0、桩服务收到请求；stderr 提示 `Ripgrep not available`                                                                                                                                                          |
| 交互式（`ink` 与 `opentui`）                                             | 通过                       | 通过                       | **失败**（退出码 1）                                               | **失败**（退出码 1）                                               | `packages/cli/src/startup/icu-check.ts`：Bun 下 `process.config.variables.icu_small` 为 `undefined`，触发 `process.execPath -e ...` 探测；在编译产物中 `process.execPath` 是 `qwen-aot` 自身，拒绝 `-e` 并误报缺少完整 ICU 数据。 |
| PTY（`run_shell_command`）                                               | 通过（`IS_TTY`）           | 通过（`IS_TTY`）           | 通过（`IS_TTY`）                                                   | 通过（`IS_TTY`）                                                   | Shell 命令在真实 PTY 中执行（`test -t 1` 输出 `IS_TTY`，退出码 0）                                                                                                                                                                |
| 内置 `rg`（`grep_search`）                                               | 通过（`rgExecCount: 2`）   | 通过（`rgExecCount: 3`）   | **失败**（`rgExecCount: 0`，退回内置 JS grep）                     | **失败**（`rgExecCount: 0`，退回内置 JS grep）                     | `packages/core/src/utils/bundlePaths.ts`：`resolveBundleDir(import.meta.url)` 返回 `/$bunfs/root`，未锚定 `path.dirname(process.execPath)`                                                                                        |
| Rust `qwen-session-scan`（40 会话 JSONL 夹具 + `qwen serve` + `strace`） | 通过（`execve: 1`，40/40） | 通过（`execve: 1`，40/40） | **失败**（`execve: 0`，静默回退 JS，`native_scanner_unavailable`） | **失败**（`execve: 0`，静默回退 JS，`native_scanner_unavailable`） | 同属 `resolveBundleDir` 根因。显式设置 `QWEN_SESSION_SCAN_BIN` 后通过（`execve: 1`、`issues: []`、40/40 与 Node 一致），证明路径修复后 Rust 扫描器可正常工作。                                                                    |
| CLI relaunch（`stream-json` + `.env`）                                   | 通过（`input_tokens: 1`）  | 通过（`input_tokens: 1`）  | **失败**（注入 `/$bunfs/root/cli.js` 参数，`input_tokens: 2`）     | **失败**                                                           | `packages/cli/src/utils/relaunch.ts` 将 `process.argv[1]`（`/$bunfs/root/cli.js`）传给 `process.execPath`，被当作位置提示词参数。                                                                                                 |
| JS Workers（`dist/chunks/` 结构）                                        | 通过                       | 通过                       | **失败**（`TS100082`）                                             | **失败**（`TS100082`）                                             | 按 `glob.ts` / `fzfWorkerHandle.ts` 构造的最小复现在 `chunks/` 中报 `Error: Cannot find module '/$bunfs/root/glob-search-worker.js'`（退出码 1）。                                                                                |

---

## 检查点 3 — Daemon 与 ACP 行为验证

复用 `scripts/benchmarks/acp-first-session/fixture.mjs`（14 个扩展、90 个技能、3,737 个资源文件、5 个 prompt hooks）。

### 1. `qwen serve --http-bridge` 守护进程与 `POST /session`

| 运行时            |  Daemon 启动 → 监听 | `POST /session`                                          | Preheat 状态 | 孤儿进程 | 实测子进程 `execve`                                                        |
| ----------------- | ------------------: | -------------------------------------------------------- | ------------ | -------: | -------------------------------------------------------------------------- |
| Node `v24.22.3`   |              308 ms | HTTP 200                                                 | `succeeded`  |        0 | `node --max-old-space-size=7726 --expose-gc dist/cli.js --acp`             |
| Bun canary JIT    |              378 ms | HTTP 200                                                 | `succeeded`  |        0 | `bun --max-old-space-size=7726 --expose-gc dist/cli.js --acp`              |
| Bun AOT（未修改） | **37 ms（-88.0%）** | **HTTP 500**（`agent channel closed during initialize`） | `failed`     |        0 | `qwen-aot --max-old-space-size=7726 --expose-gc /$bunfs/root/cli.js --acp` |

**阻塞点：** `packages/acp-bridge/src/spawnChannel.ts`（及 `acp-standby-controller.ts`）使用 `process.execPath` 拼接 `[...launch.nodeArgs, launch.cliEntry, ...launch.cliArgs]` 拉起子进程。在编译产物中把 V8/Bun 参数与 `/$bunfs/root/cli.js` 传给 `qwen-aot`，导致 ACP 子进程在 `initialize` 前退出。

### 2. 直接拉起冷 ACP worker 全生命周期（`--acp --experimental-acp`）

绕开 `spawnChannel.ts` 的参数拼接问题，在 `acp-first-session` 夹具上以 `QWEN_CODE_NO_RELAUNCH=true` 直接拉起各运行时/可执行文件的 `--acp --experimental-acp`：

- **全部 5 组均 100% 通过完整生命周期验证**：`initialize`、`session/new`、飞行中 `session/cancel`（`stopReason: "cancelled"`）、`session/load`（`ok: true`），以及关闭 stdin 后的优雅退出（`code: 0`，**0 孤儿 PID**）。
- **Standby 命中单独报告（Node daemon，同夹具 3 轮）：**
  - 冷路径 `POST /session`（`QWEN_SERVE_PREHEAT_BRIDGE=0`）：`2,466 / 2,514 / 2,552 ms`（中位数 **2,514 ms**）
  - 热 standby 命中（`preheat.status === "succeeded"`）：`160 / 178 / 198 ms`（中位数 **178 ms**）
  - **冷启动** Bun AOT ACP worker（0 次 standby 命中，20 轮 P50）：`initialize` **130.0 ms**，`spawn → session/new` **172.5 ms**，在数值上接近上面的 Node 热 standby 命中，且不依赖常驻 standby 内存。两者口径不同：`172.5 ms` 只覆盖直接拉起 worker 的过程，而 `178 ms` 是 daemon `POST /session` 的耗时（含 HTTP 与 standby 派发）；AOT 分组更是完全无法经 daemon 测量——它返回 HTTP 500（见本节第 1 部分）。因此这只是一个数值对照，不代表端到端性能等效。

---

## 检查点 4 — 20 轮交错基准测量结果

每个场景均对全部 5 组（`node`、`bun-1.4.5-jit`、`bun-canary-jit`、`bun-canary-bytecode`、`bun-canary-aot`）执行 **20 轮交错运行**，每轮左移轮换执行顺序以抵消宿主机波动。**全部场景与分组失败数均为 0/20（500/500 次运行全部成功）。**

### 交互式启动（`ink`，各分组独立热缓存，2 轮预热 + 20 轮测量）

| 分组                                       |    `ttiMs` P50 / P95 | `firstContentMs` P50 / P95 |    `rssMb` P50 / P95 | `screenChanged` | 失败数 |
| ------------------------------------------ | -------------------: | -------------------------: | -------------------: | --------------: | -----: |
| Node `v24.22.3`（`cli-entry.js`）          | 1,555.6 / 2,798.4 ms |         903.7 / 1,526.4 ms |     363.5 / 374.9 MB |            0/20 |      0 |
| Bun `1.4.5` JIT（`cli-entry.js`）          | 1,262.1 / 2,469.5 ms |         861.2 / 1,530.1 ms |     354.8 / 379.7 MB |            0/20 |      0 |
| Bun `1.5.0-canary.1` JIT（`cli-entry.js`） | 1,196.8 / 2,491.6 ms |         809.5 / 1,467.2 ms |     333.9 / 346.3 MB |            0/20 |      0 |
| Bun `1.5.0-canary.1` bytecode\*            |   664.8 / 1,556.2 ms |           214.7 / 437.7 ms |     286.3 / 307.1 MB |            4/20 |      0 |
| **Bun `1.5.0-canary.1` AOT\***             | **283.1 / 536.0 ms** |        **99.7 / 169.4 ms** | **168.3 / 170.9 MB** |        **5/20** |  **0** |

- **P95 排查：** 第 10–11 轮是幅度最大的宿主机负载突增，5 组同时受影响（Node 从 ~1,550 ms 升至 2,826 ms；AOT 从 ~280 ms 升至 532–611 ms）。第 7 轮是同一形态但幅度较小的突增——各组相对自身中位数同步上升（Node +13%、Bun 1.4.5 +49%、Bun canary JIT +27%、bytecode +42%、AOT 376 ms 即 +33%），因此更像宿主机竞争而非 AOT 独有的长尾。即便在 P95 上，Bun AOT 仍比 Node 快 **80.8%**、比 Bun canary JIT 快 **78.5%**；其余 17 轮中 Bun AOT 稳定在 274–305 ms。这里的竞争判断来自各组同轮同步抬升，数据集本身没有记录宿主机负载监控。
- **`screenChanged` 说明：** 提示框可输入后，Bun bytecode 有 4/20 次、AOT 有 5/20 次出现屏幕文字替换，Node 为 0/20。基准脚本只记录是否发生替换，无法确定原因或对用户输入的影响。

### 无头模式 `qwen -p "say hi"`（热缓存与冷缓存各 20 轮）

| 分组                          | 热缓存 `firstRequestMs` P50 / P95 | 热缓存 `totalMs` P50 / P95 | 热缓存 `peakRssMb` P50 / P95 | 冷缓存 `firstRequestMs` P50 / P95 | 冷缓存 `peakRssMb` P50 / P95 |
| ----------------------------- | --------------------------------: | -------------------------: | ---------------------------: | --------------------------------: | ---------------------------: |
| Node `v24.22.3`               |                  616.6 / 808.6 ms |       1,357.3 / 1,757.4 ms |             257.8 / 278.7 MB |                  925.7 / 992.4 ms |             258.4 / 280.1 MB |
| Bun `1.4.5` JIT               |                  568.9 / 955.7 ms |       1,144.9 / 1,679.0 ms |             460.4 / 510.7 MB |              1,229.7 / 1,297.6 ms |             458.6 / 510.5 MB |
| Bun `1.5.0-canary.1` JIT      |                  526.9 / 707.5 ms |       1,082.4 / 1,448.9 ms |             374.4 / 493.7 MB |              1,101.3 / 1,175.7 ms |             409.7 / 485.7 MB |
| Bun `1.5.0-canary.1` bytecode |                  188.9 / 257.9 ms |           616.0 / 970.4 ms |             363.4 / 439.7 MB |                  186.2 / 195.7 ms |             358.9 / 442.3 MB |
| **Bun `1.5.0-canary.1` AOT**  |               **74.5 / 127.6 ms** |       **354.6 / 574.7 ms** |         **212.8 / 253.2 MB** |                **75.9 / 86.1 ms** |         **206.7 / 252.1 MB** |

注：通过 `scripts/cli-entry.js` 运行 Bun JIT 会再拉起一个 `bun --expose-gc dist/cli.js` 子进程（两个 Bun 进程），因此其进程树 `peakRssMb`（374–460 MB）明显高于 Node 的单进程 `cli-entry.js` 路径（258 MB）和 Bun AOT 单可执行文件（207–213 MB）。

### 冷 ACP worker 启动（每次全新缓存，0 次 standby 命中，各 20 轮）

| 分组                                             | 空工作区 `initialize` P50 / P95 | 空工作区 `initRssMb` P50 | 夹具 `initialize` P50 / P95 | 夹具 `session/new` P50 | 夹具总耗时 P50 / P95 | 夹具 `initRssMb` P50 / P95 |
| ------------------------------------------------ | ------------------------------: | -----------------------: | --------------------------: | ---------------------: | -------------------: | -------------------------: |
| Node `v24.22.3`（`--expose-gc cli.js`）          |            1,185.6 / 1,231.4 ms |                 227.1 MB |        1,239.7 / 1,258.8 ms |                92.3 ms | 1,333.8 / 1,379.4 ms |           239.2 / 260.1 MB |
| Bun `1.4.5` JIT（`--expose-gc cli.js`）          |            1,643.8 / 1,732.9 ms |                 211.9 MB |        1,672.4 / 1,748.0 ms |               103.1 ms | 1,777.7 / 1,851.8 ms |           224.2 / 225.2 MB |
| Bun `1.5.0-canary.1` JIT（`--expose-gc cli.js`） |            1,500.6 / 1,590.8 ms |                 201.1 MB |        1,518.0 / 1,585.1 ms |               102.5 ms | 1,622.6 / 1,693.9 ms |           211.2 / 215.8 MB |
| Bun `1.5.0-canary.1` bytecode                    |                268.3 / 288.9 ms |                 177.9 MB |            314.6 / 324.7 ms |                79.4 ms |     397.5 / 411.0 ms |           197.1 / 198.1 MB |
| **Bun `1.5.0-canary.1` AOT**                     |            **121.9 / 137.0 ms** |             **112.7 MB** |        **130.0 / 137.9 ms** |            **39.6 ms** | **172.5 / 181.1 ms** |       **118.0 / 118.4 MB** |

表中「夹具总耗时」即 `totalToSessionNewMs`。采集这批样本时它的口径是 spawn → `session/new` 响应，因此还包含两次请求之间遍历 `/proc` 并采样 RSS 的时间，而 `initialize` 与 `session/new` 两列各自都不含这段。用表中已发布的 P50 相减可界定该区间：Node 1.8 ms、Bun 1.4.5 JIT 2.2 ms、Bun canary JIT 2.1 ms、bytecode 3.5 ms、AOT 2.9 ms，约占各自总耗时的 0.1%–1.7%；由于是中位数相减，这只界定量级，不等于逐样本差值的中位数。工具现在输出 `initializeMs + sessionNewMs`，因此复测得到的总耗时会低出这一段。

### Bytecode 与 AOT 收益拆解

对比 `bun-canary-jit` → `bun-canary-bytecode` → `bun-canary-aot`，可以界定「在拿到 AOT 机器码之前已经能拿到多少收益」，但**无法**把收益单独归因于源码解析。编译分组同时带来 3 项已观测到的构建层差异：

1. **进程形态。** JIT 各组启动 `scripts/cli-entry.js`，它会再派生一个子进程（`bun --expose-gc dist/cli.js`）；`qwen-bytecode` 与 `qwen-aot` 是单个独立可执行文件，因此差值里含「少一次进程派生」及其 RSS。
2. **构建配置。** 两个编译分组来自不同命令——`bun build --compile --bytecode --format=esm --external @qwen-code/audio-capture`（1,193 个模块）与 `bun compile`（1,248 个模块），且两者都不像 JIT 各组那样直接解释原始 `dist/` 目录，所以打包差异混进了差值。
3. **交互式 ICU 绕过。** 交互式 bytecode 与 AOT 分组启用了实验专用的 `icuSmallNeedsProbe` 绕过（检查点 2），JIT 各组没有。

按 P50 计算的「Bun JIT → AOT 总延迟降幅」拆分：

| 场景                                 | JIT → bytecode → AOT       | Bytecode 占比 | AOT 占剩余部分 |
| ------------------------------------ | -------------------------- | ------------: | -------------: |
| 交互式 TTI（热缓存）                 | 1,196.8 → 664.8 → 283.1 ms |         58.2% |          57.4% |
| `-p` 首请求（热缓存）                | 526.9 → 188.9 → 74.5 ms    |         74.7% |          60.6% |
| `-p` 首请求（冷缓存）                | 1,101.3 → 186.2 → 75.9 ms  |         89.3% |          59.2% |
| 冷 ACP `initialize`（空工作区）      | 1,500.6 → 268.3 → 121.9 ms |         89.4% |          54.6% |
| 冷 ACP `initialize`（夹具）          | 1,518.0 → 314.6 → 130.0 ms |         86.7% |          58.7% |
| 冷 ACP spawn → `session/new`（夹具） | 1,622.6 → 397.5 → 172.5 ms |         84.5% |          56.6% |

考虑上述 3 项差异，Bytecode 占比（**58.2%–89.4%**）只能当作「跳过源码解析最多能解释多少」的上界，不是纯解析口径的测量；AOT 在此基础上又削减了各场景剩余耗时的 **55%–61%**。

- **内存：** Bytecode 仅比 Bun JIT 减少 7%–14% 的就绪 RSS（交互式 `rssMb`、ACP `initRssMb`），且单文件膨胀至 391.8 MB；而 AOT 因移除了 JIT 编译器、字节码缓存与运行时 profiling 数据，使就绪 RSS 相对 Bun JIT 降低 **44%–50%**（相对 Node 降低 **50%–54%**）。

---

## 检查点 5 — 决策与后续计划

**决策：先修复 5 个兼容阻塞项，并使用 Bun 稳定版验证独立 CLI，再提供可选的 AOT 预览包。**

后续步骤（保持 npm 安装链路与默认 Node.js 运行时不变）：

1. **独立可执行文件兼容性修复（预览前置门槛）：**
   - 在 `packages/cli/src/startup/icu-check.ts` 中为自带完整 ICU 的 Bun 运行时跳过 Node `small-icu` 子进程探测。
   - 更新 `packages/core/src/utils/bundlePaths.ts`，在独立编译产物（`Bun.isStandaloneExecutable`）下以 `path.dirname(process.execPath)` 锚定配套资产（`vendor/`、`bundled/`、`locales/`、`opentui-assets/`、`web-shell/`）。
   - 让 `packages/acp-bridge/src/spawnChannel.ts`、`packages/cli/src/serve/acp-standby-controller.ts` 与 `packages/cli/src/utils/relaunch.ts` 在 `process.execPath` 为编译产物时省略 Node/Bun 解释器参数及 `argv[1]`（`/$bunfs/...`）。
   - 显式处理编译产物中的 JS Worker（`glob-search-worker.js`、`fzfWorker.js`、`mod-worker.js`），采用静态入口或 `--aot-allow-code-from-disk`。
2. **上游版本固定与跨平台验证（检查点 5 剩余项）：**
   - 固定 Bun 稳定版，使用 `bun compile` 重跑兼容性和性能检查，发布流水线不依赖 canary。
   - 在 **macOS arm64** 上重复 20 轮配对测量，验证干净安装 / 升级 / 回滚，并将 profile-guided 布局优化（`--aot-record-order` / `--aot-order`）与普通 AOT 分开评估。
   - 评估 **+139 MB（+48.4%）** 的安装体积增量（426.0 MB vs 287.0 MB）对于 opt-in 独立构建是否可接受。
