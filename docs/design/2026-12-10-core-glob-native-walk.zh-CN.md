# Core `GlobTool` 原生 Ripgrep 文件遍历快路径

[English](2026-12-10-core-glob-native-walk.md) | [简体中文](2026-12-10-core-glob-native-walk.zh-CN.md)

- **状态：** 已实现
- **日期：** 2026-12-10
- **关联工单：** [#19829](https://github.com/QwenLM/qwen-code/issues/19829)
- **关联模块：** `packages/core/src/tools/glob.ts`、`packages/core/src/tools/glob-native.ts`、`packages/core/src/tools/glob-search.ts`、`packages/core/src/services/fileDiscoveryService.ts`、`packages/core/src/utils/ripgrepUtils.ts`

## 问题陈述

目前 `RipGrepTool`（`grep_search`）已经默认将文件遍历卸载给项目内置的 Rust `ripgrep` 二进制，但 core `GlobTool` 仍通过纯 JavaScript 的 `globStream` 遍历仓库，并在遍历回调中同步调用 `FileDiscoveryService` 计算 `.gitignore` / `.qwenignore` 规则：

- **中大型仓库延迟高：** 在 `qwen-code` 仓库（约 21,743 个未忽略文件，暖页缓存，Linux x64）上，`GlobTool` 执行全仓递归模式（`**/*.ts`、`**/*session*`、`**/*.nonexistent`）的中位耗时高达 **1,197–1,304 ms**。
- **阻塞共享 ACP daemon 进程的主线程事件循环：** 常规 CLI 与 ACP daemon 中的 `GlobTool` 未设置 `executionTimeoutMs`，`globStream` 与 `GitIgnoreParser` 直接在主线程运行。一次全仓查询即可造成 **185–532 ms** 中位最大事件循环卡顿，拖慢同进程其他并发会话及 `context`/`tasks`/`stats`/`sources` 等控制面接口。
- **按目录缓存忽略解析器的堆内存增长：** 遍历剪枝期间，`GitIgnoreParser` 为每个访问到的目录链构建并缓存一份编译后的 `ignore` 实例，在大型未跟踪目录树上易引发无界堆膨胀（与 `#12151` 相关）。
- **早停销毁流时的未捕获异常隐患：** 当 `globStream`（`minipass`）命中 `MAX_GLOB_COLLECTED_ENTRIES` 立即调用 `stream.destroy()` 时，若未挂载 `error` 监听器，在途遍历回调写入可能触发未捕获的 `ERR_STREAM_DESTROYED` 错误。

## 目标

1. 复用项目已随包分发的 Rust `ripgrep` 二进制（`rg --files`）为默认 core `GlobTool` 引入原生文件遍历与 `.gitignore` 剪枝快路径，将全仓查询延迟降低 **~15x–30x**，并将主线程事件循环最大卡顿从数百毫秒降至个位数毫秒级。
2. 在列举的形态上保持与 `glob@14`（`globStream`）及 `FileDiscoveryService` 的行为一致：匹配语法（`nocase`、`dot`、花括号展开、字面特殊字符转义、前导 `#`/`!`）、`.gitignore`（根锚定规则、嵌套 `.gitignore`、否定反排除、`.git/info/exclude`、非 git 目录、外部搜索目录）、`.qwenignore` / 自定义忽略文件、`mtimeMs` 排序、`AbortSignal` 取消，以及 `MAX_GLOB_COLLECTED_ENTRIES` 的边界与 `hitLimit` 标志。一致性仅限这些形态，不声称对任意输入逐位等价；已声明的分歧列在「约束与风险」中。
3. 当 `tools.useRipgrep` 关闭、`rg` 不可用或运行时异常，以及命中 `rg --files` 无法精确覆盖的边缘场景时，透明回退到现有 JavaScript `globStream`（或 Worker 隔离）实现。

## 非目标

- 引入新的跨平台预编译二进制，或在 `qwen-session-scan` 中新增 glob 子命令（`qwen-session-scan` 为零依赖纯标准库 Rust 工具，且目前未提供 `win32` 与 `x64-darwin` 预编译二进制）。
- 在本次切片中加速带 `containmentRoot` / `executionTimeoutMs` 的 Managed Session 路径（原因见下方「约束与风险」）。
- 修改 `GlobTool` 参数 Schema、输出文案、`sortFileEntries` 最近修改优先排序规则或 daemon HTTP 侧的 `WorkspaceFileSystem.glob`。

## 方案设计

### 1. 复用现有 Ripgrep 解析与健康检查基础设施

从 `packages/core/src/utils/ripgrepUtils.ts` 导出已有的内部辅助符号 `RipgrepSelection`、`resolveHealthyRipgrep`、`isRipgrepThreadEagain` 与 `withSingleRipgrepThread`。`GlobTool` 同时遵循 `config.getUseRipgrep()`（为 `false` 时直接走 JS）与 `config.getUseBuiltinRipgrep()`，直接继承 PATH 与内置二进制选择、进程级健康探测缓存、可执行位自愈以及单线程 EAGAIN 重试改写逻辑，不重复维护二进制管理代码。

### 2. 原生 `rg --files` 遍历 + 流式 `Minimatch` 匹配（`packages/core/src/tools/glob-native.ts`）

方案不向 `rg` 传递 `--iglob`——因为 `ripgrep` 的正向 `--iglob` 属于 override，优先级高于文件级 `.gitignore`（会导致文件级忽略项泄漏，若回退到 JS `GitIgnoreParser` 逐条复核则会重新引入 136–1000 ms 主线程阻塞与 `#12151` 堆膨胀），且与 `glob@14` 在 extglob、数值区间和转义规则上存在语法差异。本方案将职责清晰拆分：

1. **模式准入与编译（`prepareNativeGlobPattern`）**：
   - 复用与 `glob-search.ts` 一致的字面路径存在性转义逻辑（`fs.lstatSync` 检查 + `escape()`）；若字面目标本身或其上级目录段是符号链接，则回退到 JS。
   - 在 `Minimatch` 的 `optimizationLevel: 2` 折叠 `foo/../bar` 或 `./sub` 之前，先拒绝包含字面 `.` / `..` 段的原始模式。
   - 使用与 `glob@14` 完全一致的选项（`braceExpandMax: 10_000`、`dot: true`、`nocase: true`、`nocomment: true`、`nonegate: true`、`optimizationLevel: 2`、`platform`）单次编译 `Minimatch` 实例。
   - 拒绝 `matcher.globSet` 或 `matcher.set` 中任何展开后以绝对根开头（`/`、Windows 盘符，或 `win32` 上的 UNC / 驱动器相对反斜杠根，同时继续允许 `glob 14.0.9+` 产出的前导反斜杠转义字面量如 `\#note\[1\].txt`）或包含 `.`/`..` 段（包括 `[.][.]`、`\.\.`、`{.,..}`）的模式。
   - 当 `matcher.set` 中所有行均不含 `GLOBSTAR`（`**`）时，自动推导严格大小写无关安全的 `--max-depth`（如 `*.json` → `--max-depth 1`、`sub/*.md` → `--max-depth 2`），限制 `rg` 遍历深度。
   - 检查模式前导字面目录段（如 `peek/*.ts`）是否存在符号链接；若为符号链接则回退到 JS，保留 `glob@14` 对字面目录前缀软链的进入语义。

2. **精确对齐 `.gitignore` 与 `.qwenignore`（`buildNativeWalkPlan`）**：
   - **外部 `searchDir`**（位于 `projectRoot` 之外）：传 `--no-ignore`，既不应用 `projectRoot` 的规则也不应用 `searchDir` 自身的 `.gitignore`。
   - **`projectRoot` 内的子目录 `searchDir`**：沿 `projectRoot` 到 `searchDir` 的短祖先链检查是否存在符号链接（回退 JS）以及是否命中 `fileService.shouldIgnoreFile(rel + '/', fileFilteringOptions)`（若任一祖先或 `searchDir` 本身已被忽略，直接短路返回空，规避 `rg` 对显式 CLI 目标目录豁免 `.gitignore` 的行为）。随后以 `cwd = projectRoot`、`targetArg = relSearchDir` 启动 `rg`。
   - **`projectRoot` 内的 `respectGitIgnore`**：
     - 关闭或 `findGitRoot(projectRoot) === null`：传 `--no-ignore`（与 `FileDiscoveryService` 在非 git 目录不启用 `GitIgnoreParser` 保持一致）。
     - `gitRoot === projectRoot`：传 `--no-ignore-global --no-ignore-dot --glob=!.git --glob=!.git/**` 且不传 `--no-ignore-parent`；`rg` 会天然止步于 `projectRoot/.git`，在子目录搜索时正确加载 `projectRoot/.gitignore`、`.git/info/exclude` 和嵌套 `.gitignore`，同时隔离外层目录。
     - `projectRoot` 位于外层 git 仓库子目录中（`gitRoot !== projectRoot`）：当 `searchDir === projectRoot` 时传 `--no-ignore-parent --no-ignore-global --no-ignore-dot --no-require-git --glob=!.git --glob=!.git/**`；若 `searchDir` 还是更深子目录，则回退到 JS。
   - **`projectRoot` 内的 `respectQwenIgnore`**：先核对 `fileService.getProjectRoot()` 与 `projectRoot` 一致（若注入服务绑定到不同根目录则回退 JS），再读取 `fileService.getQwenIgnorePatterns()`。非空时按 `fileService.getQwenIgnoreFilePaths()` 返回的实际配置路径将存在的根级忽略文件通过 `--ignore-file` 传给 `rg` 以在原生层剪枝被忽略子树（避免注入了 `.cursorignore` 等自定义忽略文件的服务在 `fileFilteringOptions` 未显式传 `customIgnoreFiles` 时误读默认 `.agentignore`），并对匹配到的条目执行 `fileService.shouldQwenIgnoreFile(relFromProjectRoot)` 校验，确保即使 `.gitignore` 或其他自定义忽略文件中包含 `!` 否定规则，仍严格保持按文件取 OR 的语义。

3. **流式收集、早停、弹性重试与有界并发 `lstat`**：
   - 在独立子进程中启动 `rg --files --hidden --null --no-messages --path-separator / --threads 4 ... -- <targetArg>`，完全脱离 Node.js 主线程，并以净化环境（按大小写无关移除全部 `RIPGREP_CONFIG_PATH` 变体并置为 `""`）防止用户级 `ripgrep` 配置文件注入 `--follow`、`--no-ignore` 等参数覆盖遍历计划。
   - 按 `\0` 分隔流式消费 stdout，用已编译的 `Minimatch` 匹配，并在写入每个命中前检查 `entryLimit`（保证恰好 `N` 条与 `N + 1` 条的 `hitLimit` 边界完全精确）。超过上限即销毁 stdio 并发送 `SIGKILL` 立即停止。
   - 将退出码 `0`、`1`（空目录/无匹配）以及 stderr 为空的 `2`（`--no-messages` 静默跳过的不可读子目录）视为正常完成；遇线程创建 `EAGAIN`（`os error 11`）时以 `--threads 1` 重试一次；其余非取消错误回退到 JS。
   - 收到 `AbortSignal` 时立即以 `SIGKILL` 终止 `rg` 并直接拒绝 `signal.reason`，绝不吞掉取消信号去跑 JS 回退。
   - 仅对最终收集到的命中条目（最多 `MAX_GLOB_COLLECTED_ENTRIES = 1000`）以并发度 `32` 执行 `fs.promises.lstat` 获取 `mtimeMs` 供 `sortFileEntries` 排序。

### 3. `GlobTool` 分派与 JS 回退加固

- 在 `packages/core/src/tools/glob.ts` 中，`GlobToolInvocation.globInDirectory` 仅在 `executionTimeoutMs === undefined` 且 `config.getUseRipgrep?.() ?? true` 时优先调用 `searchGlobDirectoryNative`，返回 `null` 时回退 `searchGlobDirectory`。
- 将 `glob-native.ts` 与 `glob-search.ts` 保持解耦，使 `glob-search-worker.js` 打包体积零增长，并确保 `worker_threads` 内绝不派生可能因 `worker.terminate()` 成为孤儿的 `rg` 子进程。
- 在 `packages/core/src/tools/glob-search.ts` 中，命中 `hitLimit` 调用 `stream.destroy?.()` 前先挂载空 `'error'` 监听器，消除 JS 回退路径上 `minipass` 可能抛出的未捕获 `ERR_STREAM_DESTROYED` 错误。

## 设计决策与权衡

| 决策项                                    | 选型                                                        | 理由                                                                                                                                                                                                                                                                                   |
| ----------------------------------------- | ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 原生遍历引擎                              | 内置/系统 Rust `ripgrep`（`rg --files`）                    | 已覆盖全部 5 个支持平台（Linux/macOS `x64/arm64` 与 Windows `x64`）并有现成健康检查与降级机制，无新增跨平台二进制维护负担。                                                                                                                                                            |
| 模式匹配分层                              | `rg --files`（不传 `--iglob`）+ 流式 `Minimatch`            | `rg` 的正向 `--iglob` 会覆盖文件级 `.gitignore`（需回退 JS `GitIgnoreParser` 复核，重新引入 136–1000 ms 主线程阻塞与 `#12151` 缓存膨胀）且语法与 `minimatch` 存在差异。将 `.gitignore` 留给 Rust、glob 匹配留给编译一次的 `Minimatch` 可同时获得精确语义与 ~2–12 ms 的低事件循环延迟。 |
| 遍历范围优化                              | 基于 `matcher.set` 计算 `--max-depth`，不做字面目录前缀收窄 | `--max-depth` 在 POSIX/APFS/NTFS 上 100% 大小写无关安全；基于 `readdir` 的大小写不敏感前缀收窄在大小写敏感文件系统上存在 Unicode/大小写折叠边界风险，且收益有限（子目录全仓遍历已仅约 40 ms）。                                                                                        |
| `containmentRoot` 与 `executionTimeoutMs` | 回退到 JS `globStream` / `glob-search-worker`               | `containmentRoot` 需按根内名称列出外指软链（如 `session/peek`、venv `bin/python`）、支持经内指软链向上攀爬后的逻辑路径重锚定，且需保持 `glob-search-worker.test.ts` 与 `managed-context-worker.test.ts` 所钉住的 Worker 强杀隔离语义。                                                 |

## 约束与风险

- **非 `containmentRoot` 通配遍历中的符号链接条目：** 与 `RipGrepTool`（`grep_search`）及 `packages/harness` `glob` 行为一致，不带 `--follow` 的 `rg --files` 既不进入符号链接目录，也不会在通配遍历中输出符号链接条目本身。字面符号链接（如 `pattern = 'link.ts'`）、符号链接搜索根目录以及字面符号链接目录前缀（如 `pattern = 'peek/*.ts'`）会被检测并自动回退到 JS `globStream`。
- **Managed Sessions（`containmentRoot` + `executionTimeoutMs`）：** 维持现有 `glob-search-worker` + JS `globStream` 路径，以保留外指软链可见性与 Worker 强隔离契约。后续若 `#19608` 阶段二的常驻原生助手提供“列出软链但不跟随目录软链”的遍历操作，可平滑扩展覆盖该路径。
- **根级单层模式（`*.json`）：** 相比进程内 JS 多出约 7 ms 的子进程启动固定开销（约 11.6 ms vs 约 4.7 ms），但绝对耗时很低且主线程阻塞更小（1.4 ms vs 2.5 ms）。
- **忽略文件中的否定字符类（已声明分歧）：** 对 `[!a]x.ts`、`[^a]x.ts` 这类 `.gitignore` 规则，`rg` 与 `git` 按否定字符类解释，而 `GitIgnoreParser` 使用的 `ignore@7` 把 `[!a]` 读成包含 `!` 和 `a` 的字符类，语义正好相反。原生路径跟随 git——配 `[!a]x.ts` 时保留 `ax.ts`、丢弃 `bx.ts`/`cx.ts`，JS 参考实现则相反。对齐 `GitIgnoreParser` 会改变全仓既有行为，超出本次范围；已用测试把原生臂钉在 git 语义上并记录 JS 侧差异。本仓库已跟踪的忽略文件中没有使用否定字符类。
- **命中上限时的子集一致性：** 当匹配数超过 `MAX_GLOB_COLLECTED_ENTRIES` 时，两臂返回的子集都不确定（`rg` 并行 worker；JS 遍历本身也不稳定）。一致性契约覆盖收集条数、`hitLimit` 标志与截断提示，不覆盖跨臂或跨轮的相同子集。
- **非 UTF-8 路径按条目跳过：** 遍历中遇到非合法 UTF-8 字节文件名时，严格 `TextDecoder('utf-8', { fatal: true })` 解码失败并仅跳过该条目，而不再中止整次 ripgrep 遍历回退至 JS。无法解码的条目被跳过，合法的同名 `U+FFFD` 路径（若存在）则保留且只计一次；这样可避免大目录树中单个遗留非法字节文件名把整次查询踢回单线程 JS 遍历。**与 JS `globStream` 的已声明分歧：** 当同一目录同时存在字面量 `U+FFFD.ts` 与原始字节 `FF 2E 74 73`（`\xff.ts`）的不可解码文件名时，JS 有损解码会把两者映射到同一合法磁盘路径，因而可能返回重复条目（且在 `entryLimit=1` 时置 `hitLimit=true`）；原生路径则跳过不可解码条目，合法匹配只保留且计一次，并用 `entryLimit=1` 回归用例钉住这对文件名。

## 验证计划与验收标准

1. **单元测试（`packages/core/src/tools/glob-native.test.ts`、`glob.test.ts`、`glob-search-worker.test.ts`、`glob-dependency-security.test.ts`、`ripgrepUtils.test.ts`）**：
   - 模式准入单测覆盖 `maxDepth`、`#`/`!` 字面匹配以及越界、点相对、绝对路径、Windows 盘符/UNC 与超限展开的全部拒绝条件。
   - 覆盖精确 `entryLimit` 边界（`N` vs `N + 1`）、大小写不敏感目录/文件名匹配、`mtimeMs` 排序、`\0` 分隔特殊文件名（空格、换行、`[]`、`()`）、空目录、不可读子目录（`0o000`）、被忽略子目录短路、`.git/info/exclude`、嵌套 `.gitignore` 反排除、外层仓库边界隔离、`.ignore`/`.rgignore` 排除、非 git 目录、`.qwenignore` 含否定规则的 OR 语义、软链/边界回退、`rg` 不可用与运行失败回退、`EAGAIN` 单线程重试、确定性流中 `AbortSignal` 取消，以及多规则夹具上与 `searchGlobDirectory` 的 A/B 一致性。
   - 所有既有 `GlobTool` 与 Worker 隔离测试无弱化全绿。
2. **`qwen-code` 全仓集合一致性核对**：
   - 跨 6 个典型模式（`**/*.ts`、`**/*.tsx`、`**/*session*`、`packages/core/src/**/*.ts`、`*.json`、`**/*.nonexistent`）验证 `searchGlobDirectoryNative` 与 JS `searchGlobDirectory` 的排序路径集合完全一致。
3. **进程隔离交替顺序 A/B 基准测试**：
   - 在独立进程中交替顺序执行每臂 5 次暖机查询，采集端到端中位耗时与 `monitorEventLoopDelay` 最大主线程延迟。
4. **构建、打包、静态检查与 CLI 关联回归**：
   - 执行 `npm run build`、`npm run typecheck`、`npm run bundle`、lint/format 检查、`packages/cli` 的 `managed-context-worker.test.ts` 以及 `scripts/tests/ts-file-size-ratchet.test.js`。

## 实测结果（Linux x64 `qwen-code` 本地基准）

在 Linux x64（Node.js v26.12.1）上基于 `qwen-code` 工作树实测（约 21,743 个未忽略文件，暖页缓存，内置 `ripgrep 15.0.0`，两臂在独立进程中交替顺序各跑 5 次暖机查询取中位数；`GlobTool` 计时使用默认 `entryLimit = 1000`，全仓集合对拍使用 `entryLimit = 50_000`）：

| 模式                        | 运行顺序     | JS `globStream` 中位耗时 | JS 主线程最大卡顿 | Native `rg` 中位耗时 | Native 主线程最大卡顿 | 加速比 | 主线程卡顿降幅 |    全仓结果集对拍     |
| --------------------------- | ------------ | -----------------------: | ----------------: | -------------------: | --------------------: | -----: | -------------: | :-------------------: |
| `**/*.ts`                   | `js->native` |               1,304.3 ms |          532.2 ms |              40.1 ms |                1.7 ms |  32.5x |         313.1x | 11,822 / 11,822 EXACT |
| `**/*session*`              | `native->js` |               1,252.0 ms |          372.5 ms |              62.8 ms |               12.6 ms |  19.9x |          29.6x |  1,571 / 1,571 EXACT  |
| `**/*.nonexistent`          | `js->native` |               1,196.7 ms |          185.5 ms |              68.3 ms |                5.2 ms |  17.5x |          35.7x |      0 / 0 EXACT      |
| `packages/core/src/**/*.ts` | `native->js` |                 240.4 ms |          130.4 ms |              54.8 ms |                7.3 ms |   4.4x |          17.9x |  2,264 / 2,264 EXACT  |
| `*.json`                    | `js->native` |                   4.7 ms |            2.5 ms |              11.6 ms |                1.4 ms |   0.4x |           1.8x |      4 / 4 EXACT      |
| `**/*.tsx`                  | —            |                        — |                 — |                    — |                     — |      — |              — |  1,869 / 1,869 EXACT  |

## 真实环境验证（2026-12-10，合并 `main` 之后）

在 Linux x64 上对合并后的树跑了两套独立的真实环境夹具，均不使用 mock 文件系统、mock ripgrep 或桩化的工具注册表。

### 1. 已打包 CLI 端到端（`dist/cli.js`）

用真实 `git init` 的夹具仓库（87 个匹配的 `.ts` 文件加若干被忽略文件，根 `.gitignore` 含 `build/**` 与 `!build/keep.ts`、一个 `.qwenignore`、以及嵌套的 `sub/.gitignore`），由**已打包的 CLI 二进制**以 headless 模式（`--approval-mode yolo -o json`）执行搜索。只有模型被脚本化——通过仓库自带的 `integration-tests/fake-openai-server.ts` 发出一次 `glob` 工具调用；工具结果从后续模型请求体中读回，因此断言观察的是真实工具输出，而非夹具侧的重构结果。`PATH` 上的 `rg` shim 记录每次调用并转发给内置二进制，配合 `tools.useBuiltinRipgrep: false` 选中它。

| 断言                                           | 结果         |
| ---------------------------------------------- | ------------ |
| 原生臂 CLI 退出码 0                            | PASS         |
| JS 臂（`tools.useRipgrep: false`）CLI 退出码 0 | PASS         |
| 原生臂确实派生了 `rg --files`                  | PASS（1 次） |
| JS 臂从未派生 `rg --files`                     | PASS（0 次） |
| 原生文件集合等于预期的 87 文件集合             | PASS         |
| JS 文件集合等于预期的 87 文件集合              | PASS         |
| 原生与 JS 文件集合完全一致                     | PASS         |

记录到的原生 argv：`--files --hidden --null --no-messages --path-separator / --threads 4 --no-ignore-global --no-ignore-dot --glob=!.git --glob=!.git/** --ignore-file <root>/.qwenignore -- .`

### 2. 共享进程内的控制面延迟（issue 的核心主张）

用真实 `127.0.0.1` socket 上的真实 HTTP 服务器模拟 daemon 控制面，同时在同一进程内对 `qwen-code` 执行四次全仓 `**/*.ts` 的 `GlobTool` 调用，真实 HTTP 客户端每 10 ms 轮询一次。两臂各自独立进程，避免被销毁的 JS `globStream` 干扰另一臂。本轮是在机器有并发负载时测得，绝对数值高于上面的安静基准；两臂面对同一台宿主。

| 指标             | JS `globStream` | 原生 `rg` |  改善 |
| ---------------- | --------------: | --------: | ----: |
| 控制面 p50       |        640.2 ms |    2.5 ms |  256x |
| 控制面 p95 / max |      2,013.7 ms |   42.3 ms | 47.6x |
| 事件循环最大阻塞 |      1,629.5 ms |   38.7 ms | 42.1x |
| 事件循环 p99     |      1,629.5 ms |   19.9 ms | 81.9x |
| 收集条数         |           1,000 |     1,000 |  一致 |

### 3. 本轮之后的守卫钉住情况

五条此前未被钉住的守卫现在各有隔离夹具，且每条都恰好被自己的具名用例击杀（每行 1 failed / 117 passed），并以一个刻意非法的 `rg` 参数作为正对照（20 failed）：

| 守卫                                      | 见证用例                                                                          |
| ----------------------------------------- | --------------------------------------------------------------------------------- |
| `--glob=!.git` / `!.git/**`（git 根分支） | `never lists .git internals on the git-root branch`                               |
| `--no-ignore-global`                      | `ignores the host global git excludes file`                                       |
| 非 git 分支的 `--no-ignore`               | `does not apply .ignore in a non-git directory`                                   |
| 外部搜索目录的 `--no-ignore`              | `does not apply an external search directory own gitignore`                       |
| `--max-depth`（遍历范围优化）             | `bounds the ripgrep walk for fixed-depth patterns and leaves globstars unbounded` |

销毁路径的 `error` 监听器仍未被钉住：它防的是 170 次早停与压力运行都无法复现的竞态，因此不存在确定性夹具。

### 4. 忽略规则优先级对抗扫描

十个对抗格交叉了 `.gitignore` 否定规则与目录级 `.qwenignore` / `.agentignore` 规则、被 qwen 忽略目录内更深层 `.gitignore` 的反排除、搜索根本身被 qwen 忽略、结尾斜杠模式、裸 `**` 以及 `entryLimit = 0`。十格的原生与 JS 集合全部一致（0 分歧）。

## 第 4 轮 —— 非 UTF-8 路径处理（2026-12-10）

第二轮对抗扫描（17 个新格）发现一处真实分歧：当文件名字节不是合法 UTF-8 时，原生臂报出被 U+FFFD 污染、磁盘上并不存在的路径，而 JS 遍历会省略该条目。

**修复。** 遍历改为消费原始字节、按 NUL 分隔切分，并用 `new TextDecoder('utf-8', { fatal: true })` 逐条解码。解码失败即判定本次遍历不可用并返回 `null`，由调用方对整个查询回退到 JS 实现。`fatal` 使「文件名本身合法地包含 U+FFFD」与「非法字节序列」可区分，两种形态各有回归用例。初版在 close 处理里写了两处 `invalidUtf8` 判断，第一处是冗余的（第二处已同时覆盖流式与末尾 flush 两条路径），故删除——现在禁用仅存的那条守卫的变异会被击杀。（后续修订：整查询回退已收窄为按条目跳过，见上方「约束与风险」。）

**修复后的验证。** core 7 个文件 199/199；此前五条守卫变异与非法参数正对照仍全部击杀（基线 121/121）；两条新的 UTF-8 变异均由其具名用例击杀；17 个对抗格全部一致（返回 `null` 计为一致，因为调用方随后交付 JS 结果；命中收集上限时只有条数与 `hitLimit` 属于契约）。

在重新打包的产物上复跑真实环境夹具：

| 夹具              | 结果                                                                                                              |
| ----------------- | ----------------------------------------------------------------------------------------------------------------- |
| 已打包 CLI 端到端 | 9/9 断言 PASS                                                                                                     |
| 共享进程控制面    | 5/5 断言 PASS —— p50 365.1 → 3.1 ms，p95/max 1,120.4 → 49.6 ms，事件循环最大阻塞 964.7 → 19.8 ms，两臂均 1,000 条 |

## 第 6 轮 —— 维护者评审修复与加固（2026-12-10）

合入最新 `origin/main`（`a213bbfbdd1`，零冲突）后，一次性闭合 `c90258d4` 上全部 6 条维护者行内评审意见以及验证报告 `I1`：

1. **macOS APFS 夹具可移植性（P1）：** 将磁盘非 UTF-8 文件名夹具门控扩展到 `darwin`（APFS 在写入阶段即报 `EILSEQ`），并新增 APFS 安全的 POSIX 子进程夹具直接输出原始 `0xff 0xfe` 字节流，使 macOS 同样覆盖生产 `TextDecoder({ fatal: true })` 回退逻辑。
2. **环境 `RIPGREP_CONFIG_PATH` 隔离（P2）：** 启动 `rg` 前按大小写无关剥离全部 `RIPGREP_CONFIG_PATH` 变体并置空 `RIPGREP_CONFIG_PATH=""`，阻断用户级配置（`--follow`、`--no-ignore` 等）覆盖遍历计划；补齐单测及含敌意配置的已打包 CLI 端到端验证。
3. **复用 `withSingleRipgrepThread`（P3）：** 从 `ripgrepUtils.ts` 导出参数化的 `withSingleRipgrepThread(args, expectedThreads = '4')`，删除 `glob-native.ts` 中的重复实现。
4. **清理不可达的可选调用守卫（P3）：** 直接调用 `fileService.getProjectRoot()` 与 `fileService.getQwenIgnoreFilePaths()`，删除不可达的 `?.()` / `??` 兜底及未使用的 `getQwenIgnoreFileNames` 导入。
5. **前向兼容 `glob 14.0.9+` 前导转义（P3）：** 将 `prepareNativeGlobPattern` 的前导反斜杠拒绝收窄为 `win32` 非转义根路径（`/^\\(?:$|[^#*?!()[\]{}@+])/`），全平台放行 `\#note\[1\].txt` 等前导元字符转义，同时在 `win32` 上继续拒绝 UNC 与驱动器相对根路径（`\\server\share\*.ts`、`\Windows\*.ini`、`\`）。
6. **钉住 `glob-search.ts` 早停销毁 `error` 监听器（P3，闭合 verify F2-R）：** 在 `glob.test.ts` 新增基于 `EventEmitter` 的桩流回归测试，在 `destroy()` 时触发 `ERR_STREAM_DESTROYED`。
7. **明确非 UTF-8 整查询回退范围（verify I1）：** 在「约束与风险」及 PR 正文中写明，遍历目录树任意位置遇到非合法 UTF-8 路径均会触发整查询回退至 JS（即便该文件不匹配当前模式）。（后续修订：整查询回退已收窄为按条目跳过，见上方「约束与风险」。）

**合并树验证：** core 8 个套件 **298/298**（`glob.test.ts` 79、`glob-native.test.ts` 46、`glob-search-worker.test.ts` 7、`glob-dependency-security.test.ts` 3、`ripGrep.test.ts` 95、`fileDiscoveryService.test.ts` 15、`ripgrepUtils.test.ts` 49、`ripgrepUtils.real.test.ts` 4）；6/6 新变异见证全部击杀（含 `RIPGREP_CONFIG_PATH=""`、`WINDOWS_ROOT_BACKSLASH_RE` 正反双向、`withSingleRipgrepThread`、`glob-search.ts` 销毁 `error` 监听器，以及有损解码被 Linux 磁盘用例与 APFS 安全子进程用例同时击杀）；第 6 轮 32/32 对抗检查全过；`packages/cli` `managed-context-worker.test.ts` **816 passed / 1 skipped**；全量 `npm run build`、`npm run bundle`、`npm run typecheck`、`oxlint`、`eslint`、`prettier` 全部干净。

合并后重新打包产物上的真实环境夹具结果：

| 夹具                                              | 结果                                                                                                                |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| 已打包 CLI 端到端（含敌意 `RIPGREP_CONFIG_PATH`） | 11/11 断言 PASS（87/87 精确一致，`--no-ignore` / `--follow` 零泄露）                                                |
| 共享进程控制面                                    | 5/5 断言 PASS —— p50 687.3 → 2.6 ms，p95/max 1,807.5 → 91.8 ms，事件循环最大阻塞 1,284.5 → 90.8 ms，两臂均 1,000 条 |
