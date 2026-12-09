# Core / Web Shell Auto 模式送审策略对齐 Qwen Code Next

[English](2026-12-09-auto-mode-align-next-review-policy.md) | [简体中文](2026-12-09-auto-mode-align-next-review-policy.zh-CN.md)

**状态：** 已实现  
**日期：** 2026-12-09

## 问题背景

Web Shell（经由 `qwen serve` daemon 以及 `packages/core` / `packages/cli` 中的 ACP 与 `CoreToolScheduler` 运行时）在 `auto` 审批模式下的执行速度明显慢于 Qwen Code Next（`packages/harness/core`）。

核心瓶颈并非分类器本身，而是**哪些调用会被送入分类器**：

- `packages/core` 原先采用「白名单优先」策略：只有只读 Shell 命令、工作区内非受保护的 `edit`/`write_file` 以及 14 个内置只读/元数据工具能跳过分类器。所有常规非只读 Shell 命令（`npm test`、`pnpm build`、`git commit`、`git push`、`mkdir`、`cp`、`mv`、`node`、`python`、`echo $(...)`）以及白名单之外的非 Shell 工具（`mcp__*` 含 `trust: true` 服务器、`agent`、`skill`、`web_fetch`、`web_search`、`notebook_edit`、`send_message`、`task_create`、`task_update`、`cron_create` 等）每次调用都会触发一次同步 LLM 分类请求。
- 过宽的受保护路径清单（`package.json`、`Makefile`、`.github/workflows/`、`AGENTS.md`、`QWEN.md`、`.qwen/commands/`、`.qwen/agents/`、`.qwen/skills/`）以及粗糙的裸命令正则扫描（`hasRawProtectedWriteCommand`），会把日常项目修改与已放行的只读命令重新拉回分类器。
- 分类器前的确定性硬拦截（`isDestructiveCommand`、`amendNeedsApproval`、`external_write`、`external_directory`）会在分类器评估上下文之前直接拒绝或强弹人工确认；其中 `amendNeedsApproval` 还会误伤 `git commit -m "--amend"` 等惰性文本。

## 目标

以最小改动面将 `packages/core` / Web Shell 的 `auto` 送审筛选层对齐到 Qwen Code Next 的 `risk_blacklist_v1` 策略：

1. 消除常规非 Shell 工具（`non_shell` 快路径）和未命中风险条件的 Shell 命令（`shell-no-match` 快路径）的不必要分类器请求。
2. 保持高危 Shell 命令、受保护路径写入、显式 `permissions.ask` 规则以及模型自标 `risk: true` 的 Shell 调用继续由现有两阶段 LLM 分类器审查。
3. 保留 `permissions.deny`、`permissions.ask`、`PreToolUse` Hook、`requiresUserInteraction()`、跨工作区 `create_sub_session` 送审 opt-in 以及 `permissions.autoMode.classifyAllShell: true`。
4. 同步覆盖统一的 `CoreToolScheduler` 路径与旧版 ACP `Session` 路径。

## 非目标 / 不在范围内

- 移植 `packages/harness/core` 的独立分类器基础设施（`ClassifierConversation`、Prompt Cache 断点、JEV `TypeSafeJudge`、`purpose: 'auto_permission'` 模型路由），这些作为后续独立优化项推进。
- 修改 Hosted/Managed Web Shell 独立的审批表（`packages/cli/src/serve/hosted-tool-approval.ts`）。
- 重写 `PermissionManager` 规则评估引擎或引入托管策略与普通用户 `ask` 规则的分离。

## 设计方案

### 1. Shell 风险黑名单筛选（`auto-shell-review.ts`）

在 `packages/core/src/permissions/auto-shell-review.ts` 中新增 `evaluateShellAutoReview`，对齐 Qwen Code Next 的 `auto-review-policy.ts`：

- **受保护路径写入（始终检查，即使命中显式 `permissions.allow`）**：检查 Shell 重定向（`>`、`>>`、`&>`、`>|`）以及 `extractShellOperationsAcrossCommand` 提取出的 `edit`/`write_file` 目标是否命中 `isAutoModeProtectedWritePath`；移除容易误报的 `hasRawProtectedWriteCommand` 正则扫描。
- **可执行命令头提取**：复用现有 `tree-sitter-bash` 解析器（`parseShellCommand`），遍历管道、复合语句、子 Shell、命令替换、包装命令（`sudo`、`env`、`doas`、`xargs`、`timeout`、`nice`、`stdbuf`、`nohup`、`time`、`builtin`、`command`、`exec`）、`find -exec/-execdir/-ok/-okdir` 以及嵌套 `bash -c`/`sh -c` 脚本，同时忽略引号字面量、注释与 heredoc 正文中的惰性文本。对路径前缀、`.exe` 后缀以及 `git` 全局选项（`-C`、`-c`、`--git-dir`、`--work-tree`、`--namespace`、`--super-prefix`、`--config-env`）进行归一化。
- **危险可执行命令与危险删除检测（始终检查，即使命中显式 `permissions.allow`）**：对齐 Next 的 `dangerousCommandDetection` 模式（`git reset --hard`、`git push --force|-f|--force-with-lease`、`git clean -f`、`git checkout/restore .`、`git stash drop|clear`、`git branch -D`、`git commit|push|merge --no-verify`、屏蔽 `-m`/`--message`/`-F`/`--file`/`--author`/`--date` 参数后的 `git commit --amend`、`rm -r/-f`、`kubectl delete`、`terraform destroy`、数据库客户端及脚本解释器中的 SQL `DROP`/`TRUNCATE`/`DELETE FROM`），以及关键路径/工作区祖先路径/不可静态解析目标的删除检测。
- **模型自标风险参数（`risk?: boolean`）**：在 `ShellToolParams` 与 `ShellTool` 的 schema 中新增可选 `risk` 参数（`packages/core/src/tools/shell.ts`），描述与 Next 保持一致。当 `risk === true` 且未命中显式 `permissions.allow` 规则时，即使命令本身为只读也会送入分类器。`ShellTool.toAutoClassifierInput` 已仅投影 `{ command, cwd }`，`risk` 不会透传给分类器。
- **预设高危命令列表**：完整对齐 Next 的 `autoModeReviewPresets.defaults.json`（31 个系统/删除/权限类命令、`mkfs.*` 变体、8 个 git 子命令以及正确跳过值选项的 `find -delete`）。
- **解析失败 fail-closed**：在 `!explicitAllow` 时语法解析异常默认送审，并继续遵守 `permissions.autoMode.classifyAllShell: true`。

### 2. 显式 Allow 来源区分

在 `PermissionManager` 中新增 `hasMatchingAllowRule(ctx)`，并在 `PermissionEvalResult` / `PermissionFlowResult` 中透出 `pmExplicitAllow?: boolean`，使 `shouldRequireAutoModeReviewForAllow` 与 `evaluateAutoMode` 能区分用户显式 `permissions.allow` 规则（跳过 `risk: true` 与非危险预设，对齐 Next 的 `explicitAllow`）与默认只读 Shell 放行（仍响应 `risk: true`、预设与 `classifyAllShell`）。

### 3. 非 Shell 快路径与收窄受保护路径（`autoMode.ts`、`mcp-tool.ts`）

- `evaluateAutoMode` 判定顺序：
  1. 命中 `pmForcedAsk` → 返回 `{ via: 'fallback', reason: 'ask_rule' }`（人工确认）。
  2. 非 Shell 工具 → 仅当 `forceReview`（`invocation.requiresAutoReviewOnAllow?.() === true`）或编辑/写入/Notebook 工具命中 `isAutoModeProtectedWritePath` 时送审；其余全部返回 `{ via: 'fast-path:non-shell' }`。
  3. Shell 类工具（`run_shell_command`、`monitor`）→ 除非设置了 `forceReview`（例如 `requiresAutoReviewOnAllow()` 或 Plan 模式下路由到 AUTO 的未知 Shell 命令），否则调用 `evaluateShellAutoReview`，未命中风险条件时返回 `{ via: 'fast-path:shell-no-match' }`。
  4. 其余需要送审的调用检查 `skipClassifierReason` 后调用 `classifyAction`。
- 将 `isAutoModeProtectedWritePath` 对齐到 Next 的 `DANGEROUS_FILES`（`.gitconfig`、`.gitmodules`、`.bashrc`、`.bash_profile`、`.zshrc`、`.zprofile`、`.profile`、`.ripgreprc`、`.mcp.json`）与 `DANGEROUS_DIRECTORIES`（`.git`、`.vscode`、`.idea`、`.husky`、`.qwen` 及 `QWEN_HOME`），并豁免 `.qwen/{commands,agents,skills,worktrees,memory,agent-memory,agent-memory-local,plans}/`、`.qwen/todo.md` 与 `.qwen/projects/*/memory/`。继续保留基于 `fs.realpathSync.native` 的符号链接解析保护。
- 移除 `DiscoveredMCPToolInvocation`（`packages/core/src/tools/mcp-tool.ts`）的 `requiresAutoReviewOnAllow()`，使 `trust: true` 的 MCP 服务器与 Next 一致走 `non_shell` 直放；跨工作区 `create_sub_session` 通过 `forceReview` 保留其显式送审。
- 移除 `evaluateAutoMode` 中的 L5.2.5/L5.2.6/L5.2.7 确定性硬拦分支（破坏性 Git/IaC 命令与 `git commit --amend` 统一经由 `evaluateShellAutoReview` 送分类器评估；工作区外非受保护写文件走 `non_shell`）。

## 风险与权衡

- **AUTO 模式自动放行面扩大**：未命中 `deny`/`ask` 规则的常规非 Shell 工具（含普通 MCP、`web_fetch`、`agent`、`skill` 以及非受保护的工作区外写入）与常规非只读 Shell 命令（`npm test`、`git commit`、`python`、`curl` 等）将不再调用分类器，安全模型与 Qwen Code Next 的 `auto` 模式对齐。需要更严格 Shell 审查的用户可开启 `permissions.autoMode.classifyAllShell: true`，或配置 `permissions.ask`/`permissions.deny` 规则。
- **不跨包依赖 `packages/harness`**：复用 `packages/core` 已有的 `tree-sitter-bash` 解析器，避免跨包耦合，同时覆盖 Next 全部行为测试矩阵。

## 验证计划与验收标准

- `packages/core/src/permissions/auto-shell-review.test.ts`：覆盖 Next 全部预设命令、危险命令、危险删除、`risk: true`、`explicitAllow`、`Monitor`、`classifyAllShell`、引号拆分、包装命令、`find -exec`/`-delete` 与惰性文本场景。
- `packages/core/src/permissions/autoMode.test.ts`：验证 `non_shell` 快路径、`shell-no-match` 快路径、收窄后的受保护路径 + 符号链接 + `QWEN_HOME`、`pmForcedAsk` 人工回退、`forceReview`、`shouldRequireAutoModeReviewForAllow` 以及拒绝计数流转。
- `packages/core/src/permissions/permission-manager.test.ts`：验证 `hasMatchingAllowRule` 正确区分显式 allow 规则与只读默认放行。
- `packages/core/src/tools/mcp-tool.test.ts`、`packages/core/src/tools/shell.session-commit-tracking.test.ts`、`packages/core/src/core/coreToolScheduler.test.ts` 与 ACP 会话测试全部通过。
- `npm run build && npm run typecheck && npm run lint` 全部通过。
