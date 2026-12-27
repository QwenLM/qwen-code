# Core / Web Shell Auto 模式送审策略对齐 Qwen Code Next

[English](2026-12-09-auto-mode-align-next-review-policy.md) | [简体中文](2026-12-09-auto-mode-align-next-review-policy.zh-CN.md)

- **状态** 已实现
- **日期** 2026-12-09

## 问题背景

Web Shell（经由 `qwen serve` daemon 以及 `packages/core` / `packages/cli` 中的 ACP 与 `CoreToolScheduler` 运行时）在 `auto` 审批模式下的执行速度明显慢于 Qwen Code Next（`packages/harness/core`）。

核心瓶颈并非分类器本身，而是**哪些调用会被送入分类器**：

- `packages/core` 原先采用「白名单优先」策略：只有只读 Shell 命令、工作区内非受保护的 `edit`/`write_file` 以及 14 个内置只读/元数据工具能跳过分类器。所有常规非只读 Shell 命令（`npm test`、`pnpm build`、`git commit`、`git push`、`mkdir`、`cp`、`mv`、`node`、`python`、`echo $(...)`）以及白名单之外的内置非 Shell 工具（`agent`、`skill`、`web_fetch`、`web_search`、`notebook_edit`、`task_create`、`task_update` 等）每次调用都会触发一次同步 LLM 分类请求。
- 裸命令检查会根据变量和 URL 将部分常规 Shell 命令送审。包、构建和工作流配置的更改会影响后续执行，因此需要审查。
- 基于字符串的分类器前检查会误伤惰性文本，例如 `git commit -m "--amend"` 或 `echo "git reset --hard"`。

## 目标

在 Core 和 Web Shell 中采用 Qwen Code Next 的风险检查和常规非 Shell 快速路径，同时保留既有权限边界。

1. 允许符合条件的内置工具以及工作区内普通文件和 Notebook 编辑跳过分类器。Shell 只有在命令被确认为只读且通过风险检查时才能跳过分类器。
2. 尚未获得授权的 Shell 调用、受保护路径写入、凭据访问、第三方 MCP 工具和需要送审的内置工具使用现有两阶段分类器。显式 `permissions.ask` 规则进入人工确认。
3. 保留 `permissions.deny`、`permissions.ask`、`PreToolUse` Hook、`requiresUserInteraction()`、工作区外 `external_write`/`external_directory` 人工回退、跨工作区 `create_sub_session` 送审 opt-in、受信任 MCP 服务器审查（#19379 / #17854）、分类器前的确定性破坏性命令与 `git commit --amend` 守卫（升级为基于 AST 可执行命令头）、Plan 模式未知 Shell 审查以及 `permissions.autoMode.classifyAllShell: true`。
4. 同步覆盖统一的 `CoreToolScheduler` 路径与旧版 ACP `Session` 路径。

## 非目标 / 不在范围内

- 移植 `packages/harness/core` 的独立分类器基础设施（`ClassifierConversation`、Prompt Cache 断点、JEV `TypeSafeJudge`、`purpose: 'auto_permission'` 模型路由），这些作为后续独立优化项推进。
- 修改 Hosted/Managed Web Shell 独立的审批表（`packages/cli/src/serve/hosted-tool-approval.ts`）。
- 撤销 #19379（受信任 MCP 服务器在 AUTO 模式下仍需审查）或移除分类器前的确定性破坏性命令 / `git commit --amend` 守卫；如后续决定放宽这些安全语义，应单独讨论决策。
- 重写 `PermissionManager` 规则评估引擎或引入托管策略（`managedPolicy`）与用户 `ask` 规则的分离。

## 设计方案

### 1. 对已有允许决定的 Shell 调用做风险检查

`shouldRequireAutoModeReviewForAllow` 先通过既有 AST 检查确认命令只读。`evaluateShellAutoReview` 再应用 Qwen Code Next 的 `auto-review-policy.ts` 中的风险检查。

- **可执行命令头提取**：复用现有 `tree-sitter-bash` 解析器（`parseShellCommand`），遍历管道、复合语句、子 Shell、命令替换、包装命令（`sudo`、`env`、`doas`、`xargs`、`timeout`、`nice`、`stdbuf`、`nohup`、`time`、`builtin`、`command`、`exec`、`busybox`、`toybox`）、`find -exec/-execdir/-ok/-okdir`、嵌套 `bash -c`/`sh -c`/`eval` 脚本以及解释器 heredoc/herestring（`bash <<EOF`、`bash <<<`、`python3 <<EOF`），同时忽略引号字面量、注释与数据汇聚 heredoc 正文（`cat <<EOF`）中的惰性文本。对路径前缀、`.exe` 后缀以及 `git` 全局选项（`-C`、`-c`、`--git-dir`、`--work-tree`、`--namespace`、`--super-prefix`、`--config-env`）进行归一化。嵌套深度超限时 fail-closed（`parseFailed: true`）。
- **受保护路径写入与凭据访问（始终检查，即使命中显式 `permissions.allow`）**：检查 `extractShellOperationsAcrossCommand` 提取出的 `edit`/`write_file` 操作（含嵌套脚本与 `cd` 跟踪）、AST 输出重定向目标（展开 `~`/`$HOME`/`${HOME}` 并覆盖 `/etc/cron.*`、`~/.config/autostart/`、`~/.ssh/` 等系统持久化路径）、`git config` 写操作、可执行解释器/写命令头（`node`、`python`、`ruby`、`php`、`sed -i`、`perl -i`、`awk -i`、`sort -o`、`patch -o`、`tar -C`、`unzip -d`、`cpio -D`、`curl -o`、`wget -O`、`cp`、`mv`、`install`、`rsync`、`tee`、`dd`），以及拷贝/传输/解释器参数中对 `~/.ssh`、`~/.aws`、`~/.gnupg`、`~/.kube`、`~/.netrc`、`~/.pypirc`、`~/.docker/config.json`、`/etc/shadow` 的凭据访问，不再无差别拦截普通 `$VAR` 或 `https://` 参数。
- **危险可执行命令与危险删除检测（始终检查，即使命中显式 `permissions.allow`）**：对齐 Next 的 `dangerousCommandDetection` 模式（`git reset --hard`、`git push --force|-f|--force-with-lease`、`git clean -f`、`git checkout/restore .`、`git stash drop|clear`、`git branch -D`、`git commit|push|merge --no-verify`、屏蔽 `-m`/`--message`/`-F`/`--file`/`--author`/`--date` 参数后的 `git commit --am[end]`、`--` 之前带 `-r`/`-R`/`-f`/`--recursive`/`--force` 的 `rm`、`kubectl delete`、`terraform destroy`、`pulumi destroy`、`cdk destroy`、数据库客户端及脚本解释器中的 SQL `DROP`/`TRUNCATE`/`DELETE FROM`，以及 `curl|wget ... | sh|bash|python|node` 远程管道执行），加之关键目标的删除检测，覆盖 `/`、`$HOME`、顶层系统路径、当前工作目录及其祖先目录，以及无法解析的通配符和变量。命中 `permissions.allow` 规则的命令通过只读检查后，可以跳过提示性预设与 `risk: true`。命中 `dangerous_command` 的命令仍需送审。
- **模型自标风险参数（`risk?: boolean`）**：在 `ShellToolParams` 与 `ShellTool` 的 schema 中新增可选 `risk` 参数（`packages/core/src/tools/shell.ts`），描述与 Next 保持一致。当 `risk === true` 且未命中显式 `permissions.allow` 规则时，即使命令本身为只读也会送入分类器。`ShellTool.toAutoClassifierInput` 已仅投影 `{ command, cwd }`，`risk` 不会透传给分类器。
- **预设高危命令列表**：完整对齐 Next 的 `autoModeReviewPresets.defaults.json`（31 个系统/删除/权限类命令、`mkfs.*` 变体、8 个 git 子命令以及正确跳过值选项的 `find -delete`）。
- **解析不完整**时，即使命中显式 allow 规则也要送审。动态命令头、不支持的包装器选项，以及超出包装器或嵌套脚本检查上限的命令，都会被标记为无法解析。确定性守卫在解析不完整时回退到检查原始命令。`permissions.autoMode.classifyAllShell: true` 会将原本允许的 Shell 调用送审。

确定性守卫会在已识别的 Terraform、Pulumi 和 CDK 选项之后定位基础设施子命令。只读检查会评估 heredoc 首行的命令和重定向。当正文可能流入解释器或无法解析的命令时，确定性守卫会检查正文。已知的数据消费命令按文本处理输入，包括从标准输入读取的提交信息，以及将标准输出重定向到普通文件的只读命令。路径检查保留含空格或 Unicode 字符的已解码路径，并覆盖 `git diff --no-index` 的文件参数。

读取默认配置目录或 `QWEN_HOME` 中的已知应用凭据文件时需要送审，包括当前的 MCP OAuth 和扩展密钥存储。该检查也覆盖用户主目录中的 Azure 配置目录。风险检查会解析已识别文件参数中的 `$HOME` 和 `${HOME}`，检查字面路径和解析后的本地路径，并将无法确定展开结果的文件参数送审。普通文本参数和搜索模式按各自的参数用途处理。

### 2. 显式 Allow 来源区分

`PermissionManager.hasMatchingAllowRule(ctx)` 为 `shouldRequireAutoModeReviewForAllow` 提供 `pmExplicitAllow`。提交的命令确认只读后，显式 allow 可以跳过模型自标风险和提示性预设。复合命令以整体的只读判定为准。`npm test` 等项目脚本命中 allow 规则时仍需送审。分区的纯数据 heredoc 需要工具级 allow 规则才算显式授权，与 `PermissionManager.evaluate()` 保持一致。

### 3. 非 Shell 快路径、既有核心守卫与受保护路径（`autoMode.ts`）

- `evaluateAutoMode` 判定顺序：
  1. 非 Shell 工具命中 `pmForcedAsk` 时使用 `ask_rule` 回退，工作区外编辑、写入及 Notebook 调用使用 `external_write` 回退。白名单中的工具和工作区内普通文件或 Notebook 的编辑可走 `fast-path:non-shell`。待审批的 MCP、委派、任务修改、网络请求、媒体处理及其他白名单之外的工具继续送审。
  2. 待审批的 Shell 调用（`run_shell_command`、`monitor`）先按可执行命令头检查破坏性命令和 amend。对确认只读的命令和已知的纯数据接收方，字面搜索模式、提交消息及重定向文本跳过原文检查。无法解析的解释器输入和启动器仍执行原有文本守卫，包括可能指向工作区代码的相对路径可执行文件。显式 `ask` 规则和工作区外工作目录进入人工确认。
  3. 其余需要送审的调用检查 `skipClassifierReason` 后调用 `classifyAction`。
- 受保护写入路径（`isAutoModeProtectedWritePath`）：
  - 保留 Next 的 `DANGEROUS_FILES`（`.gitconfig`、`.gitmodules`、`.bashrc`、`.bash_profile`、`.zshrc`、`.zprofile`、`.profile`、`.ripgreprc`、`.mcp.json`）加 `.npmrc`，以及 `DANGEROUS_DIRECTORIES`（`.git`、`.vscode`、`.idea`、`.husky`、`.qwen`）。
  - 保留 Core 对 `package.json`、Makefile、Justfile、Taskfile 及 `.github/workflows/` 的既有保护。
  - 继续保护指令及上下文文件（`AGENTS.md`、`QWEN.md`、`QWEN.local.md` 及配置的记忆或上下文文件名）和 `.qwen/` 配置（`settings*.json`、`hooks/`、`rules/`、`fork-profiles/`、`commands/`、`agents/` 和 `skills/`），并在豁免检查前归一化 `..` 路径段。
  - `.qwen/{worktrees,memory,agent-memory,agent-memory-local,plans}/`、`.qwen/todo.md`、`.qwen/projects/*/memory/`，以及用户自动记忆存储（运行时记忆基目录下的 `memories/`，默认为 `~/.qwen/memories/`；其中嵌套的 `.qwen` 配置与 `..` 穿越仍受保护）中的运行数据可跳过目录级检查。全局 `~/.qwen` 与 `QWEN_HOME` 继续保护 `settings*.json`、`QWEN.local.md`、`.mcp.json`、`rules/`、`commands/`、`agents/`、`skills/`、`hooks/` 与 `fork-profiles/`。继续保留基于 `fs.realpathSync.native` 的符号链接解析保护。
- 保留 `DiscoveredMCPToolInvocation.requiresAutoReviewOnAllow()`（#19379）。在受信任工作区中，标记为 `trust: true` 的 MCP 服务器工具即使命中工具级 `permissions.allow` 规则，仍会送分类器审查。其他 MCP 服务器的工具命中工具级允许规则时可跳过分类器。

## 风险与权衡

- **AUTO 模式延迟**。符合条件的内置工具和普通工作区编辑可跳过分类器。只读检查无法确认效果的 Shell 调用仍需送审。子进程隔离由执行环境决定。
- **保留的核心安全底线**：继续保留 `external_write`/`external_directory` 人工回退、MCP 审查（#19379）、`send_message`/`cron_create` 审查、确定性破坏性命令与 amend 守卫、`.npmrc` 与指令文件保护（`AGENTS.md`/`QWEN.md`）、全局 `~/.qwen` 保护、凭据外泄检测以及 `curl|sh` 审查，使这些面有意保持比 Qwen Code Next 更严格，直到维护者单独决定是否放宽。
- **不跨包依赖 `packages/harness`**：复用 `packages/core` 已有的 `tree-sitter-bash` 解析器，避免跨包耦合，同时覆盖 Next 全部行为测试矩阵。

## 验证计划与验收标准

- `packages/core/src/permissions/auto-shell-review.test.ts`：覆盖 Next 全部预设命令、危险命令（含显式 allow 下的 `git clean -f`）、危险删除、`risk: true`、`explicitAllow`、`Monitor`、`classifyAllShell`、引号拆分、包装命令、`find -exec`/`-delete`、Shell heredoc 与数据汇聚 heredoc、解释器受保护路径写入以及惰性文本场景。
- `packages/core/src/permissions/autoMode.test.ts` 验证非 Shell 快速路径、待审批任务和媒体调用送审、默认和显式允许规则的只读要求、确定性守卫、构建和工作流路径保护及人工回退。
- `packages/core/src/permissions/permission-manager.allow-rules.test.ts` 验证 `hasMatchingAllowRule` 正确区分显式 allow 规则与只读默认放行。
- MCP 工具、Shell 提交跟踪、Core 调度器、流式工具派发及 ACP 会话测试覆盖权限策略的使用方。符合条件的读取操作在 Auto 模式下仍能在流式响应期间启动。
- `node scripts/ts-file-size-ratchet.mjs`、`npm run build`、`npm run typecheck`、Prettier 与 ESLint 全部通过。
