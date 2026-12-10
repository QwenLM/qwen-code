# Core / Web Shell Auto 模式送审策略对齐 Qwen Code Next

[English](2026-12-09-auto-mode-align-next-review-policy.md) | [简体中文](2026-12-09-auto-mode-align-next-review-policy.zh-CN.md)

**状态：** 已实现  
**日期：** 2026-12-09

## 问题背景

Web Shell（经由 `qwen serve` daemon 以及 `packages/core` / `packages/cli` 中的 ACP 与 `CoreToolScheduler` 运行时）在 `auto` 审批模式下的执行速度明显慢于 Qwen Code Next（`packages/harness/core`）。

核心瓶颈并非分类器本身，而是**哪些调用会被送入分类器**：

- `packages/core` 原先采用「白名单优先」策略：只有只读 Shell 命令、工作区内非受保护的 `edit`/`write_file` 以及 14 个内置只读/元数据工具能跳过分类器。所有常规非只读 Shell 命令（`npm test`、`pnpm build`、`git commit`、`git push`、`mkdir`、`cp`、`mv`、`node`、`python`、`echo $(...)`）以及白名单之外的内置非 Shell 工具（`agent`、`skill`、`web_fetch`、`web_search`、`notebook_edit`、`task_create`、`task_update` 等）每次调用都会触发一次同步 LLM 分类请求。
- 过宽的持久化路径检查（`package.json`、`Makefile`、`.github/workflows/`、项目级 `.qwen/commands/`、`.qwen/agents/`、`.qwen/skills/`）以及粗糙的裸命令正则扫描（`hasRawProtectedWriteCommand` 会将任意含 `$VAR` 或 `https://` URL 的命令送审），会把日常项目修改与常规 Shell 命令重新拉回分类器。
- 基于字符串的分类器前检查会误伤惰性文本，例如 `git commit -m "--amend"` 或 `echo "git reset --hard"`。

## 目标

在保留核心运行时既有安全底线的前提下，将 `packages/core` / Web Shell 的 `auto` 送审筛选层对齐到 Qwen Code Next 的 `risk_blacklist_v1` 策略：

1. 消除常规内置非 Shell 工具（`non_shell` 快路径）和未命中风险条件的 Shell 命令（`shell-no-match` 快路径）的不必要分类器请求。
2. 保持高危 Shell 命令（含 `curl | sh` 等远程管道执行及访问 `~/.ssh`/`~/.aws`/`~/.gnupg` 的凭据外泄命令）、受保护路径写入、第三方 MCP 工具、`send_message`/`cron_create`、显式 `permissions.ask` 规则以及模型自标 `risk: true` 的 Shell 调用继续由现有两阶段 LLM 分类器审查。
3. 保留 `permissions.deny`、`permissions.ask`、`PreToolUse` Hook、`requiresUserInteraction()`、工作区外 `external_write`/`external_directory` 人工回退、跨工作区 `create_sub_session` 送审 opt-in、受信任 MCP 服务器审查（#19379 / #17854）、分类器前的确定性破坏性命令与 `git commit --amend` 守卫（升级为基于 AST 可执行命令头）、Plan 模式未知 Shell 审查以及 `permissions.autoMode.classifyAllShell: true`。
4. 同步覆盖统一的 `CoreToolScheduler` 路径与旧版 ACP `Session` 路径。

## 非目标 / 不在范围内

- 移植 `packages/harness/core` 的独立分类器基础设施（`ClassifierConversation`、Prompt Cache 断点、JEV `TypeSafeJudge`、`purpose: 'auto_permission'` 模型路由），这些作为后续独立优化项推进。
- 修改 Hosted/Managed Web Shell 独立的审批表（`packages/cli/src/serve/hosted-tool-approval.ts`）。
- 撤销 #19379（受信任 MCP 服务器在 AUTO 模式下仍需审查）或移除分类器前的确定性破坏性命令 / `git commit --amend` 守卫；如后续决定放宽这些安全语义，应单独讨论决策。
- 重写 `PermissionManager` 规则评估引擎或引入托管策略与普通用户 `ask` 规则的分离。

## 设计方案

### 1. Shell 风险黑名单筛选（`auto-shell-review.ts`）

在 `packages/core/src/permissions/auto-shell-review.ts` 中新增 `evaluateShellAutoReview`，对齐 Qwen Code Next 的 `auto-review-policy.ts`：

- **可执行命令头提取**：复用现有 `tree-sitter-bash` 解析器（`parseShellCommand`），遍历管道、复合语句、子 Shell、命令替换、包装命令（`sudo`、`env`、`doas`、`xargs`、`timeout`、`nice`、`stdbuf`、`nohup`、`time`、`builtin`、`command`、`exec`、`busybox`、`toybox`）、`find -exec/-execdir/-ok/-okdir`、嵌套 `bash -c`/`sh -c`/`eval` 脚本以及解释器 heredoc/herestring（`bash <<EOF`、`bash <<<`、`python3 <<EOF`），同时忽略引号字面量、注释与数据汇聚 heredoc 正文（`cat <<EOF`）中的惰性文本。对路径前缀、`.exe` 后缀以及 `git` 全局选项（`-C`、`-c`、`--git-dir`、`--work-tree`、`--namespace`、`--super-prefix`、`--config-env`）进行归一化。嵌套深度超限时 fail-closed（`parseFailed: true`）。
- **受保护路径写入与凭据访问（始终检查，即使命中显式 `permissions.allow`）**：检查 `extractShellOperationsAcrossCommand` 提取出的 `edit`/`write_file` 操作（含嵌套脚本与 `cd` 跟踪）、AST 输出重定向目标（展开 `~`/`$HOME`/`${HOME}` 并覆盖 `/etc/cron.*`、`~/.config/autostart/`、`~/.ssh/` 等系统持久化路径）、`git config` 写操作、可执行解释器/写命令头（`node`、`python`、`ruby`、`php`、`sed -i`、`perl -i`、`awk -i`、`sort -o`、`patch -o`、`tar -C`、`unzip -d`、`cpio -D`、`curl -o`、`wget -O`、`cp`、`mv`、`install`、`rsync`、`tee`、`dd`），以及拷贝/传输/解释器参数中对 `~/.ssh`、`~/.aws`、`~/.gnupg`、`~/.kube`、`~/.netrc`、`~/.pypirc`、`~/.docker/config.json`、`/etc/shadow` 的凭据访问，不再无差别拦截普通 `$VAR` 或 `https://` 参数。
- **危险可执行命令与危险删除检测（始终检查，即使命中显式 `permissions.allow`）**：对齐 Next 的 `dangerousCommandDetection` 模式（`git reset --hard`、`git push --force|-f|--force-with-lease`、`git clean -f`、`git checkout/restore .`、`git stash drop|clear`、`git branch -D`、`git commit|push|merge --no-verify`、屏蔽 `-m`/`--message`/`-F`/`--file`/`--author`/`--date` 参数后的 `git commit --am[end]`、`--` 之前带 `-r`/`-R`/`-f`/`--recursive`/`--force` 的 `rm`、`kubectl delete`、`terraform destroy`、`pulumi destroy`、`cdk destroy`、数据库客户端及脚本解释器中的 SQL `DROP`/`TRUNCATE`/`DELETE FROM`，以及 `curl|wget ... | sh|bash|python|node` 远程管道执行），加之关键路径/工作区祖先路径/不可静态解析目标的删除检测。注：命中 `dangerous_command` 的命令即使存在显式 `permissions.allow` 规则仍会送审；仅非危险预设（如 `chmod +x`、`git clean -n`）与 `risk: true` 可由显式 allow 规则跳过。
- **模型自标风险参数（`risk?: boolean`）**：在 `ShellToolParams` 与 `ShellTool` 的 schema 中新增可选 `risk` 参数（`packages/core/src/tools/shell.ts`），描述与 Next 保持一致。当 `risk === true` 且未命中显式 `permissions.allow` 规则时，即使命令本身为只读也会送入分类器。`ShellTool.toAutoClassifierInput` 已仅投影 `{ command, cwd }`，`risk` 不会透传给分类器。
- **预设高危命令列表**：完整对齐 Next 的 `autoModeReviewPresets.defaults.json`（31 个系统/删除/权限类命令、`mkfs.*` 变体、8 个 git 子命令以及正确跳过值选项的 `find -delete`）。
- **解析失败 fail-closed**：在 `!explicitAllow` 时语法解析异常默认送审，并继续遵守 `permissions.autoMode.classifyAllShell: true`。

### 2. 显式 Allow 来源区分

在 `PermissionManager` 中新增 `hasMatchingAllowRule(ctx)`，并在 `PermissionEvalResult` / `PermissionFlowResult` 中透出 `pmExplicitAllow?: boolean`，使 `shouldRequireAutoModeReviewForAllow` 与 `evaluateAutoMode` 能区分用户显式 `permissions.allow` 规则（跳过 `risk: true` 与非危险预设，对齐 Next 的 `explicitAllow`）与默认只读 Shell 放行（仍响应 `risk: true`、预设与 `classifyAllShell`）。对于分区的纯数据 heredoc，保守要求工具级 allow 规则，与 `PermissionManager.evaluate()` 保持一致。

### 3. 非 Shell 快路径、既有核心守卫与受保护路径（`autoMode.ts`）

- `evaluateAutoMode` 判定顺序：
  1. 非 Shell 工具 → 若命中 `pmForcedAsk` 返回 `{ via: 'fallback', reason: 'ask_rule' }`；若编辑/写入/Notebook 工具目标位于工作区外，返回 `{ via: 'fallback', reason: 'external_write' }`；否则除 `forceReview`（`invocation.requiresAutoReviewOnAllow?.() === true`）、MCP 工具（`mcp__*` 或携带 `ctx.mcpIdentity`）、`send_message`、`cron_create`、`loop_wakeup`、`read_mcp_resource`、`exit_worktree` 或编辑/写入/Notebook 工具命中 `isAutoModeProtectedWritePath` 外，其余工作区内内置非 Shell 工具返回 `{ via: 'fast-path:non-shell' }`。
  2. Shell 类工具（`run_shell_command`、`monitor`）→ 仅解析一次 AST 命令头并执行保留的分类器前确定性守卫（`isDestructiveCommand` → `blocked:destructive-command`，达阈值升级人工确认且 `requiresHumanDecision: true`；可执行 `git commit --amend` → 仅限人工确认的 `safety_check` 回退），解析失败时 fail-closed，惰性文本不再误报；随后检查 `pmForcedAsk`（`ask_rule`）和工作区外 `cwd`（`external_directory`）；除非设置了 `forceReview`（如 `requiresAutoReviewOnAllow()` 或 Plan 模式下路由到 AUTO 的未知 Shell 命令），否则复用已解析的命令头调用 `evaluateShellAutoReview`，未命中风险条件时返回 `{ via: 'fast-path:shell-no-match' }`。
  3. 其余需要送审的调用检查 `skipClassifierReason` 后调用 `classifyAction`。
- 受保护写入路径（`isAutoModeProtectedWritePath`）：
  - 保留 Next 的 `DANGEROUS_FILES`（`.gitconfig`、`.gitmodules`、`.bashrc`、`.bash_profile`、`.zshrc`、`.zprofile`、`.profile`、`.ripgreprc`、`.mcp.json`）加 `.npmrc`，以及 `DANGEROUS_DIRECTORIES`（`.git`、`.vscode`、`.idea`、`.husky`、`.qwen`）。
  - 继续保护指令/上下文文件（`AGENTS.md`、`QWEN.md`、`QWEN.local.md` 及配置的上下文文件名）和 `.qwen/` 核心配置（`.qwen/settings*.json`、`.qwen/hooks/`、`.qwen/rules/`、`.qwen/fork-profiles/`），并在豁免检查前归一化 `..` 路径段。
  - 将 `.qwen/{commands,agents,skills,worktrees,memory,agent-memory,agent-memory-local,plans}/`、`.qwen/todo.md` 与 `.qwen/projects/*/memory/` 豁免**仅限定在项目级 `.qwen/`**；全局 `~/.qwen` 与 `QWEN_HOME` 仍继续保护 `settings*.json`、`QWEN.local.md`、`.mcp.json`、`rules/`、`commands/`、`agents/`、`skills/`、`hooks/` 与 `fork-profiles/`。继续保留基于 `fs.realpathSync.native` 的符号链接解析保护。
- 保留 `DiscoveredMCPToolInvocation.requiresAutoReviewOnAllow()`（#19379）。在受信任工作区中，标记为 `trust: true` 的 MCP 服务器工具即使命中工具级 `permissions.allow` 规则，仍会送分类器审查。其他 MCP 服务器的工具命中工具级允许规则时可跳过分类器。

## 风险与权衡

- **工作区内内置工具与常规 Shell 命令在 AUTO 模式下的自动放行面扩大**：未命中 `deny`/`ask` 规则的工作区内常规内置非 Shell 工具（`web_fetch`、`web_search`、`agent`、`skill`、`task_create` 及非受保护工作区内写入如 `package.json`/`Makefile`/`.github/workflows/`/项目级 `.qwen/commands|agents|skills/`）与工作区内常规非只读 Shell 命令（`npm test`、`git commit`、`python`、`node`、`curl`、本地脚本执行等）不再调用分类器，对齐 Qwen Code Next 的快路径模型。未涉及受保护/凭据路径或破坏性 SQL 的解释器单行命令与本地脚本不再经过分类器观察。需要更严格 Shell 审查的用户可开启 `permissions.autoMode.classifyAllShell: true`，或配置 `permissions.ask`/`permissions.deny` 规则。
- **保留的核心安全底线**：继续保留 `external_write`/`external_directory` 人工回退、MCP 审查（#19379）、`send_message`/`cron_create` 审查、确定性破坏性命令与 amend 守卫、`.npmrc` 与指令文件保护（`AGENTS.md`/`QWEN.md`）、全局 `~/.qwen` 保护、凭据外泄检测以及 `curl|sh` 审查，使这些面有意保持比 Qwen Code Next 更严格，直到维护者单独决定是否放宽。
- **不跨包依赖 `packages/harness`**：复用 `packages/core` 已有的 `tree-sitter-bash` 解析器，避免跨包耦合，同时覆盖 Next 全部行为测试矩阵。

## 验证计划与验收标准

- `packages/core/src/permissions/auto-shell-review.test.ts`：覆盖 Next 全部预设命令、危险命令（含显式 allow 下的 `git clean -f`）、危险删除、`risk: true`、`explicitAllow`、`Monitor`、`classifyAllShell`、引号拆分、包装命令、`find -exec`/`-delete`、Shell heredoc 与数据汇聚 heredoc、解释器受保护路径写入以及惰性文本场景。
- `packages/core/src/permissions/autoMode.test.ts`：验证内置工具 `non_shell` 快路径、MCP 工具继续送审、`shell-no-match` 快路径、保留的确定性破坏性命令与 amend 守卫（惰性文本不误报）、受保护路径（`AGENTS.md`/`QWEN.md`/自定义上下文文件/`.qwen/settings.json`/全局 `~/.qwen` 与 `QWEN_HOME` 对比项目 `.qwen/commands`/`skills` 与 `package.json`）、符号链接、`pmForcedAsk`、`forceReview` 及拒绝计数流转。
- `packages/core/src/permissions/permission-manager.test.ts`：验证 `hasMatchingAllowRule` 正确区分显式 allow 规则与只读默认放行。
- `packages/core/src/tools/mcp-tool.test.ts`、`packages/core/src/tools/shell.session-commit-tracking.test.ts`、`packages/core/src/core/coreToolScheduler.test.ts` 与 ACP 会话测试全部通过且不弱化既有安全断言。
- `node scripts/ts-file-size-ratchet.mjs`、`npm run build`、`npm run typecheck`、Prettier 与 ESLint 全部通过。
