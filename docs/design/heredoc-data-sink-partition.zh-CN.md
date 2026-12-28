# 正面证据数据槽 Heredoc 分区器与全命令 WASM 记忆化

[English](heredoc-data-sink-partition.md) | [简体中文](heredoc-data-sink-partition.zh-CN.md)

- **状态：** 已实现（PR #18869，修复 Issue #18857）
- **日期：** 2026-12-06
- **涉及模块：**
  - `packages/core/src/permissions/heredoc-partition.ts`
  - `packages/core/src/permissions/permission-manager.ts`
  - `packages/core/src/utils/shell-utils.ts`

---

## 1. 问题描述

当 `run_shell_command` 收到包含大型 heredoc 的多行复合 Bash 命令（例如通过 `cat <<'EOF' > probe.mjs` 写入 18–75 KB 脚本）时，`PermissionManager.evaluateCompoundCommand()` 此前会经由 `splitCommandForRules()` 按换行把原始文本拆成大量片段，并把每一行当作独立子命令逐个评估。

只要命令中任意一行触发了 `changesDirectory`（包括 JavaScript heredoc 正文里的字面字符串 `cd /work/repo`，或 heredoc 之前真实的外层 `cd`），`evaluateCompoundCommand()` 就会为每个未决子命令调用一次 `resolveDefaultPermission(fullCommand)`——也就是对**整条**数十 KB 命令反复运行 tree-sitter-bash WASM 解析器。在限制性规则下，针对含 `cd` 的 300 行 heredoc，基线（`origin/main`）会执行 **301 次全命令 AST 解析、耗时 329,527 ms**（约 5.5 分钟），将 ACP 工作线程卡死直至被强杀。

该问题由两类叠加缺陷引起：

1. **重复全命令 WASM 解析**：在 `evaluateCompoundCommand()` 中，只要 `changesDirectory` 为真或某片段已得出 `'ask'`，后续未决片段仍会重复触发整命令 AST 解析。
2. **惰性 heredoc 正文误触发 allow 规则**：把纯数据槽 heredoc（`cat <<'EOF' > file`）的每一行正文都当成可执行 shell 片段，导致无关规则（如 `Bash(import *)`）命中 JavaScript 正文行，同时将其余正文行留为未决，成倍放大逐段 AST 解析次数。

---

## 2. 设计目标与范围边界

### 目标

- 将 `evaluateCompoundCommand()` 中的全命令 WASM 解析次数限制为每次命令评估**最多 1 次**（覆盖所有复合命令，包括执行型 heredoc 与非 heredoc），并在 `mostRestrictive === 'ask'` 后短路后续 AST 解析，同时继续执行逐段 `deny` 检查。
- 将**经严格正面证据确认的带引号定界符数据槽 heredoc**（向非设备槽写入字面文本的 `cat`/`tee`）拆分为外层命令与惰性正文，使 `evaluate()` 仅解析极短的外层头部，而限制性规则（`deny` / `ask`）仍覆盖外层命令与 heredoc 正文。
- 保证相对 `origin/main` **零放宽回归**：所有非分区命令保持在保守基线拆分器上逐字节一致，已分区数据槽 heredoc 在无工具级 allow 规则时强制兜底为 `'ask'`。
- 用双指针扫描使 `trimBashSpaces()` 保持严格 $O(\text{前导} + \text{尾随})$ 复杂度，避免 heredoc 内定宽表格触发二次方正则回溯。

### 明确非目标（范围之外）

- **执行型 heredoc 的正文内部与外层 `cd` 传播**（`bash <<'EOF'`、`pushd`、`command cd`、包装器 `bash -c 'cd a; bash'`、执行型正文中的算术 `<<`、`flock -c` / `script -c` 启动器、未加引号正文 `$(...)` 命中 `Bash(...)` 模式）。早期手写的执行型 heredoc Bash 词法器被证实不收敛且超出仓库 TS 文件行数棘轮；执行型 heredoc 有意留在保守基线路径上与 `origin/main` 精确平价，仅通过 WASM 记忆化界定解析开销。
- **`shellAstParser.ts` 中 L3 的 AST 只读判定开销与重定向嵌套缺陷**：本改动不修改该文件。`shellAstParser.ts:1071` 会把嵌套在 `heredoc_redirect` 下的重定向误判为只读（L3 返回 `'allow'`），本设计在 L4 通过 `hasRelevantRules()` 与分区地板防御该问题；195 KB 定宽表格在未修改的 L3 `shellAstParser.ts` 上两臂仍各耗时约 120 s。

---

## 3. 架构与安全不变量

### 3.1 正面证据文法（`heredoc-partition.ts`）

`partitionDataSinkHeredocs(command, toolName, baseCwd)` **仅在**正面证据证明命令中每个 heredoc 均为纯字面数据槽时才返回 `DataSinkHeredocPartition`（`{ outerCommands, outerWithoutBodies, bodies }`）。遇到任何未识别语法即返回 `null`，立即回退至基线拆分器。

#### 接受文法

- **工具与 shell 门控**：`toolName === 'run_shell_command'`、`getShellConfiguration().shell === 'bash'`、命令同时包含 `'<<'` 与 `'\n'`，且**不含任何** `'\r'` 字符（Bash 将 `\r` 视为普通词字符而非行尾）。
- **外层行扫描器（`scanOuterLine`）**：
  - 仅在未加引号的 `&&`、`||` 与单个 `;` 处分段（拒绝 `;;`、管道 `|` / `|&`、后台 `&`，以及同一行中 heredoc 起始符之后的任何分隔符）。
  - 在单引号或双引号内部均拒绝 `'\\'`（避免 `splitCompoundCommand` 的双遍 `'escape-everywhere'` 与外层扫描分段不一致），在双引号内额外拒绝 `'$'` 与 ``'`'``。
  - 在引号外部拒绝 `UNQUOTED_DISALLOWED_CHARS` 中的所有字符：``\ $ ` ( ) { } * ? [ ] ! # ~``。
  - 仅接受标准文件描述符复制（`>&1`、`>&2`、`>&-`、`<&0`、`<&1`、`<&2`、`<&-`）、覆盖重定向 `>|`（拒绝畸形 `&>|`、`>>|`、`<>|`）以及 `&>` / `&>>`。
  - 每行至多接受**一个**带引号定界符的 heredoc 起始符：`<<'DELIM'`、`<<"DELIM"`、`<<-'DELIM'`、`<<-"DELIM"`，其中 `DELIM` 须满足 `DELIMITER_RE = /^[A-Za-z0-9_.-]+$/`，其后必须紧接行尾或 `' \t<>;&|'` 之一。
- **闭合定界符**：
  - 顺序扫描后续行，直到某行等于 `delim`（仅当使用 `<<-` 时剥离前导 `'\t'`）。未闭合的 heredoc 返回 `null`。
  - `outerWithoutBodies` 同时保留起始行与闭合定界符行，使 `extractShellOperationsAcrossCommand` 看到完整的 heredoc 结构。
- **精确命令白名单**：
  - `PURE_DATA_SINK_COMMANDS`：`'cat'`、`'/bin/cat'`、`'/usr/bin/cat'`、`'tee'`、`'/usr/bin/tee'`、`'/bin/tee'`。
  - `SAFE_PRECEDING_COMMANDS`：`cd`（仅裸 `'cd'`）以及 `mkdir`、`echo`、`printf`、`true`、`false`、`pwd`、`test`、`[`、`grep`、`rg`、`ls`、`stat`、`touch`、`dirname`、`basename` 的精确名及 `/bin` / `/usr/bin` 绝对路径。
  - 命令词不得带引号（`!parts.cmdQuoted`），且命令头之前不得出现前置重定向。
- **跟踪 cwd 与 `/dev` / `/proc` 围栏**：
  - `trackedCwds` 从 `path.posix.normalize(baseCwd || '/')` 起步并跨行传递。
  - 前置 `cd` 仅接受可选 `-L` 与 `--`，拒绝 `-P`、未知标志、裸 `cd`、`cd -`、波浪号目标与多参数 `cd`。每个 `cd` 对当前所有已跟踪 cwd 解析目标；一旦 `trackedCwds.size > MAX_TRACKED_CWDS`（`8`），立即退出分区（返回 `null`），将扫描成本限制为每段 $O(1)$。
  - 在大小写折叠平台（`process.platform === 'win32' || process.platform === 'darwin'`）上，`normalizeDevicePath()` 在 `path.posix.normalize` 后转小写再做围栏比较。
  - `isDevOrProcPath()` 拒绝任何等于或位于 `/dev`、`/proc` 之下的已跟踪 cwd。
  - `isRestrictedSinkPath()` 拒绝所有解析到 `/dev` 或 `/proc` 之下的重定向目标或参数，**仅豁免** `/dev/null`——统一围栏 `/dev/fd/*`、`/dev/stdin`、`/dev/stdout`、`/dev/stderr`、`/dev/tcp/*`、`/dev/udp/*`、`/dev/tty`、`/dev/console`、`/dev/pts/*` 与 `/proc/*`。
  - heredoc 之后的非 heredoc 尾随行保留在 `outerCommands` 与 `outerWithoutBodies` 中（若不安全则置 `allPrecedingSafe = false`，阻止同一命令中后续再出现 heredoc）。

#### 退出分区清单（一律返回 `null`）

| 类别                                       | 示例                                                                                               |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------- |
| 非 bash / 非 shell / 单行                  | PowerShell、`cmd`、非 `run_shell_command`、无 `<<` 或无 `\n`                                       |
| 任意 `\r`                                  | CRLF、混排 LF/CRLF、裸 CR                                                                          |
| 执行型 / 非槽命令                          | `bash <<'EOF'`、`sh <<'EOF'`、`python3 <<'EOF'`、`/tmp/evil/cat`、`./cat`、`'cat'`                 |
| 未引号 / 多 heredoc / here-string / 未闭合 | `<<EOF`、`<<'A' <<'B'`、`<<<'x'`、缺少闭合定界符                                                   |
| 展开、转义、通配、注释、管道、后台         | `$(...)`、`` `...` ``、`$VAR`、`\*`、`{}`、`[]`、`#`、`~`、`\|`、`&`、`\|&`、子 shell `(...)`      |
| 设备与 proc 围栏                           | `cd /dev`、`cd /proc`、`/dev/*`（除 `/dev/null`）或 `/proc/*` 目标、非标准 FD 复制（`>&3`、`>&0`） |
| 不安全前置命令或 cwd 超限                  | `python3 -c 'x' && cat <<'EOF'`、`cd -P`、`cd -`、超过 8 个跟踪 cwd                                |

---

### 3.2 `PermissionManager` 集成（`permission-manager.ts`）

1. **有界分区缓存**：
   - 2 条目 FIFO `heredocPartitionCache`，键为 `${shell}\0${toolName}\0${os.homedir()}\0${envHome}\0${cwdForPartition}\0${cwdForOps}\0${command}`。
   - 仅缓存非 null 分区结果，避免单行子命令递归把父 heredoc 条目驱逐出缓存。
   - 虚拟操作提取使用 `cwdForOps = pathCtx?.cwd ?? process.cwd()`（与 `evaluateSingle` 对齐）；分区使用 `cwdForPartition = pathCtx?.cwd ?? cwd ?? this.config.getCwd?.() ?? process.cwd()`。
2. **外层与正文评估**：
   - `getOuterVirtualOps()` 对 `extractShellOperationsAcrossCommand(entry.command)` 与 `extractShellOperationsAcrossCommand(outerWithoutBodies)` 取去重并集，防止正文内伪定界符导致跨行虚拟操作丢失。
   - `evaluate()` 仅对极短的 `partition.outerCommands` 跑 `Bash(...)` allow 规则与 AST 默认检查，随后运行 `evaluateHeredocBodiesRestrictive()`——仅针对 `getBodySegments()` 与 `getBodyVirtualOps()` 评估 `deny` 与 `ask` 规则（永不对正文匹配 `allow` 规则）。
   - `getBodySegments()` 在 `splitCompoundCommand()` 上做 BFS 不动点展开（应对嵌套算术与双遍转义的非幂等性），上限为 `MAX_BODY_SPLIT_DEPTH = 16`。
3. **截断 fail-safe 与残余边界**：
   - 当 BFS 不动点触及 `MAX_BODY_SPLIT_DEPTH = 16` 时，置 `entry.bodySplitTruncated = true`。
   - 只要存在任何限制性规则（`deny` 或 `ask`，直接或虚拟），`evaluateHeredocBodiesRestrictive()` 即 fail-closed 返回 `'ask'`（永不 `'allow'`），且 `hasMatchingAskRule()` 返回 `true` 使 `pmForcedAsk` 置为 `true` 并隐藏“始终允许”。
   - **残余边界**：截断正文无法保证发现藏在深度 16 之外的 `deny` 规则匹配，因此将其升级为人工确认（`'ask'` + `pmForcedAsk: true`），而非静默 `'allow'` 或无依据的 `'deny'`。
4. **前缀 allow 的 `ask` 地板与 L3/L4 一致性**：
   - 在 `evaluate()` 中，若已分区 heredoc 的 `bashDecision === 'allow'` 且 `!hasMatchingToolWideAllowRule(toolName, ctx.mcpIdentity)`（仅接受说明符 `undefined | '' | '*' | '**'`），`bashDecision` 兜底为 `'ask'`。
   - 在 `hasRelevantRules()` 中，任何已分区数据槽 heredoc 均返回 `true`，使 `evaluatePermissionRules()` 始终调用 `evaluate()` 而非接受 L3 的 `'allow'`（tree-sitter-bash 会把嵌套在 `heredoc_redirect` 下的重定向误判为只读）。
   - 在 `hasMatchingAskRule()` 中，除显式 `ask` 规则与统一的 `'restrictive'` 截断检查外，当 `!hasMatchingToolWideAllowRule(...)` 且至少一个外层片段通过 `evaluateSingle` 命中 `allow` 规则时返回 `true`。这使得确认框在持久化命令级 `Bash(cat *)` 规则永远无法抬过地板时设置 `pmForcedAsk: true` 并隐藏“始终允许”，同时保持空规则 AUTO 模式（`pmForcedAsk: false`）与非 shell 调用方（`create-sub-session`）不受影响。
5. **`evaluateCompoundCommand()` 的 WASM 记忆化**：
   - `changesDirectory` 为真时，`fullCommandDefaultDecision` 将 `resolveDefaultPermission(fullCommand)` 记忆化为**最多 1 次**调用。
   - 一旦 `mostRestrictive === 'ask'`，后续 `'default'` 子命令跳过额外的 `resolveDefaultPermission` 调用，同时仍执行逐段 `deny` 检查。

---

### 3.3 `checkCommandPermissions` 钩子（`shell-utils.ts`）

`checkCommandPermissions()` 通过 `splitCommands()` 拆分命令并将换行折叠为空格，否则会绕过 `PermissionManager` 的 heredoc 地板与跨行 `cd` 虚拟操作检查。

- 当 `pm.isPartitionedDataSinkHeredoc?.(command)` 为 `true` 时，`checkCommandPermissions()` 先通过 `pm.isCommandAllowed(command)` 评估整条命令：
  - `'deny'` 立即返回硬拒绝（`isHardDenial: true`），即使 `sessionAllowlist` 包含逐字相同的整条命令。
  - 否则按原样运行逐段循环（使逐段 `deny` 仍优先于整命令 allowlist 条目）。
  - 两轮硬拒绝检查均通过后，精确逐字的 `sessionAllowlist.has(command)` 条目使 `ProceedOnce` / `ProceedAlways` 一次确认即收敛；否则任何非 `'allow'` 的整命令判定都将原始 `command` 追加进 `disallowedCommands`。
- 非分区命令完全跳过该钩子，保持与基线逐字节一致。

---

## 4. 约束、风险与残余边界

- **符号链接指向 `/dev` 的路径分量**：分区器的 `/dev` / `/proc` 检查纯词法执行（纯解析器内不做同步文件系统 I/O）。指向 `/dev` 的既有符号链接可能被分区，但 `PermissionManager` 的虚拟操作层会解析真实路径，按基线平价执行 `Write(//dev/...)` 拒绝规则。
- **精确整命令会话授权与跨行 `ask`**：在 `checkCommandPermissions()` 中，精确逐字的 `sessionAllowlist` 条目在硬拒绝检查之后生效，会放行显式跨行 `ask` 规则（与既有逐段会话白名单优先级一致；硬拒绝仍阻断）。
- **195 KB 宽表格的既有 L3 开销**：未修改的 `shellAstParser.ts` 在 4 × 50,000 空格 heredoc 上两臂均耗时约 120 s；`PermissionManager` 层判定同一载荷约 150 ms。
- **既有执行型 heredoc cwd 缺口**：由常设评审线程（R2-1/R2-2/R2-3）跟踪，与基线精确平价，明确不在本 PR 范围内。

---

## 5. 验证计划与验收标准

1. **性能 A/B**：含 `cd` 的 300 行 heredoc 从 >300 次全命令 AST 解析（>300 s）降至 ≤1 次（<100 ms）；执行型 200 行 heredoc 从 >200 次降至 1 次；`trimBashSpaces` 在 50,000 空格行内间隙上通过 `expectWithinLatencyBudget(..., { poolMultiplier })` 保持线性时间。
2. **差分对等**：五 API 矩阵（`evaluate`、`isCommandAllowed`、`findMatchingDenyRule`、`hasRelevantRules`、`hasMatchingAskRule`）加 `evaluatePermissionRules` 与 `checkCommandPermissions` 对照 `origin/main`（预先校验两臂解析同一 `web-tree-sitter` WASM）：非分区命令差异 **0**，分区命令放宽 **0**。
3. **真实 `/bin/bash` 预言机**：每个接受的分区形态均逐字写入正文且不触发执行 canary（`touch`、`$()`、反引号）；执行型与未引号负对照确认当 Bash 执行正文时 canary 必然触发。
4. **抗变异覆盖**：删除任一独立守卫（`darwin`/`win32` 大小写折叠、`/dev` 与 `/proc` 槽及 cwd 围栏、`MAX_TRACKED_CWDS`、相对与跨行 `cd`、`;`/`||`、`&>` 目标入栈、`<<-` 否分支、`cd --`/`-L`、双引号内反引号、`baseCwd || '/'`、`hasRelevantRules` 分区返回、`hasMatchingAskRule` 地板与截断信号、`checkCommandPermissions` 钩子及拒绝/白名单顺序、缓存查找/淘汰/cwd 键、线性 `trimBashSpaces`）均须让对应测试变红。
5. **真实环境端到端**：使用打包后的 `dist/cli.js`、隔离 `QWEN_HOME`、显式文件夹信任授权、确定性模型桩与真实 `/bin/bash`，覆盖卡死形态、惰性正文、跨行拒绝、尾随 `rm` 拒绝及执行型/未引号负对照场景。
