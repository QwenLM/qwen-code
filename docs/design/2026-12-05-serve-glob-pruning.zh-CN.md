# `WorkspaceFileSystem.glob` 遍历期忽略剪枝与有界并发解析

[English](2026-12-05-serve-glob-pruning.md) | [简体中文](2026-12-05-serve-glob-pruning.zh-CN.md)

- **状态：** 已实现
- **日期：** 2026-12-05
- **关联路由 / 模块：** `GET /workspaces/:workspace/glob`、`packages/cli/src/serve/fs/workspace-file-system.ts`

## 背景与问题

对本机 `qwen-code` 仓库上的 `qwen serve` 做性能剖析发现，即便在空闲宿主机上，`WorkspaceFileSystem.glob()` 单次调用也要耗时 **10–12 秒**（在 daemon 并发负载下更是超过 20 秒超时）：

- `globAsync(pattern, { dot: true, ignore: ['**/node_modules/**', '**/.git/**'] })` 在遍历阶段只剪枝 `node_modules` 与 `.git`，对 `.gitignore` 忽略的其他大型子树（如 `.qwen/worktrees/`、`dist/`、`coverage/`、`target/`）仍全量深入遍历。
- 在 `qwen-code` 仓库上，`globAsync('**/*.ts')` 枚举出 **727,665 条原始路径**（其中 714,045 条位于 `.qwen/worktrees/`、约 6,100 条位于 `packages/*/dist/`），而真正未被忽略的工作区文件仅约 7,090 个。
- `globAsync` 返回后，后处理循环对命中逐条**串行**执行 `await fsp.realpath(absolute)` 与 `await fsp.lstat(canonical)`，最后才经 `this.ignoreVerdict()` 丢弃忽略项。

## 目标

1. 将含忽略 worktree/构建产物子树的大仓 `WorkspaceFileSystem.glob()` 延迟从 **~10–12 秒压降至 ~100–400 ms**，显著降低无效磁盘 I/O 与事件循环争抢。
2. 在全部被遍历路径上保持行为、安全与审计不变量，并明确界定遍历期整树剪枝的取舍边界：
   - 对反向 `.gitignore` 放行规则（`*\n!src/\n!src/keep.ts`、`*\n!*/\n!*.ts`、`dist/*\n!dist/keep.ts`）、固定前缀 `node_modules`/`.git` 模式（含 macOS/Windows 大小写不敏感匹配）以及目录软链前缀查询（`alias/*.ts`，其中 `alias -> src` 且规则忽略 `/alias/*.ts`）保持结果集等价。
   - 对遍历实际访问到的每一条目完整保留符号链接越界校验、多工作区规范目标忽略检查以及 `symlink_escape` / `permission_denied` 审计事件；位于被剪枝忽略子树**内部**的条目（与原有对 `node_modules/` 与 `.git/` 的取舍一致）默认不再深入、解析、返回或审计（`includeIgnored: true` 时关闭工作区剪枝）。
   - 完整保留 `includeIgnored: true`、子目录 `opts.cwd`、`maxResults` 有序前缀截断、`seenCanonicals` 去重与 `generationGuard?.assertOpen()` 检查点。

## 非目标

- 不变更 REST 路由协议，也不引入新的外部原生二进制。
- 不修改 `WorkspaceFileSystem.list()` 或 `readText()` 的忽略语义。
- 在 `includeIgnored: false` 时不深入审计或返回嵌套在被剪枝忽略目录**内部**的符号链接。

## 技术方案

### 1. 完备的遍历期 `IgnoreLike` 剪枝（`buildGlobWalkIgnore`）

将静态字符串数组 `['**/node_modules/**', '**/.git/**']` 替换为按 `searchRoot` 构造的 `glob@14` `IgnoreLike` 适配器（`ignored` + `childrenIgnored`）：

- **复用 `glob` 原生 `Ignore` 匹配器执行内置排除（与既有行为一致，即使 `includeIgnored: true` 也生效）**：在工作区忽略与软链守卫之前，直接将 `['**/node_modules/**', '**/.git/**']` 委托给 `new GlobIgnore(BUILTIN_GLOB_IGNORES, { platform: process.platform, nocase: process.platform === 'darwin' || process.platform === 'win32' })`，从而完整覆盖固定前缀模式（`node_modules/demo/*.js`、`.git/hooks/*`）与 macOS/Windows 大小写变体（`NODE_MODULES/demo.js`）；`searchRoot.cwd` 本身永不剪枝。
- **当 `includeIgnored` 为 `false` 时**：
  - **符号链接、软链祖先与 `DT_UNKNOWN` 安全守卫**：在内置 `node_modules`/`.git` 判定之后，两个回调遇到 `p.isSymbolicLink()`、未知 dirent 类型（如 XFS/NFS 返回 `DT_UNKNOWN` 时 `p.isFile()` 与 `p.isDirectory()` 均为 `false`），或 `p.parent` 到 `searchRoot.cwd` 之间存在软链祖先时均立即返回 `false`。由于 `glob@14` 对固定前缀（如 `alias/*.ts`）会跳过父目录 `readdir` 并将 `alias` 标为 `isUnknown()`，`hasVerifiedPhysicalAncestors` 对每个未知祖先目录做一次带 `Map` 缓存的 `lstatSync`：遇到软链前缀（`alias -> src`）不剪枝，确保目标按真实路径 `src/index.ts` 评估；遇到物理固定前缀（`packages/core/**/*.ts`）仍正常剪枝其下的 `packages/core/dist/`。由此确保被访问的软链与软链前缀下的文件全部进入权威后处理 `fsp.realpath`、越界审计与规范工作区忽略判定。
  - **目录下降剪枝（`childrenIgnored`）**：对已验明物理非软链的目录，计算带尾斜杠的 POSIX 工作区相对路径（`<rel>/`），返回 `dirFilter(withSlash) || fileFilter(withSlash)`。对两个过滤器**同时带尾斜杠**检测是保证反向放行规则正确性的关键：在 `*\n!src/\n!src/foo.ts` 与 `*\n!*/\n!*.ts` 下，不带尾斜杠调用 `fileFilter('src')` 会返回 `true` 导致误剪 `src/foo.ts`，而带尾斜杠调用 `fileFilter('src/')` 返回 `false` 可正确深入目录。
  - **条目剪枝（`ignored`）**：对已验明物理非软链的文件/目录，若 `shouldIgnore(full, searchRoot.workspace.path, searchRoot.workspace.ignore, kind).ignored` 为 `true` 则直接跳过，避免对被遍历目录内被忽略文件（如 `*.log` 下的 `src/debug.log`）执行冗余 `realpath`/`lstat`。
- 遍历后的 `fsp.realpath` + `isWithinRoot` + `fsp.lstat` + `this.ignoreVerdict` 仍作为权威防线，防御 TOCTOU 符号链接替换。

### 2. 有序有界并发后处理解析

将串行 `for (const hit of matches)` 改为批量大小 `Math.min(GLOB_RESOLVE_CONCURRENCY, max - out.length, matches.length - matchIdx)` 的有序并发批次（`GLOB_RESOLVE_CONCURRENCY = 32`）：

- 每批通过 `Promise.all` 并发执行 `realpath`/`lstat`，再按原始 `matches` 顺序逐项提交判定，并在每批前后检查 `generationGuard?.assertOpen()`。
- 批大小受 `max - out.length` 约束，绝不越过 `maxResults` 投机解析或过度计数 `escapedCount` / `permissionErrorCount` / `transientErrorCount`，对访问到的条目与串行版本完全观测等价。

## 设计决策与权衡

| 决策项                  | 选定方案                                                                        | 理由                                                                                                                                                                               |
| ----------------------- | ------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 遍历期剪枝机制          | `glob@14` `IgnoreLike`（`childrenIgnored` + `ignored`）                         | 直接复用现有 `glob@14` 依赖，零新增依赖与原生二进制维护成本；内置 `node_modules`/`.git` 复用 `glob` 原生 `Ignore` 匹配器以保持固定前缀与平台大小写语义一致。                       |
| 目录下降谓词            | `dirFilter(withSlash) \|\| fileFilter(withSlash)`                               | 覆盖全部反向放行规则（`*\n!src/\n!src/foo.ts`、`*\n!*/\n!*.ts`、`dist/*\n!dist/keep.ts`）零误剪，同时有效剪枝 `.qwen/worktrees/`、`dist/`、`coverage/` 与带点目录（`my.assets`）。 |
| 符号链接与 `DT_UNKNOWN` | 遍历期不剪枝（始终排除的 `node_modules`/`.git` 与已被剪枝忽略子树内部条目除外） | 保持被访问的跨工作区软链、软链目录前缀（`alias/*.ts`）、被访问条目的 `symlink_escape` 审计与 `DT_UNKNOWN` 文件系统兼容性。                                                         |
| 并发批上限              | `Math.min(32, max - out.length)`                                                | 充分并发 libuv I/O，同时保证不越过 `maxResults` 产生多余审计计数。                                                                                                                 |

## 约束与风险

- **整树剪枝取舍（审计与子树内软链可见性）**：当 `includeIgnored` 为 `false` 时，遍历期刻意不进入被忽略目录（`dist/`、`coverage/`、`.qwen/worktrees/` 等），与原有对 `node_modules/`、`.git/` 的行为取舍一致。因此：（1）位于被剪枝目录内部的逃逸软链或不可读子目录不会被访问，也不再产生 `symlink_escape` / `permission_denied` 审计事件；（2）位于被剪枝目录内部、仅靠自身别名扩展名命中的工作区内软链（如 `dist/alias.ts -> visible.data` 在 `**/*.ts` 下）不再返回，需 `includeIgnored: true` 才会访问。
- **嵌套 `.gitignore`**：保持与现有 `WorkspaceFileSystem` 一致（使用工厂启动时 `loadIgnoreRules` 加载的工作区级规则快照），不改变规则发现语义。
- **`dist/**`规则写法**：在`ignore@5`中`dist/\*\*`均不匹配`'dist/'`，`childrenIgnored`会保守深入`dist/`（返回集合完全正确，但遍历提速适用于裸写 `dist`与尾斜杠`dist/`）。
- **TOCTOU 防护**：每条返回路径仍经后处理 `fsp.realpath` + `isWithinRoot` + `fsp.lstat` + `ignoreVerdict` 权威复核，遍历与解析之间被调包为软链仍会被拦截并审计。

## 验证计划与验收标准

1. **单元测试（`packages/cli/src/serve/fs/workspace-file-system.test.ts`）**：
   - 既有 202 条用例零回归通过。
   - 新增回归用例钉住：被忽略子树内（尾斜杠 `dist/`、`.qwen/worktrees/` 与裸带点 `my.assets`）零 `fsp.realpath` 调用且不下降、被遍历目录内被忽略文件（`*.log` 下 `src/debug.log` 配 `glob('**/*')`）零 `fsp.realpath` 调用、忽略目录下 `0o000` 不可读子目录不进入（受 `arePermissionBitsEnforced()` 保护）、反向 `.gitignore` 规则（`*\n!src/\n!src/keep.ts`、`*\n!*/\n!*.ts`、`dist/*\n!dist/keep.ts`）、内置 `node_modules`/`.git` 固定前缀（`node_modules/demo/*.js`、`.git/hooks/*`）与 `darwin` 大小写不敏感（`NODE_MODULES/demo.js`）排除、软链目录前缀（`alias/*.ts` 与 `alias/sub/*.ts` 配 `/alias/*.ts`）、匹配裸/文件规则的被访问软链（工作区内目标返回、工作区外目标触发 `symlink_escape` 审计）、被剪枝子树内软链取舍（`dist/alias.ts -> visible.data` 默认跳过、`includeIgnored: true` 返回）、`includeIgnored: true` 返回忽略目录内容、子目录 `opts.cwd` 根锚定规则生效，以及跨 >32 命中保持精确有序前缀（`slice(0, 40)`）且不越界解析。
2. **真实仓库集合等价与性能基准**：
   - 与未剪枝基线逐项比对排序后返回集合：`**/*.tsx`（1,187）、`**/*session*.ts`（407）、`packages/core/**/*.ts`（2,134）全部 100% 集合相等，并记录 `qwen-code` 实测提速。
3. **本地隔离真实 `qwen serve` HTTP E2E**：
   - 通过真实本地回环 HTTP 调用 `GET /workspaces/:ws/glob`，覆盖忽略子树、反向 `.gitignore`、工作区内/外软链、`includeIgnored` 与 `maxResults`。

## 实测验证结果（Linux x64 本机 `qwen-code` 基准）

在空闲 Linux x64（Node.js v26.12.1）上针对 `/home/shaojin.wensj/git/qwen-code`（含 `.qwen/worktrees/` 与 `packages/*/dist/`）实测：

| 查询                                           | 优化前（`origin/main`） | 优化后（遍历剪枝 + 并发批次） | 提速倍数 |    集合一致性     |
| ---------------------------------------------- | ----------------------: | ----------------------------: | -------: | :---------------: |
| `glob('**/*.ts', { maxResults: 2000 })`        |              9,997.0 ms |                      394.2 ms |    25.4x |    `len=2000`     |
| `glob('**/*.tsx', { maxResults: 2000 })`       |             11,735.7 ms |                      149.7 ms |    78.4x | 1,187/1,187 EXACT |
| `glob('**/*session*.ts', { maxResults: 500 })` |              9,896.0 ms |                       92.4 ms |   107.1x |   407/407 EXACT   |
| `glob('packages/core/**/*.ts')`                |                       — |                             — |        — | 2,134/2,134 EXACT |
