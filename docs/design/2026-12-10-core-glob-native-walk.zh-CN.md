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
2. 保持与 `glob@14`（`globStream`）及 `FileDiscoveryService` 的精确行为一致：包括匹配语法（`nocase`、`dot`、花括号展开、字面特殊字符转义、前导 `#`/`!`）、`.gitignore`（根锚定规则、嵌套 `.gitignore`、否定反排除、`.git/info/exclude`、非 git 目录、外部搜索目录）、`.qwenignore` / 自定义忽略文件、`mtimeMs` 排序、`AbortSignal` 取消和 `MAX_GLOB_COLLECTED_ENTRIES` 截断。
3. 当 `tools.useRipgrep` 关闭、`rg` 不可用或运行时异常，以及命中 `rg --files` 无法精确覆盖的边缘场景时，透明回退到现有 JavaScript `globStream`（或 Worker 隔离）实现。

## 非目标

- 引入新的跨平台预编译二进制，或在 `qwen-session-scan` 中新增 glob 子命令（`qwen-session-scan` 为零依赖纯标准库 Rust 工具，且目前未提供 `win32` 与 `x64-darwin` 预编译二进制）。
- 在本次切片中加速带 `containmentRoot` / `executionTimeoutMs` 的 Managed Session 路径（原因见下方「约束与风险」）。
- 修改 `GlobTool` 参数 Schema、输出文案、`sortFileEntries` 最近修改优先排序规则或 daemon HTTP 侧的 `WorkspaceFileSystem.glob`。

## 方案设计

### 1. 复用现有 Ripgrep 解析与健康检查基础设施

从 `packages/core/src/utils/ripgrepUtils.ts` 导出已有的内部辅助符号 `RipgrepSelection`、`resolveHealthyRipgrep` 与 `isRipgrepThreadEagain`。`GlobTool` 同时遵循 `config.getUseRipgrep()`（为 `false` 时直接走 JS）与 `config.getUseBuiltinRipgrep()`，直接继承 PATH 与内置二进制选择、进程级健康探测缓存及可执行位自愈能力，不重复维护二进制查找逻辑。

### 2. 原生 `rg --files` 遍历 + 流式 `Minimatch` 匹配（`packages/core/src/tools/glob-native.ts`）

方案不向 `rg` 传递 `--iglob`——因为 `ripgrep` 的正向 `--iglob` 属于 override，优先级高于文件级 `.gitignore`（会导致文件级忽略项泄漏，若回退到 JS `GitIgnoreParser` 逐条复核则会重新引入 136–1000 ms 主线程阻塞与 `#12151` 堆膨胀），且与 `glob@14` 在 extglob、数值区间和转义规则上存在语法差异。本方案将职责清晰拆分：

1. **模式准入与编译（`prepareNativeGlobPattern`）**：
   - 复用与 `glob-search.ts` 一致的字面路径存在性转义逻辑（`fs.lstatSync` 检查 + `escape()`）；若字面目标本身或其上级目录段是符号链接，则回退到 JS。
   - 在 `Minimatch` 的 `optimizationLevel: 2` 折叠 `foo/../bar` 或 `./sub` 之前，先拒绝包含字面 `.` / `..` 段的原始模式。
   - 使用与 `glob@14` 完全一致的选项（`braceExpandMax: 10_000`、`dot: true`、`nocase: true`、`nocomment: true`、`nonegate: true`、`optimizationLevel: 2`、`platform`）单次编译 `Minimatch` 实例。
   - 拒绝 `matcher.globSet` 或 `matcher.set` 中任何展开后以绝对根开头（`/`、`\`、Windows 盘符、UNC 前缀）或包含 `.`/`..` 段（包括 `[.][.]`、`\.\.`、`{.,..}`）的模式。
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
   - 在独立子进程中启动 `rg --files --hidden --null --no-messages --path-separator / --threads 4 ... -- <targetArg>`，完全脱离 Node.js 主线程。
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
