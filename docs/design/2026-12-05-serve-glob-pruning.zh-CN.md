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
2. 保持 **100% 行为、安全与审计等价**：
   - 对反向 `.gitignore` 放行规则（`*\n!src/\n!src/keep.ts`、`*\n!*/\n!*.ts`、`dist/*\n!dist/keep.ts`）结果集完全等价。
   - 完整保留符号链接越界校验、多工作区规范目标忽略检查以及 `symlink_escape` / `permission_denied` 审计事件。
   - 完整保留 `includeIgnored: true`、子目录 `opts.cwd`、`maxResults` 截断、`seenCanonicals` 去重与 `generationGuard?.assertOpen()` 检查点。

## 非目标

- 不变更 REST 路由协议，也不引入新的外部原生二进制。
- 不修改 `WorkspaceFileSystem.list()` 或 `readText()` 的忽略语义。

## 技术方案

### 1. 完备的遍历期 `IgnoreLike` 剪枝（`buildGlobWalkIgnore`）

将静态字符串数组 `['**/node_modules/**', '**/.git/**']` 替换为按 `searchRoot` 构造的 `glob@14` `IgnoreLike` 适配器（`ignored` + `childrenIgnored`）：

- **始终剪枝（与既有行为一致，即使 `includeIgnored: true` 也生效）**：严格位于 `searchRoot.cwd` 之下、名称为 `node_modules` 或 `.git` 的条目；`searchRoot.cwd` 本身永不剪枝。
- **当 `includeIgnored` 为 `false` 时**：
  - **符号链接与 `DT_UNKNOWN` 安全守卫**：两个回调遇到 `p.isSymbolicLink()` 或未知 dirent 类型（如 XFS/NFS 返回 `DT_UNKNOWN` 时 `p.isFile()` 与 `p.isDirectory()` 均为 `false`）立即返回 `false`；由于 `glob` 默认以 `follow: false` 运行，遍历不会穿过软链父目录。由此确保字面名命中忽略规则的符号链接仍能进入权威的后处理 `fsp.realpath`、越界审计与规范工作区忽略判定。
  - **目录下降剪枝（`childrenIgnored`）**：对物理非符号链接目录，计算带尾斜杠的 POSIX 工作区相对路径（`<rel>/`），返回 `dirFilter(withSlash) || fileFilter(withSlash)`。对两个过滤器**同时带尾斜杠**检测是保证反向放行规则正确性的关键：在 `*\n!src/\n!src/foo.ts` 与 `*\n!*/\n!*.ts` 下，不带尾斜杠调用 `fileFilter('src')` 会返回 `true` 导致误剪 `src/foo.ts`，而带尾斜杠调用 `fileFilter('src/')` 返回 `false` 可正确深入目录。
  - **条目剪枝（`ignored`）**：对物理非符号链接的文件/目录，若 `shouldIgnore(full, searchRoot.workspace.path, searchRoot.workspace.ignore, kind).ignored` 为 `true` 则直接跳过，避免对根目录等处的大量忽略文件执行冗余 `realpath`/`lstat`。
- 遍历后的 `fsp.realpath` + `isWithinRoot` + `fsp.lstat` + `this.ignoreVerdict` 仍作为权威防线，防御 TOCTOU 符号链接替换。

### 2. 有序有界并发后处理解析

将串行 `for (const hit of matches)` 改为批量大小 `Math.min(GLOB_RESOLVE_CONCURRENCY, max - out.length, matches.length - matchIdx)` 的有序并发批次（`GLOB_RESOLVE_CONCURRENCY = 32`）：

- 每批通过 `Promise.all` 并发执行 `realpath`/`lstat`，再按原始 `matches` 顺序逐项提交判定，并在每批前后检查 `generationGuard?.assertOpen()`。
- 批大小受 `max - out.length` 约束，绝不越过 `maxResults` 投机解析或过度计数 `escapedCount` / `permissionErrorCount` / `transientErrorCount`，与串行版本完全观测等价。

## 设计决策与权衡

| 决策项                  | 选定方案                                                | 理由                                                                                                                                                                               |
| ----------------------- | ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 遍历期剪枝机制          | `glob@14` `IgnoreLike`（`childrenIgnored` + `ignored`） | 直接复用现有 `glob@14` 依赖，零新增依赖与原生二进制维护成本。                                                                                                                      |
| 目录下降谓词            | `dirFilter(withSlash) \|\| fileFilter(withSlash)`       | 覆盖全部反向放行规则（`*\n!src/\n!src/foo.ts`、`*\n!*/\n!*.ts`、`dist/*\n!dist/keep.ts`）零误剪，同时有效剪枝 `.qwen/worktrees/`、`dist/`、`coverage/` 与带点目录（`my.assets`）。 |
| 符号链接与 `DT_UNKNOWN` | 遍历期永不剪枝                                          | 保持跨工作区软链、`symlink_escape` 审计与 `DT_UNKNOWN` 文件系统兼容性。                                                                                                            |
| 并发批上限              | `Math.min(32, max - out.length)`                        | 充分并发 libuv I/O，同时保证不越过 `maxResults` 产生多余审计计数。                                                                                                                 |

## 约束与风险

- **嵌套 `.gitignore`**：保持与现有 `WorkspaceFileSystem` 一致（使用工厂启动时 `loadIgnoreRules` 加载的工作区级规则快照），不改变规则发现语义。
- **TOCTOU 防护**：每条返回路径仍经后处理 `fsp.realpath` + `isWithinRoot` + `fsp.lstat` + `ignoreVerdict` 权威复核，遍历与解析之间被调包为软链仍会被拦截并审计。

## 验证计划与验收标准

1. **单元测试（`packages/cli/src/serve/fs/workspace-file-system.test.ts`）**：
   - 既有 202 条用例零回归通过。
   - 新增回归用例钉住：被忽略子树内 0 次 `fsp.realpath` 调用（且不进入忽略目录下的 `0o000` 子目录）、反向 `.gitignore` 规则（`*\n!src/\n!src/keep.ts`、`*\n!*/\n!*.ts`、`dist/*\n!dist/keep.ts`）、匹配忽略名的符号链接（工作区内目标正常返回、工作区外目标触发 `symlink_escape` 审计）、`includeIgnored: true` 正常返回忽略目录内文件、子目录 `opts.cwd` 根锚定规则生效，以及跨 >32 命中分批截断 `maxResults` 不越界审计。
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
